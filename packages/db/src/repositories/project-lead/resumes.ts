import {
  ProjectLeadResumeActionSchema,
  ProjectLeadResumeStateSchema,
  START_REQUEST_REASON_MAX_CHARS,
  type ProjectLeadResumeAction,
  type ProjectLeadResumeState,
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
 * An owner action that waits for a slot to resume its run (migration 0029; lead decision on the
 * P5 review, finding 1). It waits `queued`, ahead of every start request, until the server carries
 * it out (`resumed`) or it ends (`cancelled`: the owner withdrew it, the run ended, or the action
 * was refused when carried out).
 */
export interface ProjectLeadResumeRecord {
  id: string;
  leadId: string;
  runId: string;
  ticketId: string;
  action: ProjectLeadResumeAction;
  state: ProjectLeadResumeState;
  /** The app's own sentence for an action that ended without being carried out. */
  reason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectLeadResumesRepository {
  get(leadId: string, resumeId: string): ProjectLeadResumeRecord | undefined;
  /** The queued actions of a lead, oldest first. */
  queued(leadId: string): ProjectLeadResumeRecord[];
  /** The queued actions of every lead, oldest first: the machine's order. */
  queuedOnMachine(): ProjectLeadResumeRecord[];
  /** The run's queued action, if it has one. */
  queuedFor(runId: string): ProjectLeadResumeRecord | undefined;
  /**
   * Keeps an action. `conflict` when the run already has one waiting; `invalid_input` for an
   * action core refuses or a run that is not the ticket's in the lead's project.
   */
  enqueue(
    leadId: string,
    runId: string,
    ticketId: string,
    action: ProjectLeadResumeAction,
  ): ProjectLeadResumeRecord;
  /** `queued` to `resumed` or `cancelled`. `conflict` unless it is queued; undefined if unknown. */
  end(
    leadId: string,
    resumeId: string,
    to: 'resumed' | 'cancelled',
    reason?: string,
  ): ProjectLeadResumeRecord | undefined;
}

interface ResumeDbRow {
  id: string;
  lead_id: string;
  run_id: string;
  ticket_id: string;
  action: string;
  state: string;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

const T = 'project_lead_resume_requests';
const COLUMNS = 'id, lead_id, run_id, ticket_id, action, state, reason, created_at, updated_at';
const reasonText = nullable(textParser(1, START_REQUEST_REASON_MAX_CHARS));

function toRecord(row: ResumeDbRow): ProjectLeadResumeRecord {
  return {
    id: row.id,
    leadId: row.lead_id,
    runId: row.run_id,
    ticketId: row.ticket_id,
    action: parseStoredJson(ProjectLeadResumeActionSchema, row.action, T, 'action'),
    state: parseStored(ProjectLeadResumeStateSchema, row.state, T, 'state'),
    reason: parseStored(reasonText, row.reason, T, 'reason'),
    createdAt: storedTimestamp(row.created_at, T, 'created_at'),
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
  };
}

export function createProjectLeadResumesRepository(
  ctx: RepositoryContext,
): ProjectLeadResumesRepository {
  const c = ctx.connection;
  const one = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND id = ?`));
  const queuedRows = lazy(() =>
    c.prepare(
      `SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND state = 'queued' ORDER BY created_at, rowid`,
    ),
  );
  const machineRows = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE state = 'queued' ORDER BY created_at, rowid`),
  );
  const forRun = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE run_id = ? AND state = 'queued'`),
  );
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (id, lead_id, run_id, ticket_id, action, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ),
  );
  const move = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET state = ?, reason = COALESCE(?, reason), updated_at = ?
       WHERE lead_id = ? AND id = ? AND state = 'queued'`,
    ),
  );

  const get = (leadId: string, resumeId: string): ProjectLeadResumeRecord | undefined => {
    const row = one().get(leadId, resumeId) as ResumeDbRow | undefined;
    return row ? toRecord(row) : undefined;
  };

  return {
    get,
    queued(leadId) {
      return (queuedRows().all(leadId) as ResumeDbRow[]).map(toRecord);
    },
    queuedOnMachine() {
      return (machineRows().all() as ResumeDbRow[]).map(toRecord);
    },
    queuedFor(runId) {
      const row = forRun().get(runId) as ResumeDbRow | undefined;
      return row ? toRecord(row) : undefined;
    },
    enqueue: c.transaction(
      (leadId: string, runId: string, ticketId: string, actionIn: ProjectLeadResumeAction) => {
        const action = parseInput(ProjectLeadResumeActionSchema, actionIn, 'resume action');
        if (forRun().get(runId) !== undefined) {
          throw new DbError('conflict', 'the run already has an owner action waiting');
        }
        const id = ctx.newId();
        const at = ctx.now().toISOString();
        // The trigger refuses a run of another ticket or project (`invalid_input`).
        guardWrite('resume request', () =>
          insert().run(id, leadId, runId, ticketId, JSON.stringify(action), at, at),
        );
        const stored = get(leadId, id);
        if (stored === undefined) throw new Error('resume request missing after insert');
        return stored;
      },
    ),
    end: c.transaction(
      (leadId: string, resumeId: string, to: 'resumed' | 'cancelled', reasonIn?: string) => {
        const reason = parseInput(reasonText, reasonIn ?? null, 'resume reason');
        const current = get(leadId, resumeId);
        if (current === undefined) return undefined;
        if (current.state !== 'queued') {
          throw new DbError('conflict', `resume request is ${current.state}, not queued`);
        }
        move().run(to, reason, ctx.now().toISOString(), leadId, resumeId);
        return get(leadId, resumeId);
      },
    ),
  };
}
