import { describe, expect, it, vi } from 'vitest';
import { RunDetailDtoSchema } from '@acp/core/api';
import { createSessionScheduler } from '../../src/control/session-scheduler.js';
import { setupControl } from './helpers.js';
import { fakeVmRuntime } from './vm-helpers.js';

/*
 * ADR-0044 §8 step 3 through the control service: every managed launch takes a slot from one
 * scheduler. Fake adapter and fake VM runtime only; the real cap is 3.
 */

async function setup(
  options: { leadOn?: () => boolean; vm?: ReturnType<typeof fakeVmRuntime> } = {},
) {
  const sessions = createSessionScheduler({
    ...(options.leadOn !== undefined && { leadOn: options.leadOn }),
  });
  const s = await setupControl({
    ...(options.vm !== undefined && { vm: options.vm }),
    overrides: { sessions },
  });
  return { ...s, sessions };
}
type Setup = Awaited<ReturnType<typeof setup>>;
/** What the helpers below need, so a test with its own scheduler can use them. */
type Control = Pick<Setup, 'detail' | 'fake' | 'control'>;

/** The lead tool `start_agent`; the worker waits for a slot when none is free. */
async function askWorker(s: Setup, role: string): Promise<string> {
  await s.control.idle();
  const reply = await s.fake.lead().callLead('start_agent', { role, task: `Do ${role}` });
  await s.control.idle();
  return reply;
}

async function statusOf(s: Control, runId: string, agentId: string): Promise<string | undefined> {
  return (await s.detail(runId)).agents.find((a) => a.id === agentId)?.status;
}

/** The agent run id of the `n`th worker the engine made, started or not. */
async function workerIds(s: Control, runId: string): Promise<string[]> {
  return (await s.detail(runId)).agents.filter((a) => a.kind === 'worker').map((a) => a.id);
}

/** Takes `n` root slots the way a run, a chat or a lead turn of another project would. */
function fillRoots(s: Pick<Setup, 'sessions'>, n: number) {
  return Array.from({ length: n }, (_, i) => {
    const slot = s.sessions.acquire({ class: 'root', key: `other-${i}` }).slot;
    if (slot === undefined) throw new Error('the machine was full already');
    return slot;
  });
}

