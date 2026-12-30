import type { ProjectLeadRecord, ProjectLeadRepositories, ProjectLeadTurnRecord } from '@acp/db';
import { PROJECT_LEAD_TURN_TIMEOUT_MS, type StartTicketMode } from '@acp/core';
import type { SessionScheduler, SessionSlot } from '../control/session-scheduler.js';
import { errorFields, type Logger } from '../logger.js';
import { leadTurnBrief, type LeadTurnTicket } from './turn-brief.js';

/**
 * ADR-0044 §3, §6, §8 step 4: the wake loop. It claims a bounded batch of one run's queued events
 * for a standing lead, starts a fresh short session for the turn through the session scheduler's
 * reserved slot, and ends the turn. There is no timer here that decides anything: the loop runs
 * when something poked it (an event was recorded, a turn ended, the lead was switched on or the
 * owner continued), and the one timer is the turn's own time limit.
 *
 * **A turn ends with an accepted `yield_lead` (step 5), or it is interrupted.** A session that
 * ends, errors, times out or is refused without an accepted yield is an interrupted turn: its
 * events go back to the queue and a third try blocks them. Success is never inferred from a
 * session that ended quietly. An accepted yield is written by the tool bridge in one transaction
 * (`turns.completeYield`); the bridge then tells the loop (`yielded`), which stops the session.
 * Ending a turn that already yielded writes nothing, so a late exit never undoes a yield.
 */

/** What the server's control service gives the loop: one session per turn, in the project VM. */
export interface LeadTurnStartInput {
  projectId: string;
  runId: string;
  turnId: string;
  generation: number;
  prompt: string;
  /** ADR-0048 §3: the form of `start_ticket` the turn is offered; absent, it is not offered. */
  startTickets?: StartTicketMode;
  /** The standing-lead slot. The launcher owns it from here and releases it when the session is over. */
  slot: SessionSlot;
}

export type LeadTurnStart =
  | {
      ok: true;
      /** The engine agent id of the run's lead, whose identity the session borrows (ADR-0044 §1). */
      agentRunId: string;
      /** Settles when the session is over, however it ended; never rejects. */
      ended: Promise<void>;
      /** Asks the session to stop; the launcher confirms it in `ended`. */
      stop(): void;
    }
  | { ok: false; reason: string };

export interface LeadTurnLauncher {
  start(input: LeadTurnStartInput): Promise<LeadTurnStart>;
}

export type LeadTurnEndReason =
  | 'ended-without-yield'
  | 'launch-refused'
  | 'timeout'
  | 'cancelled'
  | 'project-removed'
  | 'lead-off'
  | 'stopped'
  | 'yielded';

export interface LeadWakeLoopDeps {
  repos: Pick<ProjectLeadRepositories, 'leads' | 'events' | 'notes' | 'turns' | 'questions'>;
  sessions: SessionScheduler;
  launcher: LeadTurnLauncher;
  /** The dispatch switch (server-internal, off by default). */
  dispatch: () => boolean;
  /** The ticket's key, title and description for the brief; `undefined` when it is gone. */
  ticketOf?: (ticketId: string) => LeadTurnTicket | undefined;
  logger: Logger;
  /** Limit of one turn; default `PROJECT_LEAD_TURN_TIMEOUT_MS`. */
  turnTimeoutMs?: number;
  /**
   * ADR-0046 §12: the run's workflow in words for the brief, or undefined when the run is not
   * there or has none. It may throw: a turn then goes without it.
   */
  workflowOf?: (runId: string) => string | undefined;
  /**
   * ADR-0046 §7, §9: the run's lead autonomy, the playbook choice it waits for and its decisions
   * in words for the brief (`autonomyBrief`); undefined for a strict run. May throw.
   */
  autonomyOf?: (runId: string) => string | undefined;
  /**
   * ADR-0048 §3: the project's start queue for the brief (`StartQueue.brief`) and the form of
   * `start_ticket` its turns are offered. Absent, turns are as before ADR-0048. May throw.
   */
  startQueue?: {
    brief(projectId: string): string | undefined;
    startTicketModeOf(projectId: string): StartTicketMode | undefined;
  };
  /** Injected for tests. */
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
}

