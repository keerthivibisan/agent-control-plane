import type { Logger } from '../logger.js';

/**
 * ADR-0044 §8 step 3, ADR-0043 §1: one admission point for every managed session ACP starts (a
 * run's agents, a lead's follow-up turn, the project assistant, and later a standing lead's turn).
 * Pure bookkeeping: no timers, no I/O. The callers own what happens around a slot (the VM lease,
 * the stop, the cleanup); this class only counts and orders.
 */

/**
 * At most this many managed sessions are starting, running or stopping at once on the machine
 * (ADR-0043: the owner's 8 GiB Mac). The one place the value lives.
 */
export const MAX_MANAGED_SESSIONS = 3;

/**
 * Of those, this many are held back for a standing lead's turn while any project has its lead
 * switched on (ADR-0044 §8 step 3). With no lead on, nothing is held back: the slot is free for
 * everyone, so a project without the lead sees only the cap itself.
 */
export const LEAD_RESERVED_SESSIONS = 1;

/**
 * What a session is for:
 * - `standing-lead`: a standing lead's turn (ADR-0044). The only class that may use the reserved slot.
 * - `control`: a session that holds a slot while it waits for others, today's per-run lead and a
 *   lead's follow-up turn. Never more than all but one of the open slots, so the sessions it waits
 *   for can always start.
 * - `agent`: every other session (planner, researcher, helper, tester, reviewer, assistant).
 */
export type SessionClass = 'standing-lead' | 'control' | 'agent';

export interface SessionRequest {
  class: SessionClass;
  /** Names the launch for `cancel` (an agent run id, an assistant chat id). Unique while waiting. */
  key: string;
  /** What `cancelGroup` cancels together (a run id). */
  group?: string;
}

/** A slot in use. `release` is idempotent: the first call frees it, later ones do nothing. */
export interface SessionSlot {
  readonly class: SessionClass;
  readonly key: string;
  release(): void;
}

export interface SessionTicket {
  /** Set when a slot was free: the caller goes on at once, in the same turn of the event loop. */
  readonly slot: SessionSlot | undefined;
  /**
   * Resolves with the slot when it is the request's turn, or with `null` when the request was
   * cancelled (or the scheduler closed) first. Already settled when `slot` is set.
   */
  readonly granted: Promise<SessionSlot | null>;
}

export interface SessionSchedulerStats {
  cap: number;
  reserved: number;
  /** Whether the reserved slot is held back right now. */
  reserving: boolean;
  running: Record<SessionClass, number>;
  waiting: number;
}

export interface SessionSchedulerDeps {
  /** Whether any project has its standing lead on. Read at every decision. Default: never. */
  leadOn?: () => boolean;
  /** Default `MAX_MANAGED_SESSIONS`. */
  cap?: number;
  /** Default `LEAD_RESERVED_SESSIONS`. */
  reserved?: number;
  logger?: Logger;
}

export interface SessionScheduler {
  /**
   * Takes a slot now when one is free for the request's class; otherwise the request waits in
   * arrival order. A waiting request never expires: it is granted when a slot frees, or cancelled.
   */
  acquire(request: SessionRequest): SessionTicket;
  /** Cancels the waiting request named `key`. False when none waits under that key. */
  cancel(key: string): boolean;
  /** Cancels every waiting request of `group`; the count. A slot already granted is untouched. */
  cancelGroup(group: string): number;
  /** Looks again at the waiting requests (the lead was switched on or off). */
  poke(): void;
  /** Cancels every waiting request and refuses new waits. Slots in use stay until released. */
  close(): void;
  stats(): SessionSchedulerStats;
}

interface Waiter {
  request: SessionRequest;
  resolve: (slot: SessionSlot | null) => void;
  /** Set when the request was granted, so `acquire` can tell a slot that came at once. */
  slot?: SessionSlot;
}

export function createSessionScheduler(deps: SessionSchedulerDeps = {}): SessionScheduler {
  const cap = deps.cap ?? MAX_MANAGED_SESSIONS;
  const reserved = deps.reserved ?? LEAD_RESERVED_SESSIONS;
  // A `control` session needs one open slot besides its own for the sessions it waits for, so at
  // least two must be open to anyone but a standing lead.
  if (!Number.isInteger(cap) || !Number.isInteger(reserved) || reserved < 0 || cap - reserved < 2) {
    throw new Error('The session cap must leave at least two slots that are not reserved.');
  }
  const leadOn = deps.leadOn ?? (() => false);
  const running: Record<SessionClass, number> = { 'standing-lead': 0, control: 0, agent: 0 };
  const waiters: Waiter[] = [];
  let closed = false;

  const total = () => running['standing-lead'] + running.control + running.agent;
  const reserving = () => reserved > 0 && leadOn();
  /** Slots open to sessions that are not a standing lead's. */
  const openSlots = () => cap - (reserving() ? reserved : 0);

  function admissible(c: SessionClass): boolean {
    if (total() >= cap) return false;
    if (c === 'standing-lead') return true;
    const others = running.control + running.agent;
    if (others >= openSlots()) return false;
    // One slot stays for the sessions a control session waits for (see `SessionClass`).
    return c !== 'control' || running.control < openSlots() - 1;
  }

  function take(request: SessionRequest): SessionSlot {
    running[request.class]++;
    let held = true;
    return {
      class: request.class,
      key: request.key,
      release() {
        if (!held) return;
        held = false;
        running[request.class]--;
        drain();
      },
    };
  }

  /**
   * Grants waiting requests that can run now. A standing lead goes first (it has its own slot);
   * the rest go in arrival order, and one that cannot run yet (a `control` session at its limit)
   * does not hold back a later request that can.
   */
  function drain(): void {
    const order = [
      ...waiters.filter((w) => w.request.class === 'standing-lead'),
      ...waiters.filter((w) => w.request.class !== 'standing-lead'),
    ];
    for (const waiter of order) {
      if (!admissible(waiter.request.class)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.slot = take(waiter.request);
      waiter.resolve(waiter.slot);
    }
  }

  function cancelWhere(match: (w: Waiter) => boolean): number {
    const gone = waiters.filter(match);
    for (const waiter of gone) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(null);
    }
    // A cancelled control request may have been the one that blocked a later request.
    if (gone.length > 0) drain();
    return gone.length;
  }

  return {
    acquire(request) {
      if (closed) return { slot: undefined, granted: Promise.resolve(null) };
      let resolve!: (slot: SessionSlot | null) => void;
      const granted = new Promise<SessionSlot | null>((r) => (resolve = r));
      // Joins the line, then the line is looked at: a request runs at once only when no older
      // request that can run is ahead of it.
      const waiter: Waiter = { request, resolve };
      waiters.push(waiter);
      drain();
      if (waiter.slot === undefined) {
        deps.logger?.log('info', 'session waits for a slot', {
          class: request.class,
          running: total(),
          waiting: waiters.length,
        });
      }
      return { slot: waiter.slot, granted };
    },

    cancel: (key) => cancelWhere((w) => w.request.key === key) > 0,
    cancelGroup: (group) => cancelWhere((w) => w.request.group === group),
    poke: drain,

    close() {
      closed = true;
      cancelWhere(() => true);
    },

    stats() {
      return {
        cap,
        reserved,
        reserving: reserving(),
        running: { ...running },
        waiting: waiters.length,
      };
    },
  };
}
