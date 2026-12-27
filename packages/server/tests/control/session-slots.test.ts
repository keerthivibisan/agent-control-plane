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

describe('the cap on managed sessions', () => {
  it('a lead and two helpers fill it; the third helper waits, STARTING, until one ends', async () => {
    const s = await setup();
    const runId = (await s.startRun()).id;
    s.fake.lead().started();
    const first = await s.startWorker('One', 'a');
    first.started();
    const second = await s.startWorker('Two', 'b');
    second.started();
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 1, agent: 2 } });

    await askWorker(s, 'Three');
    // Not started: no process, and the engine shows it is still starting.
    expect(s.fake.workers()).toHaveLength(2);
    expect(s.sessions.stats().waiting).toBe(1);
    const [, , third] = await workerIds(s, runId);
    expect(await statusOf(s, runId, third ?? '')).toBe('STARTING');
    expect(s.control.counters().diagnostics['session-slot-wait']).toBe(1);

    first.finish('success');
    await s.control.idle();
    expect(s.fake.workers()).toHaveLength(3);
    expect(s.fake.workers()[2]?.id).toBe(third);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 1, agent: 2 } });
  });

  it('starts waiting helpers in the order they asked', async () => {
    // Two slots: the lead and one helper run; two more helpers queue behind them.
    const sessions = createSessionScheduler({ cap: 2, reserved: 0 });
    const s = await setupControl({ overrides: { sessions } });
    const runId = (await s.startRun()).id;
    s.fake.lead().started();
    const first = await s.startWorker('One', 'a');
    first.started();
    for (const role of ['Two', 'Three']) {
      await s.fake.lead().callLead('start_agent', { role, task: role });
      await s.control.idle();
    }
    const [, second, third] = await workerIds(s, runId);
    expect(sessions.stats().waiting).toBe(2);

    first.finish('success');
    await s.control.idle();
    expect(s.fake.workers().map((w) => w.id)).toEqual([first.id, second]);
    s.fake.workers()[1]?.started();
    s.fake.workers()[1]?.finish('success');
    await s.control.idle();
    expect(s.fake.workers().map((w) => w.id)).toEqual([first.id, second, third]);
  });

  it('stopping a waiting helper ends it without a process and frees nothing it never held', async () => {
    const s = await setup();
    const runId = (await s.startRun()).id;
    s.fake.lead().started();
    const first = await s.startWorker('One', 'a');
    first.started();
    const second = await s.startWorker('Two', 'b');
    second.started();
    await askWorker(s, 'Three');
    const [, , third] = await workerIds(s, runId);
    expect(s.sessions.stats().waiting).toBe(1);

    const stop = await s.post(`/api/runs/${runId}/agents/${third ?? ''}/stop`);
    expect(stop.status).toBe(200);
    await s.control.idle();
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 1, agent: 2 } });
    expect(await statusOf(s, runId, third ?? '')).not.toBe('STARTING');

    // A slot that frees later starts nothing: the stopped helper never launches.
    first.finish('success');
    await s.control.idle();
    expect(s.fake.workers()).toHaveLength(2);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 1, agent: 1 } });
  });

  it('Stop all cancels the waiting helper and the run ends CANCELLED', async () => {
    const s = await setup();
    const runId = (await s.startRun()).id;
    s.fake.lead().started();
    (await s.startWorker('One', 'a')).started();
    (await s.startWorker('Two', 'b')).started();
    await askWorker(s, 'Three');
    expect(s.sessions.stats().waiting).toBe(1);

    expect((await s.post(`/api/runs/${runId}/stop`)).status).toBe(200);
    await s.control.idle();
    const run = RunDetailDtoSchema.parse((await s.get(`/api/runs/${runId}`)).body);
    expect(run.status).toBe('CANCELLED');
    expect(s.fake.workers()).toHaveLength(2);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 0, agent: 0 } });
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
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 0, agent: 0 } });
    expect((await s.post(`/api/runs/${runId}/stop`)).status).toBe(200);
    answer?.();
    await s.control.idle();
    expect(s.fake.agents).toHaveLength(0);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 0, agent: 0 } });
    expect((await s.detail(runId)).status).toBe('CANCELLED');
  });

  it('a launch that fails to start gives its slot back', async () => {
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
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 1, agent: 0 } });
    // The next helper starts at once.
    await s.startWorker('Fine', 'b');
    expect(s.sessions.stats().running.agent).toBe(1);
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
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 1, agent: 0 } });
  });

  it('many launches at once never run more than the cap', async () => {
    const s = await setup();
    await s.startRun();
    s.fake.lead().started();
    await s.control.idle();
    await Promise.all([
      s.fake.lead().callLead('start_agent', { role: 'A', task: 'a' }),
      s.fake.lead().callLead('start_agent', { role: 'B', task: 'b' }),
      s.fake.lead().callLead('start_agent', { role: 'C', task: 'c' }),
    ]);
    await s.control.idle();
    // The lead and two helpers run; the third helper waits.
    expect(s.fake.agents.filter((a) => !a.ended)).toHaveLength(3);
    expect(s.sessions.stats()).toMatchObject({ waiting: 1, running: { control: 1, agent: 2 } });
    // Ending them one at a time starts the waiting one, and never more than three run.
    const live = () => s.fake.agents.filter((a) => !a.ended).length;
    s.fake.workers()[0]?.finish('success');
    await s.control.idle();
    expect(live()).toBe(3);
    expect(s.fake.workers()).toHaveLength(3);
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
    const held = ['a', 'b', 'c'].map((key) => s.sessions.acquire({ class: 'agent', key }).slot);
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
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 1, agent: 2 } });
    // The turn's end gives the slot back.
    followUps()[0]?.finish('success');
    await s.control.idle();
    expect(s.sessions.stats().running.control).toBe(0);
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
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 0, agent: 2 } });
    expect((await s.detail(runId)).followUp).toEqual({ state: 'available', reason: null });
  });
});