export interface LeadWakeLoop {
  /**
   * Looks at every lead that is on and starts a turn for each that has queued events and no turn.
   * Single-flight: a call during a pass joins one follow-up pass. Resolves when the pass is done
   * (it does not wait for the turns it started).
   */
  wake(): Promise<void>;
  /** After a restart: active turns become interrupted and their leads wait for Continue. */
  recover(): number;
  /** True when `turnId` is the lead's active turn and `generation` is its generation. */
  accepts(turnId: string, generation: number): boolean;
  /**
   * Ends the turn as interrupted, for a caller that names the turn it believes is current. A stale
   * call (wrong generation, or a turn that already ended) changes nothing and answers false.
   */
  interruptTurn(turnId: string, generation: number, reason: LeadTurnEndReason): boolean;
  /**
   * Interrupts every turn of the project that is starting or running here, by the same path as
   * `interruptTurn`: the session is stopped at once and its slot and VM hold are freed once the
   * stop is confirmed. For the owner switching the lead off. Answers how many turns it ended.
   */
  interruptProject(projectId: string, reason: LeadTurnEndReason): number;
  /**
   * The tool bridge accepted a `yield_lead`, so the turn is already `yielded` in the database: stop
   * its session and its timer. A stale call (wrong generation, or no such turn here) changes
   * nothing and answers false.
   */
  yielded(turnId: string, generation: number): boolean;
  /** A project was removed: its turn's session is stopped and nothing is written for it. */
  forgetProject(projectId: string): void;
  /** Whether a turn of the project is starting or running in this process. */
  projectBusy(projectId: string): boolean;
  /** Stops every session and waits for them to end; writes nothing (a restart recovers). */
  close(): Promise<void>;
  /** Tests: resolves when no pass and no turn is in flight. */
  idle(): Promise<void>;
  stats(): { passes: number; turnsStarted: number; turnsYielded: number; turnsInterrupted: number };
}

interface ActiveTurn {
  turn: ProjectLeadTurnRecord;
  projectId: string;
  slotKey: string;
  stop: (() => void) | undefined;
  timer: unknown;
  /** Why the loop itself ended the session; absent when it ended on its own. */
  endedBy: LeadTurnEndReason | undefined;
  done: Promise<void>;
}

