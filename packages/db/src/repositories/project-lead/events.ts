import {
  ProjectLeadEventKindSchema,
  ProjectLeadEventStateSchema,
  ProjectLeadSourceKeySchema,
  type ProjectLeadEventKind,
  type ProjectLeadEventState,
} from '@acp/core';
import { DbError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import {
  parseInput,
  parseStored,
  storedTimestamp,
  storedTimestampOrNull,
} from '../../internal/validate.js';
import { guardWrite, nonNegativeInt } from '../orchestration/shared.js';

/** A fact the lead is told about. It carries a kind and a source key, never a message. */
export interface ProjectLeadEventRecord {
  id: string;
  leadId: string;
  /** 1, 2, 3 ... per lead, in the order the events were recorded. */
  sequence: number;
  runId: string;
  ticketId: string;
  kind: ProjectLeadEventKind;
  sourceKey: string;
  state: ProjectLeadEventState;
  /** Turns that claimed it. */
  attempts: number;
  /** The turn that claimed it last. */
  turnId: string | null;
  createdAt: string;
  updatedAt: string;
  handledAt: string | null;
}

export interface ProjectLeadEventInput {
  runId: string;
  ticketId: string;
  kind: ProjectLeadEventKind;
  /** Names the thing that happened; the same key recorded twice is one event. */
  sourceKey: string;
}

export interface ProjectLeadEventCounts {
  queued: number;
  claimed: number;
  blocked: number;
}

export interface ProjectLeadEventsRepository {
  /**
   * Records an event, or finds the one with the same source key (`created: false`, whatever its
   * state). `not_found` for an unknown lead, run or ticket; `invalid_input` for a run or ticket of
   * another project.
   */
  record(
    leadId: string,
    input: ProjectLeadEventInput,
  ): { event: ProjectLeadEventRecord; created: boolean };
  /** By sequence, oldest first; at most 200. */
  list(
    leadId: string,
    options?: { states?: readonly ProjectLeadEventState[]; runId?: string; limit?: number },
  ): ProjectLeadEventRecord[];
  counts(leadId: string): ProjectLeadEventCounts;
  /** The run of the oldest queued event: the run a turn would serve next. */
  nextRunId(leadId: string): string | undefined;
  /**
   * Every run with queued events, the run whose oldest queued event is oldest first (ADR-0048 §3:
   * the wake loop takes runs in turn from this order, so no run starves).
   */
  queuedRunIds(leadId: string): string[];
  /** The runs that host an event whose source key starts with `prefix`, any state, oldest first. */
  runsWithSourcePrefix(leadId: string, prefix: string): string[];
  /** Marks queued events `dropped` (a redundant notification); returns how many. */
  drop(leadId: string, eventIds: readonly string[]): number;
}

export interface EventDbRow {
  id: string;
  lead_id: string;
  sequence: number;
  run_id: string;
  ticket_id: string;
  kind: string;
  source_key: string;
  state: string;
  attempts: number;
  turn_id: string | null;
  created_at: string;
  updated_at: string;
  handled_at: string | null;
}

const T = 'project_lead_events';
export const EVENT_COLUMNS =
  'id, lead_id, sequence, run_id, ticket_id, kind, source_key, state, attempts, turn_id, created_at, updated_at, handled_at';
const MAX_LIST = 200;

export function toEventRecord(row: EventDbRow): ProjectLeadEventRecord {
  return {
    id: row.id,
    leadId: row.lead_id,
    sequence: row.sequence,
    runId: row.run_id,
    ticketId: row.ticket_id,
    kind: parseStored(ProjectLeadEventKindSchema, row.kind, T, 'kind'),
    sourceKey: parseStored(ProjectLeadSourceKeySchema, row.source_key, T, 'source_key'),
    state: parseStored(ProjectLeadEventStateSchema, row.state, T, 'state'),
    attempts: parseStored(nonNegativeInt, row.attempts, T, 'attempts'),
    turnId: row.turn_id,
    createdAt: storedTimestamp(row.created_at, T, 'created_at'),
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
    handledAt: storedTimestampOrNull(row.handled_at, T, 'handled_at'),
  };
}

export function createProjectLeadEventsRepository(
  ctx: RepositoryContext,
): ProjectLeadEventsRepository {
  const c = ctx.connection;
  const byKey = lazy(() =>
    c.prepare(`SELECT ${EVENT_COLUMNS} FROM ${T} WHERE lead_id = ? AND source_key = ?`),
  );
  const nextSequence = lazy(() =>
    c.prepare(
      `UPDATE project_leads SET last_sequence = last_sequence + 1, updated_at = ?
       WHERE id = ? RETURNING last_sequence`,
    ),
  );
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T}
         (id, lead_id, sequence, run_id, ticket_id, kind, source_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${EVENT_COLUMNS}`,
    ),
  );
  const count = lazy(() =>
    c.prepare(`SELECT state, COUNT(*) AS n FROM ${T} WHERE lead_id = ? GROUP BY state`),
  );
  const nextRun = lazy(() =>
    c.prepare(
      `SELECT run_id FROM ${T} WHERE lead_id = ? AND state = 'queued' ORDER BY sequence LIMIT 1`,
    ),
  );
  const prefixRuns = lazy(() =>
    c.prepare(
      `SELECT run_id FROM ${T} WHERE lead_id = ? AND source_key LIKE ? ESCAPE '\\' ORDER BY sequence`,
    ),
  );
  const queuedRuns = lazy(() =>
    c.prepare(
      `SELECT run_id FROM ${T} WHERE lead_id = ? AND state = 'queued'
       GROUP BY run_id ORDER BY MIN(sequence)`,
    ),
  );
  const dropOne = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET state = 'dropped', updated_at = ?
       WHERE lead_id = ? AND id = ? AND state = 'queued'`,
    ),
  );

  const record = c.transaction((leadId: string, raw: ProjectLeadEventInput) => {
    const kind = parseInput(ProjectLeadEventKindSchema, raw.kind, 'project lead event kind');
    const sourceKey = parseInput(ProjectLeadSourceKeySchema, raw.sourceKey, 'event source key');
    const existing = byKey().get(leadId, sourceKey) as EventDbRow | undefined;
    if (existing !== undefined) return { event: toEventRecord(existing), created: false };
    const at = ctx.now().toISOString();
    const next = nextSequence().get(at, leadId) as { last_sequence: number } | undefined;
    if (next === undefined) throw new DbError('not_found', 'project lead event: no such lead');
    const row = guardWrite(
      'project lead event',
      () =>
        insert().get(
          ctx.newId(),
          leadId,
          next.last_sequence,
          raw.runId,
          raw.ticketId,
          kind,
          sourceKey,
          at,
          at,
        ) as EventDbRow,
    );
    return { event: toEventRecord(row), created: true };
  });

  return {
    record: (leadId, input) => record(leadId, input),
    list(leadId, options = {}) {
      const where = ['lead_id = ?'];
      const args: unknown[] = [leadId];
      if (options.states !== undefined) {
        if (options.states.length === 0) return [];
        const states = options.states.map((s) =>
          parseInput(ProjectLeadEventStateSchema, s, 'project lead event state'),
        );
        where.push(`state IN (${states.map(() => '?').join(', ')})`);
        args.push(...states);
      }
      if (options.runId !== undefined) {
        where.push('run_id = ?');
        args.push(options.runId);
      }
      const limit = Math.min(Math.max(1, Math.trunc(options.limit ?? MAX_LIST)), MAX_LIST);
      // Built from fixed fragments and validated enum values; every value is a bound parameter.
      const sql = `SELECT ${EVENT_COLUMNS} FROM ${T} WHERE ${where.join(' AND ')} ORDER BY sequence LIMIT ${limit}`;
      return (c.prepare(sql).all(...args) as EventDbRow[]).map(toEventRecord);
    },
    counts(leadId) {
      const out: ProjectLeadEventCounts = { queued: 0, claimed: 0, blocked: 0 };
      for (const row of count().all(leadId) as { state: string; n: number }[]) {
        if (row.state === 'queued' || row.state === 'claimed' || row.state === 'blocked') {
          out[row.state] = row.n;
        }
      }
      return out;
    },
    nextRunId(leadId) {
      return (nextRun().get(leadId) as { run_id: string } | undefined)?.run_id;
    },
    queuedRunIds(leadId) {
      return (queuedRuns().all(leadId) as { run_id: string }[]).map((r) => r.run_id);
    },
    runsWithSourcePrefix(leadId, prefix) {
      const pattern = `${prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      return (prefixRuns().all(leadId, pattern) as { run_id: string }[]).map((r) => r.run_id);
    },
    drop: c.transaction((leadId: string, eventIds: readonly string[]) => {
      let dropped = 0;
      const at = ctx.now().toISOString();
      for (const id of eventIds) {
        dropped += dropOne().run(at, leadId, id).changes;
      }
      return dropped;
    }),
  };
}