describe('the cap on managed sessions: roots only (ADR-0044 §9)', () => {
  it('a run’s lead waits, STARTING, while three other roots use the machine, and starts when one ends', async () => {
    const s = await setup();
    const held = fillRoots(s, 3);
    const runId = (await s.startRun()).id;
    // No process: the engine shows the lead is still starting.
    expect(s.fake.agents).toHaveLength(0);
    expect(s.sessions.stats()).toMatchObject({ waiting: 1, running: { root: 3 } });
    const [lead] = (await s.detail(runId)).agents;
    expect(lead?.kind).toBe('lead');
    expect(lead?.status).toBe('STARTING');
    expect(s.control.counters().diagnostics['session-slot-wait']).toBe(1);

    held[0]?.release();
    await s.control.idle();
    expect(s.fake.agents.map((a) => a.spec.kind)).toEqual(['lead']);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 3 } });
  });

  it('starts waiting leads in the order they asked', async () => {
    const sessions = createSessionScheduler({ cap: 2, reserved: 0 });
    const s = await setupControl({ overrides: { sessions } });
    const held = [
      sessions.acquire({ class: 'root', key: 'x' }).slot,
      sessions.acquire({ class: 'root', key: 'y' }).slot,
    ];
    const first = (await s.startRun()).id;
    const second = (await s.startRun()).id;
    expect(sessions.stats().waiting).toBe(2);
    held[0]?.release();
    await s.control.idle();
    const leadOf = async (runId: string) => (await s.detail(runId)).agents[0]?.id;
    expect(s.fake.agents.map((a) => a.id)).toEqual([await leadOf(first)]);
    held[1]?.release();
    await s.control.idle();
    expect(s.fake.agents.map((a) => a.id)).toEqual([await leadOf(first), await leadOf(second)]);
  });

  it('a run’s helpers are never held back: a lead with the machine full of other roots starts them all', async () => {
    const s = await setup();
    await s.startRun();
    s.fake.lead().started();
    fillRoots(s, 2);
    await s.control.idle();
    // Three roots run, the cap is full, and the lead's helpers still start at once.
    await Promise.all([
      s.fake.lead().callLead('start_agent', { role: 'A', task: 'a' }),
      s.fake.lead().callLead('start_agent', { role: 'B', task: 'b' }),
      s.fake.lead().callLead('start_agent', { role: 'C', task: 'c' }),
    ]);
    await s.control.idle();
    expect(s.fake.workers()).toHaveLength(3);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 3, child: 3 } });
    expect(s.control.counters().diagnostics['session-slot-wait']).toBeUndefined();
    // They do not use a root's slot: ending them frees none, and a fourth root still waits.
    for (const w of s.fake.workers()) w.finish('success');
    await s.control.idle();
    expect(s.sessions.stats()).toMatchObject({ running: { root: 3, child: 0 } });
    expect(s.sessions.acquire({ class: 'root', key: 'fourth' }).slot).toBeUndefined();
  });

  it('a helper that has ended gives nothing a waiting root could take', async () => {
    const s = await setup();
    await s.startRun();
    s.fake.lead().started();
    const worker = await s.startWorker('One', 'a');
    worker.started();
    fillRoots(s, 2);
    const waiting = s.sessions.acquire({ class: 'root', key: 'fourth' });
    worker.finish('success');
    await s.control.idle();
    expect(waiting.slot).toBeUndefined();
    expect(s.sessions.stats()).toMatchObject({ waiting: 1, running: { root: 3, child: 0 } });
  });

  it('stopping a waiting lead ends the run without a process, and a slot that frees later starts nothing', async () => {
    const s = await setup();
    const held = fillRoots(s, 3);
    const runId = (await s.startRun()).id;
    expect(s.sessions.stats().waiting).toBe(1);

    expect((await s.post(`/api/runs/${runId}/stop`)).status).toBe(200);
    await s.control.idle();
    const run = RunDetailDtoSchema.parse((await s.get(`/api/runs/${runId}`)).body);
    expect(run.status).toBe('CANCELLED');
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 3 } });

    held[0]?.release();
    await s.control.idle();
    expect(s.fake.agents).toHaveLength(0);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 2 } });
  });

  it('a stop while the launch is still getting ready takes no slot', async () => {
    let answer: (() => void) | undefined;
    const s = await setupWith({
      checkAvailable: () => new Promise((resolve) => (answer = () => resolve({ ok: true }))),
    });
    const created = await s.post('/api/runs', { projectId: s.project.id });
    const runId = RunDetailDtoSchema.parse(created.body).id;
    expect((await s.post(`/api/runs/${runId}/chat`, { text: 'go' })).status).toBe(200);
    // The lead is `starting`: the provider check has not answered, so no slot is held yet.
    await vi.waitFor(() => expect(answer).toBeDefined());
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 0, child: 0 } });
    expect((await s.post(`/api/runs/${runId}/stop`)).status).toBe(200);
    answer?.();
    await s.control.idle();
    expect(s.fake.agents).toHaveLength(0);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 0, child: 0 } });
    expect((await s.detail(runId)).status).toBe('CANCELLED');
  });

  it('a lead that fails to start gives its slot back', async () => {
    const s = await setup();
    s.fake.adapter.start = () => {
      throw new Error('spawn failed');
    };
    const runId = (await s.startRun()).id;
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 0, child: 0 } });
    expect((await s.detail(runId)).agents[0]?.status).toBe('FAILED');
  });

  it('a helper that fails to start gives its slot back', async () => {
    const s = await setup();
    const runId = (await s.startRun()).id;
    s.fake.lead().started();
    const start = s.fake.adapter.start.bind(s.fake.adapter);
    let failNext = true;
    s.fake.adapter.start = (spec, callbacks) => {
      if (failNext && spec.kind === 'worker') {
        failNext = false;
        throw new Error('spawn failed');
      }
      return start(spec, callbacks);
    };
    await askWorker(s, 'Broken');
    const [broken] = await workerIds(s, runId);
    expect(await statusOf(s, runId, broken ?? '')).toBe('FAILED');
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 1, child: 0 } });
    // The next helper starts at once.
    await s.startWorker('Fine', 'b');
    expect(s.sessions.stats().running.child).toBe(1);
  });

  it('a launch refused after it took its slot gives the slot back', async () => {
    const vm = fakeVmRuntime();
    const s = await setup({ vm });
    s.enableVm();
    const runId = (await s.startRun()).id;
    s.fake.lead().started();
    // The VM goes while the helper is being prepared: `launchOn` refuses it (ADR-0043), after the
    // slot was taken.
    const prepare = vm.prepare.bind(vm);
    vm.prepare = async (input) => {
      const prepared = await prepare(input);
      vm.usesVmOverride.set(s.project.id, false);
      return prepared;
    };
    await askWorker(s, 'Doomed');
    const [doomed] = await workerIds(s, runId);
    expect(await statusOf(s, runId, doomed ?? '')).toBe('FAILED');
    expect(s.fake.workers()).toHaveLength(0);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 1, child: 0 } });
  });

  it('many runs at once never run more than the cap of leads', async () => {
    const s = await setup();
    const runs = await Promise.all([s.startRun(), s.startRun(), s.startRun(), s.startRun()]);
    await s.control.idle();
    expect(runs).toHaveLength(4);
    const live = () => s.fake.agents.filter((a) => !a.ended).length;
    expect(live()).toBe(3);
    expect(s.sessions.stats()).toMatchObject({ waiting: 1, running: { root: 3 } });
    s.fake.agents[0]?.finish('success');
    await s.control.idle();
    expect(s.fake.agents).toHaveLength(4);
    expect(live()).toBe(3);
    expect(s.sessions.stats().waiting).toBe(0);
  });
});

