import { describe, expect, it } from 'vitest';
import {
  LEAD_RESERVED_SESSIONS,
  MAX_CONFIGURED_SESSIONS,
  MAX_MANAGED_SESSIONS,
  MIN_CONFIGURED_SESSIONS,
  createSessionScheduler,
  type SessionClass,
  type SessionScheduler,
  type SessionSlot,
} from '../../src/control/session-scheduler.js';

/*
 * ADR-0044 §8 step 3 and §9: the scheduler's rules on their own, with no control service. The cap
 * gates roots only, a child is never held back, the reserved slot, arrival order, cancelling a
 * wait and a slot that is freed twice.
 */

let nextKey = 0;
function ask(s: SessionScheduler, c: SessionClass = 'root', group?: string) {
  const key = `k${nextKey++}`;
  const ticket = s.acquire({ class: c, key, ...(group !== undefined && { group }) });
  return { key, ticket };
}
/** The slot, taken at once; fails the test when the request had to wait. */
function now(s: SessionScheduler, c: SessionClass = 'root'): SessionSlot {
  const { ticket } = ask(s, c);
  if (ticket.slot === undefined) throw new Error(`a ${c} session had to wait`);
  return ticket.slot;
}
/** Whether a promise has settled, without waiting for it. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(() => (done = true));
  await Promise.resolve();
  await Promise.resolve();
  return done;
}

describe('the session cap', () => {
  it('the cap, the reserved slot and the configurable range each come from one constant', () => {
    expect(MAX_MANAGED_SESSIONS).toBe(3);
    expect(LEAD_RESERVED_SESSIONS).toBe(1);
    expect([MIN_CONFIGURED_SESSIONS, MAX_CONFIGURED_SESSIONS]).toEqual([2, 16]);
    expect(createSessionScheduler().stats()).toMatchObject({ cap: 3, reserved: 1 });
  });

  it('refuses a cap that leaves no slot that is not reserved', () => {
    expect(() => createSessionScheduler({ cap: 1, reserved: 1 })).toThrow(/not reserved/);
    expect(() => createSessionScheduler({ cap: 3, reserved: 3 })).toThrow(/not reserved/);
    expect(() => createSessionScheduler({ cap: 3, reserved: -1 })).toThrow(/not reserved/);
    expect(createSessionScheduler({ cap: 2, reserved: 1 }).stats().cap).toBe(2);
  });

  it('takes roots up to the cap at once, and the next root waits', async () => {
    const s = createSessionScheduler();
    now(s);
    now(s);
    now(s);
    const waiting = ask(s);
    expect(waiting.ticket.slot).toBeUndefined();
    expect(s.stats()).toMatchObject({ waiting: 1, running: { root: 3 } });
    expect(await settled(waiting.ticket.granted)).toBe(false);
  });

  it('starts a waiting root when a slot frees', async () => {
    const s = createSessionScheduler();
    const first = now(s);
    now(s);
    now(s);
    const waiting = ask(s);
    first.release();
    const slot = await waiting.ticket.granted;
    expect(slot?.key).toBe(waiting.key);
    expect(s.stats()).toMatchObject({ waiting: 0, running: { root: 3 } });
  });

  it('a slot freed twice frees one slot', () => {
    const s = createSessionScheduler();
    const a = now(s);
    now(s);
    now(s);
    ask(s);
    a.release();
    a.release();
    // The first release gave the slot to the waiting root; the second must not make room for a
    // fourth.
    expect(s.stats()).toMatchObject({ running: { root: 3 }, waiting: 0 });
    expect(ask(s).ticket.slot).toBeUndefined();
    expect(s.stats()).toMatchObject({ running: { root: 3 }, waiting: 1 });
  });

  it('serves waiting roots in arrival order', async () => {
    const s = createSessionScheduler();
    const held = [now(s), now(s), now(s)];
    const order: string[] = [];
    for (const name of ['a', 'b', 'c', 'd']) {
      void ask(s).ticket.granted.then((slot) => {
        if (slot !== null) order.push(name);
      });
    }
    held.forEach((h) => h.release());
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['a', 'b', 'c']);
    expect(s.stats()).toMatchObject({ waiting: 1, running: { root: 3 } });
  });

  it('never has more roots than the cap when many requests come at once', async () => {
    const s = createSessionScheduler();
    let running = 0;
    let peak = 0;
    const started: string[] = [];
    const runOne = async (name: string) => {
      const t = ask(s).ticket;
      const slot = t.slot ?? (await t.granted);
      if (slot === null) throw new Error('cancelled');
      started.push(name);
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setImmediate(r));
      running--;
      slot.release();
    };
    const names = Array.from({ length: 12 }, (_, i) => `s${i}`);
    await Promise.all(names.map(runOne));
    expect(peak).toBe(3);
    expect(started).toEqual(names);
    expect(s.stats()).toMatchObject({ waiting: 0, running: { root: 0, child: 0 } });
  });

  it('a configured cap is the cap', () => {
    const s = createSessionScheduler({ cap: 5 });
    for (let i = 0; i < 5; i++) now(s);
    expect(ask(s).ticket.slot).toBeUndefined();
    expect(s.stats().cap).toBe(5);
  });
});

describe('children', () => {
  it('are never held back, whatever the roots hold', async () => {
    const s = createSessionScheduler();
    now(s);
    now(s);
    now(s);
    const waitingRoot = ask(s);
    // The cap is full of roots and one more waits; a run's helpers still start at once.
    for (let i = 0; i < 6; i++) expect(now(s, 'child').class).toBe('child');
    expect(s.stats().running).toEqual({ 'standing-lead': 0, root: 3, child: 6 });
    expect(await settled(waitingRoot.ticket.granted)).toBe(false);
  });

  it('do not count against the roots: freeing every child frees no root slot', () => {
    const s = createSessionScheduler();
    const kids = [now(s, 'child'), now(s, 'child'), now(s, 'child'), now(s, 'child')];
    now(s);
    now(s);
    now(s);
    expect(ask(s).ticket.slot).toBeUndefined();
    kids.forEach((k) => k.release());
    expect(s.stats()).toMatchObject({ waiting: 1, running: { root: 3, child: 0 } });
  });

  it('a root that waits is not made to wait longer by children', () => {
    const s = createSessionScheduler();
    for (let i = 0; i < 4; i++) now(s, 'child');
    expect(now(s).class).toBe('root');
    expect(now(s).class).toBe('root');
    expect(now(s).class).toBe('root');
  });

  it('with the reserve switched on while two leads run, their helpers still start', () => {
    let on = false;
    const s = createSessionScheduler({ leadOn: () => on });
    now(s);
    now(s);
    on = true;
    // Codex's reproduction: the reserve came on with two roots running, and every helper of
    // theirs used to wait for a slot that no root would free.
    for (let i = 0; i < 4; i++) expect(now(s, 'child').class).toBe('child');
    s.poke();
    expect(s.stats()).toMatchObject({ waiting: 0, running: { root: 2, child: 4 } });
  });

  it('a parent helper with children is never stranded by a full cap', () => {
    const s = createSessionScheduler();
    now(s); // a lead
    // Two helpers that wait for their own children, then the children: all start.
    const parents = [now(s, 'child'), now(s, 'child')];
    const children = [now(s, 'child'), now(s, 'child'), now(s, 'child')];
    expect(parents.concat(children)).toHaveLength(5);
    expect(s.stats().waiting).toBe(0);
  });
});

describe('the reserved slot', () => {
  it('is held back from roots for a standing lead while some project has its lead on', () => {
    const s = createSessionScheduler({ leadOn: () => true });
    now(s);
    now(s);
    const third = ask(s);
    expect(third.ticket.slot).toBeUndefined();
    expect(s.stats()).toMatchObject({ reserving: true, running: { root: 2 }, waiting: 1 });
    // The slot is free, and only a standing lead's turn takes it.
    const lead = now(s, 'standing-lead');
    expect(lead.class).toBe('standing-lead');
    expect(s.stats().running).toEqual({ 'standing-lead': 1, root: 2, child: 0 });
  });

  it('is free for every root while no project has its lead on', () => {
    const s = createSessionScheduler({ leadOn: () => false });
    now(s);
    now(s);
    now(s);
    expect(s.stats()).toMatchObject({ reserving: false, running: { root: 3 } });
  });

  it('a standing lead waits when every slot is in use, and goes before older roots', async () => {
    let on = false;
    const s = createSessionScheduler({ leadOn: () => on });
    const held = [now(s), now(s), now(s)];
    on = true;
    const other = ask(s);
    const lead = ask(s, 'standing-lead');
    expect(lead.ticket.slot).toBeUndefined();
    held[0]?.release();
    // The other root is older, but the reserved slot is the lead's: it goes first, and the other
    // root still waits (two roots run, the open slots are full).
    expect((await lead.ticket.granted)?.class).toBe('standing-lead');
    expect(await settled(other.ticket.granted)).toBe(false);
    held[1]?.release();
    expect((await other.ticket.granted)?.class).toBe('root');
  });

  it('a standing lead goes before an older root when both could take the freed slot', async () => {
    const s = createSessionScheduler({ leadOn: () => true });
    const first = now(s);
    now(s);
    now(s, 'standing-lead');
    const older = ask(s);
    const lead = ask(s, 'standing-lead');
    first.release();
    expect((await lead.ticket.granted)?.class).toBe('standing-lead');
    expect(await settled(older.ticket.granted)).toBe(false);
  });

  it('a root waiting for the open slots goes on when the lead is switched off', async () => {
    let on = true;
    const s = createSessionScheduler({ leadOn: () => on });
    now(s);
    now(s);
    const waiting = ask(s);
    expect(waiting.ticket.slot).toBeUndefined();
    on = false;
    s.poke();
    expect((await waiting.ticket.granted)?.class).toBe('root');
  });

  it('a lead turn and two roots fill the cap', () => {
    const s = createSessionScheduler({ leadOn: () => true });
    now(s, 'standing-lead');
    now(s);
    now(s);
    expect(ask(s).ticket.slot).toBeUndefined();
    expect(s.stats().running).toEqual({ 'standing-lead': 1, root: 2, child: 0 });
  });

  it('the cap still holds when the reserve comes on while the cap is already full of roots', () => {
    let on = false;
    const s = createSessionScheduler({ leadOn: () => on });
    now(s);
    now(s);
    now(s);
    on = true;
    // Three roots run: the lead waits for one to end; nothing gives it a fourth.
    expect(ask(s, 'standing-lead').ticket.slot).toBeUndefined();
    expect(ask(s).ticket.slot).toBeUndefined();
  });
});

describe('cancelling a wait', () => {
  it('a cancelled request is never granted, and its place goes to the next', async () => {
    const s = createSessionScheduler();
    const held = [now(s), now(s), now(s)];
    const first = ask(s);
    const second = ask(s);
    expect(s.cancel(first.key)).toBe(true);
    expect(await first.ticket.granted).toBeNull();
    held[0]?.release();
    expect((await second.ticket.granted)?.key).toBe(second.key);
    // Nothing leaked: the cancelled request holds no slot.
    expect(s.stats()).toMatchObject({ waiting: 0, running: { root: 3 } });
  });

  it('cancel says whether anything waited under the key', () => {
    const s = createSessionScheduler();
    const slot = now(s);
    expect(s.cancel('nobody')).toBe(false);
    // A slot already granted is not a wait.
    expect(s.cancel(slot.key)).toBe(false);
    expect(s.stats().running.root).toBe(1);
  });

  it('cancelGroup cancels one run’s waits and no others', async () => {
    const s = createSessionScheduler();
    for (let i = 0; i < 3; i++) now(s);
    const a1 = ask(s, 'root', 'run-a');
    const b1 = ask(s, 'root', 'run-b');
    const a2 = ask(s, 'root', 'run-a');
    expect(s.cancelGroup('run-a')).toBe(2);
    expect(await a1.ticket.granted).toBeNull();
    expect(await a2.ticket.granted).toBeNull();
    expect(await settled(b1.ticket.granted)).toBe(false);
    expect(s.stats().waiting).toBe(1);
  });

  it('close cancels every wait and refuses new ones, and slots in use stay', async () => {
    const s = createSessionScheduler();
    for (let i = 0; i < 3; i++) now(s);
    const waiting = ask(s);
    s.close();
    expect(await waiting.ticket.granted).toBeNull();
    const late = ask(s);
    expect(late.ticket.slot).toBeUndefined();
    expect(await late.ticket.granted).toBeNull();
    expect(s.stats().running.root).toBe(3);
  });
});