export function createLeadWakeLoop(deps: LeadWakeLoopDeps): LeadWakeLoop {
  const { repos, sessions } = deps;
  const timers = deps.timers ?? {
    set: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const turnTimeoutMs = deps.turnTimeoutMs ?? PROJECT_LEAD_TURN_TIMEOUT_MS;
  const active = new Map<string, ActiveTurn>();
  const stats = { passes: 0, turnsStarted: 0, turnsYielded: 0, turnsInterrupted: 0 };
  let closed = false;
  let current: Promise<void> | null = null;
  let rerun: Promise<void> | null = null;

  const slotKeyOf = (turnId: string) => `lead-turn:${turnId}`;

  function accepts(turnId: string, generation: number): boolean {
    const turn = repos.turns.get(turnId);
    if (turn === undefined || turn.generation !== generation) return false;
    return turn.state === 'ready' || turn.state === 'running' || turn.state === 'yielding';
  }

  /** Writes the interrupt, once, unless the loop is closing or the turn is stale. */
  function endTurn(entry: ActiveTurn, reason: LeadTurnEndReason): void {
    if (entry.timer !== undefined) timers.clear(entry.timer);
    entry.timer = undefined;
    active.delete(entry.turn.id);
    if (closed || entry.endedBy === 'project-removed') return;
    const { id, generation } = entry.turn;
    try {
      if (!accepts(id, generation)) {
        // An accepted yield already ended the turn; the exit after it is not an interrupt.
        if (repos.turns.get(id)?.state === 'yielded') stats.turnsYielded++;
        return;
      }
      repos.turns.interrupt(id, reason);
      stats.turnsInterrupted++;
      // Ids and a reason only: no text of the lead's, no event content.
      deps.logger.log('info', 'lead turn interrupted', {
        leadId: entry.turn.leadId,
        turnId: id,
        generation,
        reason,
      });
    } catch (error) {
      deps.logger.log('error', 'lead turn not ended', { turnId: id, ...errorFields(error) });
    }
  }

  async function runTurn(
    lead: ProjectLeadRecord,
    turn: ProjectLeadTurnRecord,
    entry: ActiveTurn,
    prompt: string,
    startTickets?: StartTicketMode,
  ): Promise<void> {
    const runId = turn.runId;
    // A claim names a run; a turn without one cannot exist.
    if (runId === null) {
      endTurn(entry, 'launch-refused');
      return;
    }
    const ticket = sessions.acquire({
      class: 'standing-lead',
      key: entry.slotKey,
      group: runId,
    });
    const slot = ticket.slot ?? (await ticket.granted);
    if (slot === null || closed || entry.endedBy !== undefined) {
      slot?.release();
      endTurn(entry, entry.endedBy ?? 'cancelled');
      return;
    }
    let started: LeadTurnStart;
    try {
      started = await deps.launcher.start({
        projectId: lead.projectId,
        runId,
        turnId: turn.id,
        generation: turn.generation,
        prompt,
        ...(startTickets !== undefined && { startTickets }),
        slot,
      });
    } catch (error) {
      slot.release();
      deps.logger.log('error', 'lead turn launch failed', {
        turnId: turn.id,
        ...errorFields(error),
      });
      endTurn(entry, 'launch-refused');
      return;
    }
    if (!started.ok) {
      // The launcher owns the slot and has freed it (after the VM's stop is confirmed, when it
      // held one): releasing it here would free it too early.
      deps.logger.log('info', 'lead turn not started', { turnId: turn.id, code: started.reason });
      endTurn(entry, entry.endedBy ?? 'launch-refused');
      return;
    }
    entry.stop = () => started.stop();
    if (closed || entry.endedBy !== undefined) {
      started.stop();
    } else {
      try {
        repos.turns.markRunning(turn.id, started.agentRunId);
        stats.turnsStarted++;
      } catch (error) {
        // The turn was ended under us (a stale or removed turn): the session must not go on.
        deps.logger.log('warn', 'lead turn not marked running', {
          turnId: turn.id,
          ...errorFields(error),
        });
        entry.endedBy ??= 'stopped';
        started.stop();
      }
      if (entry.endedBy === undefined) {
        entry.timer = timers.set(() => {
          entry.endedBy ??= 'timeout';
          started.stop();
        }, turnTimeoutMs);
      }
    }
    await started.ended;
    endTurn(entry, entry.endedBy ?? 'ended-without-yield');
  }

  /** A ticket that cannot be read leaves the brief without its text; the turn still runs. */
  function readTicket(ticketId: string): LeadTurnTicket | undefined {
    try {
      return deps.ticketOf?.(ticketId);
    } catch (error) {
      deps.logger.log('warn', 'lead brief ticket unreadable', { ticketId, ...errorFields(error) });
      return undefined;
    }
  }

  /**
   * ADR-0048 §3: the run the next turn serves. Runs are taken in turn: the run whose oldest queued
   * event is oldest, but not the run of the previous turn while another run has events, so a busy
   * run never starves the others. One turn at a time per lead stays.
   */
  function nextRunFor(lead: ProjectLeadRecord): string | undefined {
    const order = repos.events.queuedRunIds(lead.id);
    const [first, second] = order;
    if (first === undefined) return undefined;
    if (second !== undefined && repos.turns.latest(lead.id)?.runId === first) return second;
    return first;
  }

  /** Claims one run's batch for one lead and starts its turn. */
  function claimFor(lead: ProjectLeadRecord): void {
    const runId = nextRunFor(lead);
    if (runId === undefined) return;
    const claim = repos.turns.claim(lead.id, runId);
    if (!claim.ok) return;
    const { turn, events } = claim;
    const ticketId = events[0]?.ticketId;
    // The owner's answers this batch carries: stored question and answer text, shown to the lead
    // once (ADR-0044 §2: owner-visible rows, not event content). Delivered once it is in a brief.
    const answers = [];
    for (const event of events) {
      const match = /^question:(.+):answered$/.exec(event.sourceKey);
      const questionId = match?.[1];
      if (event.kind !== 'owner_reply' || questionId === undefined) continue;
      const question = repos.questions.get(lead.id, questionId);
      if (question === undefined || question.answer === null) continue;
      answers.push(question);
      if (question.delivery === 'pending') {
        repos.questions.setDelivery(lead.id, questionId, 'delivered');
      }
    }
    let workflow: string | undefined;
    try {
      workflow = deps.workflowOf?.(runId);
    } catch (error) {
      deps.logger.log('warn', 'lead turn workflow unreadable', { runId, ...errorFields(error) });
    }
    let autonomy: string | undefined;
    try {
      autonomy = deps.autonomyOf?.(runId);
    } catch (error) {
      deps.logger.log('warn', 'lead turn autonomy unreadable', { runId, ...errorFields(error) });
    }
    const ticket = ticketId === undefined ? undefined : readTicket(ticketId);
    let queue: string | undefined;
    let startTickets: StartTicketMode | undefined;
    try {
      queue = deps.startQueue?.brief(lead.projectId);
      startTickets = deps.startQueue?.startTicketModeOf(lead.projectId);
    } catch (error) {
      deps.logger.log('warn', 'lead turn queue unreadable', {
        leadId: lead.id,
        ...errorFields(error),
      });
    }
    const prompt = leadTurnBrief({
      ...(queue !== undefined && { queue }),
      ...(workflow !== undefined && { workflow }),
      ...(autonomy !== undefined && { autonomy }),
      runId,
      ticketId: ticketId ?? '',
      ticket,
      generation: turn.generation,
      notes: repos.notes.list(lead.id),
      events,
      answers,
      openQuestions: repos.questions.list(lead.id, { state: 'open' }),
    });
    const entry: ActiveTurn = {
      turn,
      projectId: lead.projectId,
      slotKey: slotKeyOf(turn.id),
      stop: undefined,
      timer: undefined,
      endedBy: undefined,
      done: Promise.resolve(),
    };
    active.set(turn.id, entry);
    deps.logger.log('info', 'lead turn claimed', {
      leadId: lead.id,
      turnId: turn.id,
      generation: turn.generation,
      runId,
      events: events.length,
    });
    entry.done = runTurn(lead, turn, entry, prompt, startTickets)
      .catch((error: unknown) => {
        deps.logger.log('error', 'lead turn failed', { turnId: turn.id, ...errorFields(error) });
        endTurn(entry, 'stopped');
      })
      // The events went back to the queue (or were blocked): the loop looks again. The tries are
      // bounded by the claim itself, so this cannot spin.
      .finally(() => {
        if (!closed) {
          pass().catch((error: unknown) => {
            deps.logger.log('error', 'lead wake failed', errorFields(error));
          });
        }
      });
  }

  async function pass(): Promise<void> {
    if (closed) return;
    if (current !== null) {
      rerun ??= current.then(() => {
        rerun = null;
        return pass();
      });
      return rerun;
    }
    current = Promise.resolve()
      .then(() => {
        stats.passes++;
        if (!deps.dispatch()) return;
        for (const lead of repos.leads.listEnabled()) {
          // One turn at a time per lead: a lead with a turn in this process is left alone, and the
          // database refuses a second active turn anyway.
          if ([...active.values()].some((a) => a.turn.leadId === lead.id)) continue;
          try {
            claimFor(lead);
          } catch (error) {
            deps.logger.log('error', 'lead wake failed', {
              leadId: lead.id,
              ...errorFields(error),
            });
          }
        }
      })
      .finally(() => {
        current = null;
      });
    return current;
  }

  function interruptTurn(turnId: string, generation: number, reason: LeadTurnEndReason): boolean {
    if (!accepts(turnId, generation)) return false;
    const entry = active.get(turnId);
    if (entry === undefined) {
      repos.turns.interrupt(turnId, reason);
      stats.turnsInterrupted++;
      return true;
    }
    // The entry stays in `active` until `runTurn` is over, so no second session for this lead
    // can start beside a launch still under way; `runTurn` writes the interrupt itself.
    entry.endedBy = reason;
    sessions.cancel(entry.slotKey);
    entry.stop?.();
    return true;
  }

  return {
    wake: pass,
    recover() {
      const turns = repos.turns.recoverInterrupted('restart');
      if (turns > 0) deps.logger.log('info', 'lead turns interrupted by a restart', { turns });
      return turns;
    },
    accepts,
    interruptTurn,
    interruptProject(projectId, reason) {
      let ended = 0;
      for (const entry of [...active.values()]) {
        if (entry.projectId !== projectId || entry.endedBy !== undefined) continue;
        if (interruptTurn(entry.turn.id, entry.turn.generation, reason)) ended++;
      }
      return ended;
    },
    yielded(turnId, generation) {
      const turn = repos.turns.get(turnId);
      if (turn === undefined || turn.generation !== generation || turn.state !== 'yielded') {
        return false;
      }
      const entry = active.get(turnId);
      if (entry === undefined) return true;
      // The turn is over: the session has nothing left to do, and its time limit no longer counts.
      entry.endedBy ??= 'yielded';
      if (entry.timer !== undefined) timers.clear(entry.timer);
      entry.timer = undefined;
      entry.stop?.();
      return true;
    },
    forgetProject(projectId) {
      for (const entry of [...active.values()]) {
        if (entry.projectId !== projectId) continue;
        entry.endedBy = 'project-removed';
        sessions.cancel(entry.slotKey);
        entry.stop?.();
        if (entry.timer !== undefined) timers.clear(entry.timer);
        entry.timer = undefined;
        active.delete(entry.turn.id);
      }
    },
    projectBusy: (projectId) => [...active.values()].some((a) => a.projectId === projectId),
    async close() {
      closed = true;
      const entries = [...active.values()];
      for (const entry of entries) {
        if (entry.timer !== undefined) timers.clear(entry.timer);
        entry.timer = undefined;
        sessions.cancel(entry.slotKey);
        entry.stop?.();
      }
      await Promise.allSettled(entries.map((e) => e.done));
      while (current !== null || rerun !== null) await (rerun ?? current);
    },
    async idle() {
      for (let i = 0; i < 50; i++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (current !== null || rerun !== null) await (rerun ?? current);
        if (active.size === 0 && current === null && rerun === null) {
          await new Promise((resolve) => setImmediate(resolve));
          if (active.size === 0 && current === null && rerun === null) return;
        }
        await Promise.allSettled([...active.values()].map((a) => a.done));
      }
    },
    stats: () => ({ ...stats }),
  };
}
