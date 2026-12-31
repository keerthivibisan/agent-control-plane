import {
  ProjectLeadAdmittedBySchema,
  ProjectLeadStartRequestOptionsSchema,
  ProjectLeadStartRequestOriginSchema,
  ProjectLeadStartRequestStateSchema,
  START_REQUEST_REASON_MAX_CHARS,
  TicketStatusSchema,
  type ProjectLeadAdmittedBy,
  type ProjectLeadStartRequestOrigin,
  type ProjectLeadStartRequestState,
  type TicketRunOptions,
  type TicketStatus,
} from '@acp/core';
import { DbError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import {
  parseInput,
  parseStored,
  parseStoredJson,
  storedTimestamp,
} from '../../internal/validate.js';
import { guardWrite, nullable, textParser } from '../orchestration/shared.js';

/**
 * A request to run a ticket (ADR-0044 §4, ADR-0048 §1): it waits `queued` until the lead, the
 * engine's fallback or the owner admits it within the machine's capacity. Several may be admitted
 * at once; how many is the server's check, made in the admission's transaction.
 */
export interface ProjectLeadStartRequestRecord {
  id: string;
  leadId: string;
  ticketId: string;
  /** The run options the owner chose. */
  options: TicketRunOptions;
  state: ProjectLeadStartRequestState;
  /** Who made it (ADR-0048 §1, §3, §6). */
  origin: ProjectLeadStartRequestOrigin;
  /** The ticket's column when it was queued: an admission after the ticket moved is refused. */
  queuedFromColumn: TicketStatus;
  /** The run made for it, once admitted. */
  runId: string | null;
  /** Who admitted it; null while it waits. */
  admittedBy: ProjectLeadAdmittedBy | null;
  /** The lead's reason for admitting it, or the app's own sentence for a request that ended. */
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectLeadStartRequestsRepository {
  get(leadId: string, requestId: string): ProjectLeadStartRequestRecord | undefined;
  /** Oldest first. */
  list(
    leadId: string,
    options?: { states?: readonly ProjectLeadStartRequestState[] },
  ): ProjectLeadStartRequestRecord[];
  /** The admitted requests, oldest first. */
  admitted(leadId: string): ProjectLeadStartRequestRecord[];
  /** The ticket's queued request, if it has one. */
  queuedFor(leadId: string, ticketId: string): ProjectLeadStartRequestRecord | undefined;
  /**
   * Puts a ticket in the queue. `conflict` when it already waits; `not_found` for an unknown lead
   * or ticket; `invalid_input` for a ticket of another project or options core refuses.
   * `meta.origin` defaults to `board`, `meta.queuedFromColumn` to `READY`.
   */
  enqueue(
    leadId: string,
    ticketId: string,
    options?: TicketRunOptions,
    meta?: { origin?: ProjectLeadStartRequestOrigin; queuedFromColumn?: TicketStatus },
  ): ProjectLeadStartRequestRecord;
  /**
   * `queued` to `admitted`, recording who admitted it and why. `conflict` unless it is queued;
   * `undefined` for an unknown request. The capacity is the caller's check, in the same
   * transaction.
   */
  admit(
    leadId: string,
    requestId: string,
    by: ProjectLeadAdmittedBy,
    reason?: string,
  ): ProjectLeadStartRequestRecord | undefined;
  /** Records the run made for an admitted request. */
  attachRun(
    leadId: string,
    requestId: string,
    runId: string,
  ): ProjectLeadStartRequestRecord | undefined;
  /** The admitted ticket's run is over (the owner finished or discarded it). A reason replaces the kept one. */
  release(
    leadId: string,
    requestId: string,
    outcome: 'finished' | 'discarded',
    reason?: string,
  ): ProjectLeadStartRequestRecord | undefined;
  /** A queued request the owner no longer wants. `conflict` unless it is queued. */
  cancel(
    leadId: string,
    requestId: string,
    reason?: string,
  ): ProjectLeadStartRequestRecord | undefined;
}

interface RequestDbRow {
  id: string;
  lead_id: string;
  ticket_id: string;
  options: string;
  state: string;
  origin: string;
  queued_from_column: string;
  run_id: string | null;
  admitted_by: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

const T = 'project_lead_start_requests';
const COLUMNS =
  'id, lead_id, ticket_id, options, state, origin, queued_from_column, run_id, admitted_by, reason, created_at, updated_at';
const reasonText = nullable(textParser(1, START_REQUEST_REASON_MAX_CHARS));

function toRecord(row: RequestDbRow): ProjectLeadStartRequestRecord {
  return {
    id: row.id,
    leadId: row.lead_id,
    ticketId: row.ticket_id,
    options: parseStoredJson(ProjectLeadStartRequestOptionsSchema, row.options, T, 'options'),
    state: parseStored(ProjectLeadStartRequestStateSchema, row.state, T, 'state'),
    origin: parseStored(ProjectLeadStartRequestOriginSchema, row.origin, T, 'origin'),
    queuedFromColumn: parseStored(
      TicketStatusSchema,
      row.queued_from_column,
      T,
      'queued_from_column',
    ),
    runId: row.run_id,
    admittedBy: parseStored(
      ProjectLeadAdmittedBySchema.nullable(),
      row.admitted_by,
      T,
      'admitted_by',
    ),
    reason: parseStored(reasonText, row.reason, T, 'reason'),
    createdAt: storedTimestamp(row.created_at, T, 'created_at'),
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
  };
}

export function createProjectLeadStartRequestsRepository(
  ctx: RepositoryContext,
): ProjectLeadStartRequestsRepository {
  const c = ctx.connection;
  const one = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND id = ?`));
  const all = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? ORDER BY created_at, rowid`),
  );
  const admittedRows = lazy(() =>
    c.prepare(
      `SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND state = 'admitted' ORDER BY created_at, rowid`,
    ),
  );
  const queuedRow = lazy(() =>
    c.prepare(
      `SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND ticket_id = ? AND state = 'queued'`,
    ),
  );
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (id, lead_id, ticket_id, options, origin, queued_from_column, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
  );
  // A transition keeps the stored reason unless it brings one.
  const move = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET state = ?, reason = COALESCE(?, reason), updated_at = ?
       WHERE lead_id = ? AND id = ? AND state = ?`,
    ),
  );
  const setAdmittedBy = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET admitted_by = ? WHERE lead_id = ? AND id = ? AND state = 'admitted'`,
    ),
  );
  const setRun = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET run_id = ?, updated_at = ? WHERE lead_id = ? AND id = ? AND state = 'admitted'`,
    ),
  );

  const runRow = lazy(() =>
    c.prepare('SELECT project_id, ticket_id FROM orchestration_runs WHERE id = ?'),
  );
  const leadProject = lazy(() => c.prepare('SELECT project_id FROM project_leads WHERE id = ?'));

  const get = (leadId: string, requestId: string): ProjectLeadStartRequestRecord | undefined => {
    const row = one().get(leadId, requestId) as RequestDbRow | undefined;
    return row ? toRecord(row) : undefined;
  };

  /** Moves a request from `from` to `to`, or says why it cannot. */
  function transition(
    leadId: string,
    requestId: string,
    from: ProjectLeadStartRequestState,
    to: ProjectLeadStartRequestState,
    reasonIn: string | undefined,
  ): ProjectLeadStartRequestRecord | undefined {
    const reason = parseInput(reasonText, reasonIn ?? null, 'start request reason');
    const current = get(leadId, requestId);
    if (current === undefined) return undefined;
    if (current.state !== from) {
      throw new DbError('conflict', `start request is ${current.state}, not ${from}`);
    }
    move().run(to, reason, ctx.now().toISOString(), leadId, requestId, from);
    return get(leadId, requestId);
  }

  return {
    get,
    list(leadId, options = {}) {
      const rows = (all().all(leadId) as RequestDbRow[]).map(toRecord);
      const states = options.states;
      return states === undefined ? rows : rows.filter((r) => states.includes(r.state));
    },
    admitted(leadId) {
      return (admittedRows().all(leadId) as RequestDbRow[]).map(toRecord);
    },
    queuedFor(leadId, ticketId) {
      const row = queuedRow().get(leadId, ticketId) as RequestDbRow | undefined;
      return row ? toRecord(row) : undefined;
    },
    enqueue: c.transaction(
      (
        leadId: string,
        ticketId: string,
        optionsIn?: TicketRunOptions,
        meta: { origin?: ProjectLeadStartRequestOrigin; queuedFromColumn?: TicketStatus } = {},
      ) => {
        const options = parseInput(
          ProjectLeadStartRequestOptionsSchema,
          optionsIn ?? {},
          'run options',
        );
        const origin = parseInput(
          ProjectLeadStartRequestOriginSchema,
          meta.origin ?? 'board',
          'start request origin',
        );
        const column = parseInput(TicketStatusSchema, meta.queuedFromColumn ?? 'READY', 'column');
        const id = ctx.newId();
        const at = ctx.now().toISOString();
        guardWrite('start request', () =>
          insert().run(id, leadId, ticketId, JSON.stringify(options), origin, column, at, at),
        );
        const stored = get(leadId, id);
        if (stored === undefined) throw new Error('start request missing after insert');
        return stored;
      },
    ),
    admit: c.transaction(
      (leadId: string, requestId: string, byIn: ProjectLeadAdmittedBy, reason?: string) => {
        const by = parseInput(ProjectLeadAdmittedBySchema, byIn, 'admitted by');
        const moved = transition(leadId, requestId, 'queued', 'admitted', reason);
        if (moved === undefined) return undefined;
        setAdmittedBy().run(by, leadId, requestId);
        return get(leadId, requestId);
      },
    ),
    attachRun: c.transaction((leadId: string, requestId: string, runId: string) => {
      const request = get(leadId, requestId);
      if (request === undefined) return undefined;
      const run = runRow().get(runId) as
        { project_id: string; ticket_id: string | null } | undefined;
      if (run === undefined) throw new DbError('not_found', 'start request: no such run');
      const project = (leadProject().get(leadId) as { project_id: string } | undefined)?.project_id;
      if (run.project_id !== project || run.ticket_id !== request.ticketId) {
        throw new DbError('invalid_input', "the run is not a run of the request's own ticket");
      }
      guardWrite('start request', () =>
        setRun().run(runId, ctx.now().toISOString(), leadId, requestId),
      );
      return get(leadId, requestId);
    }),
    release: c.transaction(
      (leadId: string, requestId: string, outcome: 'finished' | 'discarded', reason?: string) =>
        transition(leadId, requestId, 'admitted', outcome, reason),
    ),
    cancel: c.transaction((leadId: string, requestId: string, reason?: string) =>
      transition(leadId, requestId, 'queued', 'cancelled', reason),
    ),
  };
}
