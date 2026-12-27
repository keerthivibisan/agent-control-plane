import { describe, expect, it } from 'vitest';
import {
  LEAD_RESERVED_SESSIONS,
  MAX_MANAGED_SESSIONS,
  createSessionScheduler,
  type SessionClass,
  type SessionScheduler,
  type SessionSlot,
} from '../../src/control/session-scheduler.js';

/*
 * ADR-0044 §8 step 3: the scheduler's rules on their own, with no control service. The cap, the
 * reserved slot, arrival order, cancelling a wait and a slot that is freed twice.
 */

let nextKey = 0;
function ask(s: SessionScheduler, c: SessionClass = 'agent', group?: string) {
  const key = `k${nextKey++}`;
  const ticket = s.acquire({ class: c, key, ...(group !== undefined && { group }) });
  return { key, ticket };
}
/** The slot, taken at once; fails the test when the request had to wait. */
function now(s: SessionScheduler, c: SessionClass = 'agent'): SessionSlot {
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
  it('the cap and the reserved slot each come from one constant', () => {
    expect(MAX_MANAGED_SESSIONS).toBe(3);
    expect(LEAD_RESERVED_SESSIONS).toBe(1);
    expect(createSessionScheduler().stats()).toMatchObject({ cap: 3, reserved: 1 });
  });

  it('refuses a cap that leaves fewer than two slots to ordinary sessions', () => {
    expect(() => createSessionScheduler({ cap: 2, reserved: 1 })).toThrow(/two slots/);
    expect(() => createSessionScheduler({ cap: 3, reserved: 2 })).toThrow(/two slots/);
    expect(() => createSessionScheduler({ cap: 3, reserved: -1 })).toThrow(/two slots/);
  });

  it('takes slots up to the cap at once, and the next request waits', async () => {
    const s = createSessionScheduler();
    now(s);
    now(s);
    now(s);
    const waiting = ask(s);
    expect(waiting.ticket.slot).toBeUndefined();
    expect(s.stats()).toMatchObject({ waiting: 1, running: { agent: 3 } });
    expect(await settled(waiting.ticket.granted)).toBe(false);
  });

  it('starts a waiting request when a slot frees', async () => {
    const s = createSessionScheduler();
    const first = now(s);
    now(s);
    now(s);
    const waiting = ask(s);
    first.release();
    const slot = await waiting.ticket.granted;
    expect(slot?.key).toBe(waiting.key);
    expect(s.stats()).toMatchObject({ waiting: 0, running: { agent: 3 } });
  });

  it('a slot freed twice frees one slot', () => {
    const s = createSessionScheduler();
    const a = now(s);
    now(s);
    now(s);
    const waiting = ask(s);
    a.release();
    a.release();
    // The first release gave the slot to the waiting request; the second must not make room for
    // a fourth session.
    expect(s.stats()).toMatchObject({ running: { agent: 3 }, waiting: 0 });
    expect(ask(s).ticket.slot).toBeUndefined();
    expect(s.stats()).toMatchObject({ running: { agent: 3 }, waiting: 1 });
    expect(waiting.key).toBeTruthy();
  });

  it('serves waiting requests in arrival order', async () => {
    const s = createSessionScheduler();
    const held = [now(s), now(s), now(s)];
    const order: string[] = [];
    const waits = ['a', 'b', 'c', 'd'].map((name) => {
      const w = ask(s);
      void w.ticket.granted.then((slot) => {
        if (slot !== null) order.push(name);
      });
      return w;
    });
    expect(waits).toHaveLength(4);
    held.forEach((h) => h.release());
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(['a', 'b', 'c']);
    expect(s.stats()).toMatchObject({ waiting: 1, running: { agent: 3 } });
  });

  it('never exceeds the cap when many requests come at once', async () => {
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
    expect(s.stats()).toMatchObject({ waiting: 0, running: { agent: 0, control: 0 } });
  });
});

