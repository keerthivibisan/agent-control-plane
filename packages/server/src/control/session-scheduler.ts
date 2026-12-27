import type { Logger } from '../logger.js';

/**
 * ADR-0044 §8 step 3 and §9, ADR-0043 §1: one admission point for every managed session ACP
 * starts. **The cap gates roots only.** A root is a session that nothing else waits for and that
 * starts a piece of work: a run's lead, a lead's follow-up turn, a standing lead's turn, a
 * project assistant chat. A child (planner, researcher, helper, tester, reviewer, rework turn) is
 * always admitted at once and only counted, so a tree of sessions that wait on each other can
 * never be stranded by the cap. Pure bookkeeping: no timers, no I/O. The callers own what happens
 * around a slot (the VM lease, the stop, the cleanup); this class only counts and orders.
 */

/**
 * At most this many roots (runs, chats and lead turns) are starting, running or stopping at once
 * on the machine (ADR-0043: the owner's 8 GiB Mac). Default; `ACP_MAX_SESSIONS` overrides it.
 */
export const MAX_MANAGED_SESSIONS = 3;
/** The least and the most `ACP_MAX_SESSIONS` may say. */
export const MIN_CONFIGURED_SESSIONS = 2;
export const MAX_CONFIGURED_SESSIONS = 16;

/**
 * Of those, this many are held back for a standing lead's turn while any project has its lead
 * switched on (ADR-0044 §8 step 3). With no lead on, nothing is held back: the slot is free for
 * every root, so a project without the lead sees only the cap itself.
 */
export const LEAD_RESERVED_SESSIONS = 1;

/**
 * What a session is for:
 * - `standing-lead`: a standing lead's turn (ADR-0044), a root. The only class that may use the
 *   reserved slot.
 * - `root`: a run's lead, a follow-up turn or an assistant chat. Waits for a slot.
 * - `child`: every other session of a run. Never waits; counted, but not limited (the count is not shown anywhere yet).
 */
export type SessionClass = 'standing-lead' | 'root' | 'child';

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
   * A `child` never waits: it always gets its slot at once.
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
  // A root must always be able to run when the reserve is held back, or nothing could start.
  if (!Number.isInteger(cap) || !Number.isInteger(reserved) || reserved < 0 || cap - reserved < 1) {
    throw new Error('The session cap must leave at least one slot that is not reserved.');
  }
  const leadOn = deps.leadOn ?? (() => false);
  const running: Record<SessionClass, number> = { 'standing-lead': 0, root: 0, child: 0 };
  const waiters: Waiter[] = [];
  let closed = false;

  /** Roots only: children are never counted against the cap. */
  const roots = () => running['standing-lead'] + running.root;
  const reserving = () => reserved > 0 && leadOn();
  /** Slots open to roots that are not a standing lead's. */
  const openSlots = () => cap - (reserving() ? reserved : 0);

  function admissible(c: SessionClass): boolean {
    if (c === 'child') return true;
    if (roots() >= cap) return false;
    return c === 'standing-lead' || running.root < openSlots();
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
   * the rest go in arrival order.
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
          roots: roots(),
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