describe('the reserved slot', () => {
  it('while a lead is on, a lead and one helper leave the third slot for the standing lead', async () => {
    let on = true;
    const s = await setup({ leadOn: () => on });
    await s.startRun();
    s.fake.lead().started();
    (await s.startWorker('One', 'a')).started();
    await askWorker(s, 'Two');
    expect(s.fake.workers()).toHaveLength(1);
    expect(s.sessions.stats()).toMatchObject({ reserving: true, waiting: 1 });
    // Only a standing lead's turn may take it; it does, at once.
    const turn = s.sessions.acquire({ class: 'standing-lead', key: 'turn-1' }).slot;
    expect(turn).toBeDefined();
    // When it ends the slot stays held back: the waiting helper does not take it.
    turn?.release();
    await s.control.idle();
    expect(s.fake.workers()).toHaveLength(1);
    expect(s.sessions.stats().waiting).toBe(1);
    // Switching the lead off releases the hold for the waiting helper.
    on = false;
    s.sessions.poke();
    await s.control.idle();
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { control: 1, agent: 2 } });
    expect(s.fake.workers()).toHaveLength(2);
  });

  it('with no lead on, a project sees only the cap', async () => {
    const s = await setup({ leadOn: () => false });
    await s.startRun();
    s.fake.lead().started();
    (await s.startWorker('One', 'a')).started();
    (await s.startWorker('Two', 'b')).started();
    expect(s.sessions.stats()).toMatchObject({
      reserving: false,
      running: { control: 1, agent: 2 },
    });
  });
});

describe('a slot is freed only when the stop is confirmed (ADR-0043)', () => {
  it('a VM helper whose stop is not confirmed keeps counting until a sweep confirms it', async () => {
    const vm = fakeVmRuntime();
    const s = await setup({ vm });
    s.enableVm();
    await s.startRun();
    s.fake.lead().started();
    const worker = await s.startWorker('One', 'a');
    worker.started();
    await s.control.idle();
    expect(s.sessions.stats().running.agent).toBe(1);

    vm.stopped = (spec) => !spec.agentRunId.startsWith(`${worker.id}-`);
    worker.finish('success');
    await s.control.idle();
    // The process ended, but nobody confirmed it gone: the slot is still held.
    expect(s.sessions.stats().running.agent).toBe(1);

    vm.stopped = true;
    s.control.sweep();
    await s.control.idle();
    expect(s.sessions.stats().running.agent).toBe(0);
  });
});

describe('restart', () => {
  it('a launch that waited is recovered as a started one is: NEEDS_REVIEW, nothing relaunched', async () => {
    const first = await setup();
    const runId = (await first.startRun()).id;
    first.fake.lead().started();
    (await first.startWorker('One', 'a')).started();
    (await first.startWorker('Two', 'b')).started();
    await askWorker(first, 'Three');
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
    expect(run.agents.map((a) => [a.kind, a.status])).toEqual([
      ['lead', 'NEEDS_REVIEW'],
      ['worker', 'NEEDS_REVIEW'],
      ['worker', 'NEEDS_REVIEW'],
      ['worker', 'NEEDS_REVIEW'],
    ]);
    expect(second.fake.agents).toEqual([]);
    expect(restarted.stats()).toMatchObject({ waiting: 0, running: { control: 0, agent: 0 } });
  });

  it('closing the service ends the waits even when the running agents ignore abort', async () => {
    const sessions = createSessionScheduler();
    const s = await setupControl({ overrides: { sessions, cancelGraceMs: 20 } });
    await s.startRun();
    s.fake.lead().started();
    (await s.startWorker('One', 'a')).started();
    (await s.startWorker('Two', 'b')).started();
    await s.fake.lead().callLead('start_agent', { role: 'Three', task: 'c' });
    await s.control.idle();
    expect(sessions.stats().waiting).toBe(1);
    // Nothing frees a slot: the agents never end, so only `close` can end the wait.
    for (const agent of s.fake.agents) agent.handle.abort = () => {};
    await s.control.close();
    expect(sessions.stats().waiting).toBe(0);
    expect(s.fake.workers()).toHaveLength(2);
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