describe('the lead’s follow-up turn (ADR-0020)', () => {
  /** A run whose lead finished, and the three slots of the machine taken by other sessions. */
  async function endedRunOnAFullMachine() {
    const s = await setup();
    const runId = (await s.startRun()).id;
    const lead = s.fake.lead();
    lead.started();
    lead.finish('success');
    await s.control.idle();
    expect((await s.detail(runId)).status).toBe('COMPLETED');
    const held = ['a', 'b', 'c'].map((key) => s.sessions.acquire({ class: 'root', key }).slot);
    const followUps = () => s.fake.agents.filter((a) => a.spec.followUp !== undefined);
    return { s, runId, lead, held, followUps };
  }

  it('waits for a slot and starts when one frees', async () => {
    const { s, runId, held, followUps } = await endedRunOnAFullMachine();
    expect((await s.post(`/api/runs/${runId}/chat`, { text: 'Why?' })).status).toBe(200);
    await s.control.idle();
    expect(followUps()).toHaveLength(0);
    expect(s.sessions.stats().waiting).toBe(1);
    held[0]?.release();
    await s.control.idle();
    expect(followUps()).toHaveLength(1);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 3 } });
    // The turn's end gives the slot back.
    followUps()[0]?.finish('success');
    await s.control.idle();
    expect(s.sessions.stats().running.root).toBe(2);
  });

  it('a Stop while it waits ends the turn, and a slot that frees later starts nothing', async () => {
    const { s, runId, lead, held, followUps } = await endedRunOnAFullMachine();
    await s.post(`/api/runs/${runId}/chat`, { text: 'Why?' });
    await s.control.idle();
    expect(s.sessions.stats().waiting).toBe(1);
    expect((await s.post(`/api/runs/${runId}/agents/${lead.id}/stop`)).status).toBe(200);
    await s.control.idle();
    expect(s.sessions.stats().waiting).toBe(0);
    held[0]?.release();
    await s.control.idle();
    expect(followUps()).toHaveLength(0);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 2 } });
    expect((await s.detail(runId)).followUp).toEqual({ state: 'available', reason: null });
  });
});

describe('the reserved slot', () => {
  it('while a lead is on, two roots leave the third slot for the standing lead', async () => {
    let on = true;
    const s = await setup({ leadOn: () => on });
    await s.startRun();
    s.fake.lead().started();
    fillRoots(s, 1);
    // Two roots run. A second run's lead is a root too and waits for the open slots.
    const second = (await s.startRun()).id;
    expect(s.fake.agents.filter((a) => a.spec.kind === 'lead')).toHaveLength(1);
    expect(s.sessions.stats()).toMatchObject({ reserving: true, waiting: 1 });
    // The run's helpers are not roots: they start although a root waits.
    await s.startWorker('One', 'a');
    // Only a standing lead's turn may take the reserved slot; it does, at once.
    const turn = s.sessions.acquire({ class: 'standing-lead', key: 'turn-1' }).slot;
    expect(turn).toBeDefined();
    // When it ends the slot stays held back: the waiting lead does not take it.
    turn?.release();
    await s.control.idle();
    expect(s.sessions.stats().waiting).toBe(1);
    // Switching the lead off releases the hold for the waiting lead.
    on = false;
    s.sessions.poke();
    await s.control.idle();
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 3, child: 1 } });
    expect(s.fake.agents.filter((a) => a.spec.kind === 'lead')).toHaveLength(2);
    expect(second).toBeTruthy();
  });

  it('switching the lead on while two runs are going strands none of their helpers', async () => {
    // Codex's reproduction: the reserve came on after two leads had started, and their queued
    // helpers waited for a slot nobody could free.
    let on = false;
    const s = await setup({ leadOn: () => on });
    await s.startRun();
    s.fake.lead().started();
    fillRoots(s, 1);
    on = true;
    s.sessions.poke();
    for (const role of ['One', 'Two', 'Three']) await askWorker(s, role);
    expect(s.fake.workers()).toHaveLength(3);
    expect(s.sessions.stats()).toMatchObject({
      reserving: true,
      waiting: 0,
      running: { root: 2, child: 3 },
    });
  });

  it('with no lead on, a project sees only the cap', async () => {
    const s = await setup({ leadOn: () => false });
    await s.startRun();
    s.fake.lead().started();
    fillRoots(s, 2);
    (await s.startWorker('One', 'a')).started();
    expect(s.sessions.stats()).toMatchObject({
      reserving: false,
      waiting: 0,
      running: { root: 3, child: 1 },
    });
  });
});