describe('the reserved slot', () => {
  it('is held back for a standing lead while some project has its lead on', () => {
    const s = createSessionScheduler({ leadOn: () => true });
    now(s);
    now(s);
    const third = ask(s);
    expect(third.ticket.slot).toBeUndefined();
    expect(s.stats()).toMatchObject({ reserving: true, running: { agent: 2 }, waiting: 1 });
    // The slot is free, and only a standing lead's turn takes it.
    const lead = now(s, 'standing-lead');
    expect(lead.class).toBe('standing-lead');
    expect(s.stats().running).toEqual({ 'standing-lead': 1, control: 0, agent: 2 });
  });

  it('is free for everyone while no project has its lead on', () => {
    const s = createSessionScheduler({ leadOn: () => false });
    now(s);
    now(s);
    now(s);
    expect(s.stats()).toMatchObject({ reserving: false, running: { agent: 3 } });
  });

  it('a standing lead waits when all three slots are in use, and goes before others', async () => {
    let on = false;
    const s = createSessionScheduler({ leadOn: () => on });
    const held = [now(s), now(s), now(s)];
    on = true;
    const other = ask(s);
    const lead = ask(s, 'standing-lead');
    expect(lead.ticket.slot).toBeUndefined();
    held[0]?.release();
    // The other request is older, but the reserved slot is the lead's: it goes first, and the
    // other one still waits (two ordinary sessions run, the open slots are full).
    expect((await lead.ticket.granted)?.class).toBe('standing-lead');
    expect(await settled(other.ticket.granted)).toBe(false);
    held[1]?.release();
    expect((await other.ticket.granted)?.class).toBe('agent');
  });

  it('a standing lead goes before an older ordinary request when both could take the freed slot', async () => {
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

  it('a request waiting for the open slots goes on when the lead is switched off', async () => {
    let on = true;
    const s = createSessionScheduler({ leadOn: () => on });
    now(s);
    now(s);
    const waiting = ask(s);
    expect(waiting.ticket.slot).toBeUndefined();
    on = false;
    s.poke();
    expect((await waiting.ticket.granted)?.class).toBe('agent');
  });

  it('a lead turn and two ordinary sessions fill the cap', () => {
    const s = createSessionScheduler({ leadOn: () => true });
    now(s, 'standing-lead');
    now(s);
    now(s);
    expect(ask(s).ticket.slot).toBeUndefined();
    expect(s.stats().running).toEqual({ 'standing-lead': 1, control: 0, agent: 2 });
  });
});

describe('control sessions', () => {
  it('never take every open slot, so the sessions they wait for can start', async () => {
    const s = createSessionScheduler();
    now(s, 'control');
    now(s, 'control');
    const third = ask(s, 'control');
    // Two controls hold two of three slots: a third would leave nothing for their helpers.
    expect(third.ticket.slot).toBeUndefined();
    expect(now(s, 'agent').class).toBe('agent');
    expect(await settled(third.ticket.granted)).toBe(false);
  });

  it('with the lead on, one control session leaves the other open slot to its helpers', () => {
    const s = createSessionScheduler({ leadOn: () => true });
    now(s, 'control');
    expect(ask(s, 'control').ticket.slot).toBeUndefined();
    expect(now(s, 'agent').class).toBe('agent');
  });

  it('a control session that cannot run yet does not hold back an agent behind it', () => {
    const s = createSessionScheduler();
    now(s, 'control');
    now(s, 'control');
    // A slot is free, but a third control session would leave none for the others.
    expect(ask(s, 'control').ticket.slot).toBeUndefined();
    expect(ask(s, 'agent').ticket.slot?.class).toBe('agent');
    expect(s.stats()).toMatchObject({ waiting: 1, running: { control: 2, agent: 1 } });
  });

  it('arrival order decides between a control session and an agent that can both run', async () => {
    const s = createSessionScheduler();
    const lead = now(s, 'control');
    now(s, 'agent');
    now(s, 'agent');
    const first = ask(s, 'control');
    const second = ask(s, 'agent');
    lead.release();
    // One slot freed: the older request takes it.
    expect((await first.ticket.granted)?.class).toBe('control');
    expect(await settled(second.ticket.granted)).toBe(false);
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
    expect(s.stats()).toMatchObject({ waiting: 0, running: { agent: 3 } });
  });

  it('cancel says whether anything waited under the key', () => {
    const s = createSessionScheduler();
    const slot = now(s);
    expect(s.cancel('nobody')).toBe(false);
    // A slot already granted is not a wait.
    expect(s.cancel(slot.key)).toBe(false);
    expect(s.stats().running.agent).toBe(1);
  });

  it('cancelGroup cancels one run’s waits and no others', async () => {
    const s = createSessionScheduler();
    for (let i = 0; i < 3; i++) now(s);
    const a1 = ask(s, 'agent', 'run-a');
    const b1 = ask(s, 'agent', 'run-b');
    const a2 = ask(s, 'agent', 'run-a');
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
    expect(s.stats().running.agent).toBe(3);
  });
});
