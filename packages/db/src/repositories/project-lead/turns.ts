import {
  PROJECT_LEAD_KEPT_TURNS,
  PROJECT_LEAD_MAX_BATCH_EVENTS,
  PROJECT_LEAD_MAX_EVENT_ATTEMPTS,
  ProjectLeadTurnStateSchema,
  YieldLeadInputSchema,
  type ProjectLeadNote,
  type ProjectLeadTurnState,
  type YieldLeadInput,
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
import { guardWrite, nonNegativeInt, textParser } from '../orchestration/shared.js';
import {
  EVENT_COLUMNS,
  toEventRecord,
  type EventDbRow,
  type ProjectLeadEventRecord,
} from './events.js';
import { LEAD_COLUMNS, toLeadRecord, type ProjectLeadDbRow } from './leads.js';
import type { ProjectLeadNotesRepository } from './notes.js';

/** The interrupt reason when the owner switched the lead off (`LeadTurnEndReason` `lead-off`). */
export const LEAD_OFF_REASON = 'lead-off';

/** One short session of the lead, serving the events of one run (ADR-0044 §3). */
export interface ProjectLeadTurnRecord {
  id: string;
  leadId: string;
  /** Null after the run was deleted. */
  runId: string | null;
  /** The lead agent's run, once one started. */
  agentRunId: string | null;
  /** The provider and its session id for this turn, once the session started (migration 0025). */
  provider: string | null;
  providerSessionId: string | null;
  state: ProjectLeadTurnState;
  /** 1, 2, 3 ... per lead. */
  generation: number;
  /** The app's own short reason; never a provider's text. */
  interruptReason: string | null;
  startedAt: string;
  updatedAt: string;
  endedAt: string | null;
}

export type ProjectLeadClaimRefusal = 'disabled' | 'needs_continue' | 'active_turn' | 'no_events';

export type ProjectLeadClaim =
  | { ok: true; turn: ProjectLeadTurnRecord; events: ProjectLeadEventRecord[] }
  | { ok: false; reason: ProjectLeadClaimRefusal };

export interface ProjectLeadYielded {
  turn: ProjectLeadTurnRecord;
  /** Events the yield named: now `handled`. */
  handled: number;
  /** Claimed events the yield did not name: back in the queue (or `blocked` after their last try). */
  released: number;
  notes: ProjectLeadNote[];
  /** Note changes that named a note the owner had already deleted. */
  skippedNoteUpdates: number;
}

export interface ProjectLeadTurnsRepository {
  get(turnId: string): ProjectLeadTurnRecord | undefined;
  /** The turn with the highest generation. */
  latest(leadId: string): ProjectLeadTurnRecord | undefined;
  /** The lead's newest turns, newest first; at most `limit` (1 to 200). */
  recent(leadId: string, limit: number): ProjectLeadTurnRecord[];
  /**
   * Notes the provider session this turn runs in, so its usage can be told apart from the other
   * turns' of the same run. Written once: a later call leaves the first value. `false` for an
   * unknown turn, or one that already has a session.
   */
  recordSession(turnId: string, provider: string, providerSessionId: string): boolean;
  /** The lead's one `ready`, `running` or `yielding` turn. */
  active(leadId: string): ProjectLeadTurnRecord | undefined;
  /**
   * Claims a bounded batch of the lead's queued events for one run and makes the turn that serves
   * them, in one transaction (ADR-0044 §3). Of two claims for one lead, one wins: the other gets
   * `active_turn`. Nothing is claimed for a lead that is off, or that waits for the owner to
   * continue after a restart. `not_found` for an unknown lead.
   */
  claim(leadId: string, runId: string, options?: { limit?: number }): ProjectLeadClaim;
  /** `ready` to `running`; records the lead agent's run when known. `conflict` from any other state. */
  markRunning(turnId: string, agentRunId?: string | null): ProjectLeadTurnRecord;
  /** `running` to `yielding`: the lead called `yield_lead` and the app is applying it. */
  markYielding(turnId: string): ProjectLeadTurnRecord;
  /**
   * Applies an accepted `yield_lead` and ends the turn `yielded`, in one transaction: the note
   * updates, the handled events, and the release of claimed events it did not name. All or none.
   * `conflict` unless the turn is `running` or `yielding`; `invalid_input` when the yield names
   * another run, an event this turn did not claim, or a note change over a cap.
   */
  completeYield(turnId: string, input: YieldLeadInput): ProjectLeadYielded;
  /**
   * Ends an active turn `interrupted` and releases its claimed events. A turn that already ended is
   * returned as it is: a late exit never undoes a yield. `undefined` for an unknown turn.
   */
  interrupt(turnId: string, reason: string): ProjectLeadTurnRecord | undefined;
  /**
   * After a restart: every active turn becomes `interrupted` (events released) and its lead waits
   * for the owner to continue. No lead session survives a restart, so none is relaunched.
   * Returns the number of turns interrupted.
   */
  recoverInterrupted(reason: string): number;
  /**
   * The owner's Continue: the lead may claim again, and its `blocked` events go back to the queue
   * with their tries reset. Returns how many events were requeued.
   */
  continueLead(leadId: string): { requeued: number };
}

interface TurnDbRow {
  id: string;
  lead_id: string;
  run_id: string | null;
  agent_run_id: string | null;
  provider: string | null;
  provider_session_id: string | null;
  state: string;
  generation: number;
  interrupt_reason: string | null;
  started_at: string;
  updated_at: string;
  ended_at: string | null;
}

const T = 'project_lead_turns';
const COLUMNS =
  'id, lead_id, run_id, agent_run_id, provider, provider_session_id, state, generation, interrupt_reason, started_at, updated_at, ended_at';
const ACTIVE = "('ready', 'running', 'yielding')";
const reasonText = textParser(1, 200);
const providerText = textParser(1, 40);
const sessionIdText = textParser(1, 200);

function toTurn(row: TurnDbRow): ProjectLeadTurnRecord {
  return {
    id: row.id,
    leadId: row.lead_id,
    runId: row.run_id,
    agentRunId: row.agent_run_id,
    provider: row.provider,
    providerSessionId: row.provider_session_id,
    state: parseStored(ProjectLeadTurnStateSchema, row.state, T, 'state'),
    generation: parseStored(nonNegativeInt, row.generation, T, 'generation'),
    interruptReason: row.interrupt_reason,
    startedAt: storedTimestamp(row.started_at, T, 'started_at'),
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
    endedAt: storedTimestampOrNull(row.ended_at, T, 'ended_at'),
  };
}

export function createProjectLeadTurnsRepository(
  ctx: RepositoryContext,
  notes: ProjectLeadNotesRepository,
): ProjectLeadTurnsRepository {
  const c = ctx.connection;
  const byId = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE id = ?`));
  const latest = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? ORDER BY generation DESC LIMIT 1`),
  );
  const recentRows = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? ORDER BY generation DESC LIMIT ?`),
  );
  const setSession = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET provider = ?, provider_session_id = ?, updated_at = ?
       WHERE id = ? AND provider_session_id IS NULL`,
    ),
  );
  const active = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE lead_id = ? AND state IN ${ACTIVE}`),
  );
  const leadRow = lazy(() => c.prepare(`SELECT ${LEAD_COLUMNS} FROM project_leads WHERE id = ?`));
  const queued = lazy(() =>
    c.prepare(
      `SELECT ${EVENT_COLUMNS} FROM project_lead_events
       WHERE lead_id = ? AND run_id = ? AND state = 'queued' ORDER BY sequence LIMIT ?`,
    ),
  );
  const nextGeneration = lazy(() =>
    c.prepare(`SELECT COALESCE(MAX(generation), 0) + 1 AS g FROM ${T} WHERE lead_id = ?`),
  );
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (id, lead_id, run_id, state, generation, started_at, updated_at)
       VALUES (?, ?, ?, 'ready', ?, ?, ?) RETURNING ${COLUMNS}`,
    ),
  );
  const claimEvent = lazy(() =>
    c.prepare(
      `UPDATE project_lead_events
       SET state = 'claimed', attempts = attempts + 1, turn_id = ?, updated_at = ?
       WHERE id = ? AND state = 'queued'`,
    ),
  );
  const claimedBy = lazy(() =>
    c.prepare(
      `SELECT ${EVENT_COLUMNS} FROM project_lead_events
       WHERE turn_id = ? AND state = 'claimed' ORDER BY sequence`,
    ),
  );
  const handle = lazy(() =>
    c.prepare(
      `UPDATE project_lead_events SET state = 'handled', handled_at = ?, updated_at = ?
       WHERE id = ? AND turn_id = ? AND state = 'claimed'`,
    ),
  );
  // A claimed event goes back to the queue, or is blocked after its last try.
  // The owner switching the lead off is not the events' fault: the try it took is given back.
  const refundTry = lazy(() =>
    c.prepare(
      `UPDATE project_lead_events SET attempts = MAX(attempts - 1, 0), updated_at = ?
       WHERE turn_id = ? AND state = 'claimed'`,
    ),
  );
  const release = lazy(() =>
    c.prepare(
      `UPDATE project_lead_events
       SET state = CASE WHEN attempts >= ${PROJECT_LEAD_MAX_EVENT_ATTEMPTS} THEN 'blocked' ELSE 'queued' END,
           updated_at = ?
       WHERE turn_id = ? AND state = 'claimed'`,
    ),
  );
  const agentRunRow = lazy(() => c.prepare('SELECT run_id FROM agent_runs WHERE id = ?'));
  const setRunning = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET state = 'running', agent_run_id = ?, updated_at = ?
       WHERE id = ? AND state = 'ready'`,
    ),
  );
  const setYielding = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET state = 'yielding', updated_at = ? WHERE id = ? AND state = 'running'`,
    ),
  );
  const end = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET state = ?, interrupt_reason = ?, updated_at = ?, ended_at = ?
       WHERE id = ? AND state IN ${ACTIVE}`,
    ),
  );
  const allActive = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE state IN ${ACTIVE} ORDER BY lead_id`),
  );
  const needContinue = lazy(() =>
    c.prepare('UPDATE project_leads SET needs_continue = 1, updated_at = ? WHERE id = ?'),
  );
  const clearContinue = lazy(() =>
    c.prepare('UPDATE project_leads SET needs_continue = 0, updated_at = ? WHERE id = ?'),
  );
  const requeueBlocked = lazy(() =>
    c.prepare(
      `UPDATE project_lead_events SET state = 'queued', attempts = 0, updated_at = ?
       WHERE lead_id = ? AND state = 'blocked'`,
    ),
  );
  const prune = lazy(() =>
    c.prepare(`DELETE FROM ${T} WHERE lead_id = ? AND state NOT IN ${ACTIVE} AND generation <= ?`),
  );

  const get = (turnId: string): ProjectLeadTurnRecord | undefined => {
    const row = byId().get(turnId) as TurnDbRow | undefined;
    return row ? toTurn(row) : undefined;
  };
  const need = (turnId: string): ProjectLeadTurnRecord => {
    const turn = get(turnId);
    if (turn === undefined) throw new DbError('not_found', 'project lead turn: no such turn');
    return turn;
  };
  const stateError = (turn: ProjectLeadTurnRecord, wanted: string): DbError =>
    new DbError('conflict', `project lead turn is ${turn.state}, not ${wanted}`);

  /** Ends an active turn and releases what it claimed. The caller has checked it is active. */
  function endTurn(
    turn: ProjectLeadTurnRecord,
    state: 'yielded' | 'interrupted',
    reason: string | null,
  ) {
    const at = ctx.now().toISOString();
    end().run(state, reason, at, at, turn.id);
    release().run(at, turn.id);
  }

  const claim = c.transaction(
    (leadId: string, runId: string, options: { limit?: number }): ProjectLeadClaim => {
      const lead = leadRow().get(leadId) as ProjectLeadDbRow | undefined;
      if (lead === undefined) throw new DbError('not_found', 'project lead: no such lead');
      const record = toLeadRecord(lead);
      if (!record.enabled) return { ok: false, reason: 'disabled' };
      if (record.needsContinue) return { ok: false, reason: 'needs_continue' };
      if (active().get(leadId) !== undefined) return { ok: false, reason: 'active_turn' };
      const limit = Math.min(
        Math.max(1, Math.trunc(options.limit ?? PROJECT_LEAD_MAX_BATCH_EVENTS)),
        PROJECT_LEAD_MAX_BATCH_EVENTS,
      );
      const events = queued().all(leadId, runId, limit) as EventDbRow[];
      if (events.length === 0) return { ok: false, reason: 'no_events' };
      const at = ctx.now().toISOString();
      const generation = (nextGeneration().get(leadId) as { g: number }).g;
      const turn = toTurn(
        guardWrite(
          'project lead turn',
          () => insert().get(ctx.newId(), leadId, runId, generation, at, at) as TurnDbRow,
        ),
      );
      for (const event of events) claimEvent().run(turn.id, at, event.id);
      prune().run(leadId, generation - PROJECT_LEAD_KEPT_TURNS);
      return {
        ok: true,
        turn,
        events: (claimedBy().all(turn.id) as EventDbRow[]).map(toEventRecord),
      };
    },
  );

  const completeYield = c.transaction((turnId: string, raw: YieldLeadInput): ProjectLeadYielded => {
    const input = parseInput(YieldLeadInputSchema, raw, 'yield_lead input');
    const turn = need(turnId);
    if (turn.state !== 'running' && turn.state !== 'yielding') {
      throw stateError(turn, 'running or yielding');
    }
    if (turn.runId !== input.runId) {
      throw new DbError('invalid_input', 'yield_lead names a run this turn does not serve');
    }
    const claimed = (claimedBy().all(turn.id) as EventDbRow[]).map(toEventRecord);
    const claimedIds = new Set(claimed.map((e) => e.id));
    for (const id of input.handledEventIds) {
      if (!claimedIds.has(id)) {
        throw new DbError('invalid_input', 'yield_lead names an event this turn did not claim');
      }
    }
    const applied = notes.apply(turn.leadId, input.noteUpdates);
    const at = ctx.now().toISOString();
    for (const id of input.handledEventIds) handle().run(at, at, id, turn.id);
    const released = claimed.length - input.handledEventIds.length;
    endTurn(turn, 'yielded', null);
    return {
      turn: need(turn.id),
      handled: input.handledEventIds.length,
      released,
      notes: applied.notes,
      skippedNoteUpdates: applied.skipped,
    };
  });

  const interrupt = c.transaction((turnId: string, reasonIn: string) => {
    const reason = parseInput(reasonText, reasonIn, 'interrupt reason');
    const turn = get(turnId);
    if (turn === undefined) return undefined;
    if (turn.state === 'yielded' || turn.state === 'interrupted') return turn;
    if (reason === LEAD_OFF_REASON) refundTry().run(ctx.now().toISOString(), turnId);
    endTurn(turn, 'interrupted', reason);
    return need(turnId);
  });

  return {
    get,
    latest(leadId) {
      const row = latest().get(leadId) as TurnDbRow | undefined;
      return row ? toTurn(row) : undefined;
    },
    recent(leadId, limit) {
      const n = Math.min(Math.max(1, Math.trunc(limit)), PROJECT_LEAD_KEPT_TURNS);
      return (recentRows().all(leadId, n) as TurnDbRow[]).map(toTurn);
    },
    recordSession(turnId, provider, providerSessionId) {
      const p = parseInput(providerText, provider, 'turn provider');
      const id = parseInput(sessionIdText, providerSessionId, 'turn session id');
      return setSession().run(p, id, ctx.now().toISOString(), turnId).changes > 0;
    },
    active(leadId) {
      const row = active().get(leadId) as TurnDbRow | undefined;
      return row ? toTurn(row) : undefined;
    },
    claim: (leadId, runId, options = {}) => claim(leadId, runId, options),
    markRunning: c.transaction((turnId: string, agentRunId?: string | null) => {
      const turn = need(turnId);
      if (agentRunId !== undefined && agentRunId !== null) {
        const agent = agentRunRow().get(agentRunId) as { run_id: string } | undefined;
        if (agent === undefined) throw new DbError('not_found', 'project lead turn: no such agent');
        if (agent.run_id !== turn.runId) {
          throw new DbError('invalid_input', 'the agent does not belong to the run of this turn');
        }
      }
      const changed = guardWrite('project lead turn', () =>
        setRunning().run(agentRunId ?? null, ctx.now().toISOString(), turnId),
      ).changes;
      if (changed === 0) throw stateError(turn, 'ready');
      return need(turnId);
    }),
    markYielding: c.transaction((turnId: string) => {
      const turn = need(turnId);
      if (setYielding().run(ctx.now().toISOString(), turnId).changes === 0) {
        throw stateError(turn, 'running');
      }
      return need(turnId);
    }),
    completeYield: (turnId, input) => completeYield(turnId, input),
    interrupt: (turnId, reason) => interrupt(turnId, reason),
    recoverInterrupted: c.transaction((reasonIn: string) => {
      const reason = parseInput(reasonText, reasonIn, 'interrupt reason');
      const turns = (allActive().all() as TurnDbRow[]).map(toTurn);
      const at = ctx.now().toISOString();
      for (const turn of turns) {
        endTurn(turn, 'interrupted', reason);
        needContinue().run(at, turn.leadId);
      }
      return turns.length;
    }),
    continueLead: c.transaction((leadId: string) => {
      const at = ctx.now().toISOString();
      clearContinue().run(at, leadId);
      return { requeued: requeueBlocked().run(at, leadId).changes };
    }),
  };
}
