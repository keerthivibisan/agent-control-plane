// Fake VM runtime, fake managed adapter, temp git repository: never sbx, claude or the Agent SDK.
import { describe, expect, it } from 'vitest';
import { AgentRunDtoSchema, RunDetailDtoSchema } from '@acp/core/api';
import { setupControl } from './helpers.js';
import { fakeVmRuntime } from './vm-helpers.js';

/*
 * ADR-0043: `AgentRunDto.runsIn` says where each agent started: 'vm' when its launch had a VM
 * spec, 'host' when it started without one, absent when it never started. The owner's page shows
 * the VM badge from it.
 */

describe('AgentRunDto.runsIn (ADR-0043)', () => {
  it('says vm for the lead and a helper of a VM project, in the run and in an agent answer', async () => {
    const vm = fakeVmRuntime();
    const s = await setupControl({ vm });
    s.enableVm();
    const run = await s.startRun();
    s.fake.lead().started();
    const worker = await s.startWorker();
    worker.started();
    const detail = RunDetailDtoSchema.parse(await s.detail(run.id));
    expect(detail.agents.map((a) => [a.kind, a.runsIn])).toEqual([
      ['lead', 'vm'],
      ['worker', 'vm'],
    ]);
    // The single-agent answers (stop, message) carry it too.
    const stopped = await s.post(`/api/runs/${run.id}/agents/${worker.id}/message`, { text: 'hi' });
    expect(stopped.status).toBe(200);
    expect(AgentRunDtoSchema.parse(stopped.body).runsIn).toBe('vm');
  });

  it('says host for agents of a project without a VM', async () => {
    const s = await setupControl({ vm: fakeVmRuntime() });
    const run = await s.startRun();
    s.fake.lead().started();
    (await s.startWorker()).started();
    await s.control.idle();
    const detail = RunDetailDtoSchema.parse(await s.detail(run.id));
    expect(detail.agents.map((a) => [a.kind, a.runsIn])).toEqual([
      ['lead', 'host'],
      ['worker', 'host'],
    ]);
  });

  it('says host when the app has no VM runtime at all', async () => {
    const s = await setupControl();
    const run = await s.startRun();
    s.fake.lead().started();
    await s.control.idle();
    expect((await s.detail(run.id)).agents.map((a) => a.runsIn)).toEqual(['host']);
  });

  it('leaves it out for an agent that never started, instead of guessing host', async () => {
    const vm = fakeVmRuntime();
    const s = await setupControl({ vm });
    s.enableVm();
    const run = await s.startRun();
    s.fake.lead().started();
    await s.control.idle();
    vm.failWith = 'The VM could not be started.';
    await s.fake.lead().callLead('start_agent', { role: 'Builder', task: 'Build' });
    await s.control.idle();
    const agents = (await s.detail(run.id)).agents;
    const helper = agents.find((a) => a.kind === 'worker');
    expect(helper?.status).toBe('FAILED');
    expect(helper).toBeDefined();
    expect('runsIn' in (helper ?? {})).toBe(false);
    expect(agents.find((a) => a.kind === 'lead')?.runsIn).toBe('vm');
  });

  it('leaves it out when the adapter fails to start the agent', async () => {
    const s = await setupControl({ vm: fakeVmRuntime() });
    s.enableVm();
    const realStart = s.fake.adapter.start.bind(s.fake.adapter);
    Object.defineProperty(s.fake.adapter, 'start', {
      value: () => {
        throw new Error('spawn failed');
      },
    });
    const run = await s.startRun();
    Object.defineProperty(s.fake.adapter, 'start', { value: realStart });
    const lead = (await s.detail(run.id)).agents.find((a) => a.kind === 'lead');
    expect(lead?.status).toBe('FAILED');
    expect('runsIn' in (lead ?? {})).toBe(false);
  });

  it('leaves it out while the agent has not started, and for a handle whose stream fails first', async () => {
    const s = await setupControl({ vm: fakeVmRuntime() });
    s.enableVm();
    const run = await s.startRun();
    // `adapter.start` returned a handle, but no `started` event has come: not recorded yet.
    expect('runsIn' in ((await s.detail(run.id)).agents[0] ?? {})).toBe(false);
    // The launch then fails before the agent starts (the gateway, the spawn): still not recorded.
    s.fake.lead().finish('error');
    await s.control.idle();
    const lead = (await s.detail(run.id)).agents.find((a) => a.kind === 'lead');
    expect(lead?.status).toBe('FAILED');
    expect('runsIn' in (lead ?? {})).toBe(false);
  });

  it('records it when the started event arrives, not before', async () => {
    const s = await setupControl({ vm: fakeVmRuntime() });
    s.enableVm();
    const run = await s.startRun();
    expect((await s.detail(run.id)).agents[0]?.runsIn).toBeUndefined();
    s.fake.lead().started();
    await s.control.idle();
    expect((await s.detail(run.id)).agents[0]?.runsIn).toBe('vm');
  });

  it('keeps what the launch was after the VM is gone, and after a restart', async () => {
    const vm = fakeVmRuntime();
    const first = await setupControl({ vm });
    first.enableVm();
    const run = await first.startRun();
    first.fake.lead().started();
    await first.control.idle();
    // The VM is removed while the run is over: the record is about the launch, not the VM now.
    vm.folders.clear();
    const second = await setupControl({
      dbPath: first.dbPath,
      dataDir: first.dataDir,
      repo: first.repo,
    });
    const lead = (await second.detail(run.id)).agents.find((a) => a.kind === 'lead');
    expect(lead?.runsIn).toBe('vm');
  });
});
