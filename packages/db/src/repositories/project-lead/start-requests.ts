import {
  ProjectLeadStartRequestOptionsSchema,
  ProjectLeadStartRequestStateSchema,
  type ProjectLeadStartRequestState,
  type TicketRunOptions,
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

/** A request to run a ticket, waiting for or holding the project's one slot (ADR-0044 §4). */
export interface ProjectLeadStartRequestRecord {
  id: string;
  leadId: string;
  ticketId: string;
  /** The run options the owner chose. */
  options: TicketRunOptions;
  state: ProjectLeadStartRequestState;
  /** The run made for it, once admitted. */
  runId: string | null;
  /** The app's own sentence for a discarded or cancelled request. */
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
  /** The one admitted request, if any. */
  admitted(leadId: string): ProjectLeadStartRequestRecord | undefined;
  /**
   * Puts a ticket in the queue. `conflict` when it already waits; `not_found` for an unknown lead
   * or ticket; `invalid_input` for a ticket of another project or options core refuses.
   */
  enqueue(
    leadId: string,
    ticketId: string,
    options?: TicketRunOptions,
  ): ProjectLeadStartRequestRecord;
  /**
   * Admits the oldest queued request, unless one is admitted already. `undefined` when nothing
   * waits or the slot is taken.
   */
  admitNext(leadId: string): ProjectLeadStartRequestRecord | undefined;
  /** Records the run made for an admitted request. */
  attachRun(
    leadId: string,
    requestId: string,
    runId: string,
  ): ProjectLeadStartRequestRecord | undefined;
  /** The owner finished or discarded the admitted ticket: its slot is free. */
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
  run_id: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

const T = 'project_lead_start_requests';
const COLUMNS = 'id, lead_id, ticket_id, options, state, run_id, reason, created_at, updated_at';
const reasonText = nullable(textParser(1, 300));

function toRecord(row: RequestDbRow): ProjectLeadStartRequestRecord {
  return {
    id: row.id,
    leadId: row.lead_id,
    ticketId: row.ticket_id,
    options: parseStoredJson(ProjectLeadStartRequestOptionsSchema, row.options, T, 'options'),
    state: parseStored(ProjectLeadStartRequestStateSchema, row.state, T, 'state'),
    runId: row.run_id,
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
  const admittedRow = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND state = 'admitted'`),
  );
  const oldestQueued = lazy(() =>
    c.prepare(
      `SELECT id FROM ${T} WHERE lead_id = ? AND state = 'queued' ORDER BY created_at, rowid LIMIT 1`,
    ),
  );
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (id, lead_id, ticket_id, options, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ),
  );
  const move = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET state = ?, reason = ?, updated_at = ?
       WHERE lead_id = ? AND id = ? AND state = ?`,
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
      const row = admittedRow().get(leadId) as RequestDbRow | undefined;
      return row ? toRecord(row) : undefined;
    },
    enqueue: c.transaction((leadId: string, ticketId: string, optionsIn?: TicketRunOptions) => {
      const options = parseInput(
        ProjectLeadStartRequestOptionsSchema,
        optionsIn ?? {},
        'run options',
      );
      const id = ctx.newId();
      const at = ctx.now().toISOString();
      guardWrite('start request', () =>
        insert().run(id, leadId, ticketId, JSON.stringify(options), at, at),
      );
      const stored = get(leadId, id);
      if (stored === undefined) throw new Error('start request missing after insert');
      return stored;
    }),
    admitNext: c.transaction((leadId: string) => {
      if (admittedRow().get(leadId) !== undefined) return undefined;
      const next = oldestQueued().get(leadId) as { id: string } | undefined;
      if (next === undefined) return undefined;
      return transition(leadId, next.id, 'queued', 'admitted', undefined);
    }),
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