describe('a slot is freed only when the stop is confirmed (ADR-0043)', () => {
  it('a VM lead whose stop is not confirmed keeps its slot until a sweep confirms it', async () => {
    const vm = fakeVmRuntime();
    const s = await setup({ vm });
    s.enableVm();
    await s.startRun();
    const lead = s.fake.lead();
    lead.started();
    await s.control.idle();
    expect(s.sessions.stats().running.root).toBe(1);

    vm.stopped = (spec) => !spec.agentRunId.startsWith(`${lead.id}-`);
    lead.finish('success');
    await s.control.idle();
    // The process ended, but nobody confirmed it gone: the slot is still held.
    expect(s.sessions.stats().running.root).toBe(1);

    vm.stopped = true;
    s.control.sweep();
    await s.control.idle();
    expect(s.sessions.stats().running.root).toBe(0);
  });

  it('a VM helper whose stop is not confirmed keeps counting until a sweep confirms it', async () => {
    const vm = fakeVmRuntime();
    const s = await setup({ vm });
    s.enableVm();
    await s.startRun();
    s.fake.lead().started();
    const worker = await s.startWorker('One', 'a');
    worker.started();
    await s.control.idle();
    expect(s.sessions.stats().running.child).toBe(1);

    vm.stopped = (spec) => !spec.agentRunId.startsWith(`${worker.id}-`);
    worker.finish('success');
    await s.control.idle();
    expect(s.sessions.stats().running.child).toBe(1);

    vm.stopped = true;
    s.control.sweep();
    await s.control.idle();
    expect(s.sessions.stats().running.child).toBe(0);
  });
});

describe('restart', () => {
  it('a lead that waited is recovered as a started one is: NEEDS_REVIEW, nothing relaunched', async () => {
    const first = await setup();
    fillRoots(first, 3);
    const runId = (await first.startRun()).id;
    expect(first.sessions.stats().waiting).toBe(1);

    const restarted = createSessionScheduler();
    const second = await setupControl({
      dbPath: first.dbPath,
      dataDir: first.dataDir,
      repo: first.repo,
      overrides: { sessions: restarted },
    });
    const run = await second.detail(runId);
    expect(run.status).toBe('NEEDS_REVIEW');
    expect(run.agents.map((a) => [a.kind, a.status])).toEqual([['lead', 'NEEDS_REVIEW']]);
    expect(second.fake.agents).toEqual([]);
    expect(restarted.stats()).toMatchObject({ waiting: 0, running: { root: 0, child: 0 } });
  });

  it('closing the service ends the waits even when nothing frees a slot', async () => {
    const sessions = createSessionScheduler();
    const s = await setupControl({ overrides: { sessions, cancelGraceMs: 20 } });
    for (let i = 0; i < 3; i++) sessions.acquire({ class: 'root', key: `other-${i}` });
    await s.startRun();
    expect(sessions.stats().waiting).toBe(1);
    // The three roots never end, so only `close` can end the wait.
    await s.control.close();
    expect(sessions.stats().waiting).toBe(0);
    expect(s.fake.agents).toHaveLength(0);
  });
});

async function setupWith(adapter: NonNullable<Parameters<typeof setupControl>[0]>['adapter']) {
  const sessions = createSessionScheduler();
  const s = await setupControl({
    ...(adapter !== undefined && { adapter }),
    overrides: { sessions },
  });
  return { ...s, sessions };
}
