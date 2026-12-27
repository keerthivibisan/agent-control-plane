// Fake VM runtime, fake managed adapter, temp git repository: never sbx, claude or the Agent SDK.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentVmSpec, ManagedCapabilities } from '@acp/core';
import { isPathInside } from '@acp/core';
import { RunDetailDtoSchema } from '@acp/core/api';
import { FULL_AUTO_FAILURE_ACTIVITY } from '@acp/orchestrator';
import { git, head } from '../workspace/helpers.js';
import { CONTROL_NOW, setupControl } from './helpers.js';
import { stringMatching } from '../vm/fakes.js';
import { fakeVmRuntime } from './vm-helpers.js';
import { createOrchestrationRepositories } from '@acp/db';

/*
 * ADR-0043 (proposed), phase 2b: every agent of a project that has a VM runs in it, at every
 * launch path of the control service, and nothing runs on the host instead. The runtime is a fake
 * that records `prepare` and `stop`; the adapter is the scripted fake.
 */

async function setup() {
  const vm = fakeVmRuntime();
  const s = await setupControl({ vm });
  const folder = s.enableVm();
  const run = await s.startRun();
  const lead = s.fake.lead();
  lead.started();
  await s.control.idle();
  return { ...s, vm, folder, runId: run.id, lead };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** A turn's identity in the VM is the agent run id and a nonce of 16 hex characters. */
const turnOf = (agentRunId: string) => stringMatching(new RegExp(`^${agentRunId}-[0-9a-f]{16}$`));

const vmOf = (s: Setup, agentRunId: string): AgentVmSpec => ({
  vmName: `acp-p-${s.project.id}`,
  agentRunId: turnOf(agentRunId),
  configDir: join(s.folder, 'claude', agentRunId),
});

const stopsOf = (s: Setup, agentRunId: string) =>
  s.vm.stops.filter((v) => v.agentRunId.startsWith(`${agentRunId}-`));

/** The run rows of a control test's database. */
const runsOf = (s: { db: Parameters<typeof createOrchestrationRepositories>[0] }) =>
  createOrchestrationRepositories(s.db).runs;

describe('agents of a VM project (ADR-0043)', () => {
  it('gives the lead and a helper their VM and a folder inside the VM folder', async () => {
    const s = await setup();
    const worker = await s.startWorker();
    expect(s.lead.spec.vm).toEqual(vmOf(s, s.lead.id));
    expect(worker.spec.vm).toEqual(vmOf(s, worker.id));
    // The lead reads a checkout of the project in the VM folder, never the owner's checkout.
    expect(s.lead.spec.cwd).toBe(join(s.folder, 'read', s.lead.id));
    expect(s.lead.spec.cwd).not.toBe(s.repo);
    expect(git(s.lead.spec.cwd, 'rev-parse', 'HEAD').trim()).toBe(head(s.repo));
    expect(existsSync(join(s.lead.spec.cwd, 'README.md'))).toBe(true);
    // The helper's worktree is in the VM folder too.
    expect(worker.spec.cwd).toBe(join(s.folder, 'worktrees', s.runId, worker.id));
    // No OS sandbox and no Full auto paths for an agent in a VM.
    for (const agent of [s.lead, worker]) {
      expect(agent.spec.sandbox).toBeUndefined();
      expect(agent.spec.fullAuto).toBeUndefined();
    }
    expect(s.vm.prepares.map((p) => p.agentRunId)).toEqual([s.lead.id, worker.id]);
    expect(s.vm.prepares.every((p) => p.projectId === s.project.id)).toBe(true);
  });

  it('leaves the owner’s checkout alone', async () => {
    const s = await setup();
    await s.startWorker();
    expect(git(s.repo, 'status', '--porcelain', '--ignored')).toBe('');
  });

  it('keeps a project without a VM exactly as before: no prepare, no vm, the same folders', async () => {
    const vm = fakeVmRuntime();
    const s = await setupControl({ vm });
    const run = await s.startRun();
    const lead = s.fake.lead();
    lead.started();
    await s.control.idle();
    const worker = await s.startWorker();
    expect(lead.spec.cwd).toBe(s.repo);
    expect(lead.spec.vm).toBeUndefined();
    expect(worker.spec.vm).toBeUndefined();
    expect(worker.spec.cwd).toBe(s.worktree(run.id, worker.id));
    expect(vm.prepares).toEqual([]);
    worker.finish('success');
    await s.control.idle();
    expect(vm.stops).toEqual([]);
  });

  it('keeps a project without a VM as before when the app has no VM runtime at all', async () => {
    const s = await setupControl();
    await s.startRun();
    const lead = s.fake.lead();
    expect(lead.spec.cwd).toBe(s.repo);
    expect(lead.spec.vm).toBeUndefined();
  });

  describe('the policy hash of a run (ADR-0043 §7)', () => {
    const SHA_A = 'a'.repeat(64);
    const SHA_B = 'b'.repeat(64);

    it('is recorded when the lead starts in a VM whose rules matched the policy', async () => {
      const vm = fakeVmRuntime();
      vm.policySha256 = SHA_A;
      const s = await setupControl({ vm });
      s.enableVm();
      const run = await s.startRun();
      s.fake.lead().started();
      await s.control.idle();
      expect(runsOf(s).getPolicySha256(run.id)).toBe(SHA_A);
    });

    it('is kept from the first agent: a later start does not replace it', async () => {
      const s = await setup();
      s.vm.policySha256 = SHA_A;
      await s.startWorker();
      expect(runsOf(s).getPolicySha256(s.runId)).toBe(SHA_A);
      s.vm.policySha256 = SHA_B;
      await s.startWorker();
      expect(runsOf(s).getPolicySha256(s.runId)).toBe(SHA_A);
    });

    it('stays empty when the policy was not enforced, or the runtime says nothing', async () => {
      const s = await setup();
      expect(runsOf(s).getPolicySha256(s.runId)).toBeNull();
      s.vm.policySha256 = null;
      await s.startWorker();
      expect(runsOf(s).getPolicySha256(s.runId)).toBeNull();
    });

    it('stays empty for a run on the host, and is not recorded when the agent is refused', async () => {
      const vm = fakeVmRuntime();
      vm.policySha256 = SHA_A;
      const host = await setupControl({ vm });
      const hostRun = await host.startRun();
      host.fake.lead().started();
      await host.control.idle();
      expect(runsOf(host).getPolicySha256(hostRun.id)).toBeNull();

      const rvm = fakeVmRuntime();
      rvm.policySha256 = SHA_A;
      rvm.failWith = "The project's network policy could not be applied: x.";
      const r2 = await setupControl({ vm: rvm });
      r2.enableVm();
      const run = await r2.startRun();
      await r2.control.idle();
      expect(runsOf(r2).getPolicySha256(run.id)).toBeNull();
    });
  });

  describe('when the VM cannot be prepared', () => {
    it('does not start a helper, tells the lead, and never runs it on the host', async () => {
      const s = await setup();
      s.vm.failWith = 'Docker Sandboxes (sbx) is not installed.';
      await s.lead.callLead('start_agent', { role: 'Builder', task: 'Build' });
      await s.control.idle();
      expect(s.fake.workers()).toEqual([]);
      const helper = (await s.detail(s.runId)).agents.find((a) => a.kind === 'worker');
      expect(helper?.status).toBe('FAILED');
      expect(helper?.latestActivity).toBe(FULL_AUTO_FAILURE_ACTIVITY['vm-unavailable']);
      expect(s.control.counters().diagnostics['vm-unavailable']).toBe(1);
      expect(s.lead.sent.some((t) => t.includes('virtual machine'))).toBe(true);
      // Nothing was held, so nothing is stopped.
      expect(stopsOf(s, helper?.id ?? '')).toEqual([]);
    });

    it('does not start the lead, and removes the checkout it was given', async () => {
      const vm = fakeVmRuntime();
      const s = await setupControl({ vm });
      const folder = s.enableVm();
      vm.failWith = 'The VM could not be started.';
      const run = await s.startRun();
      expect(s.fake.agents).toEqual([]);
      expect(s.control.counters().diagnostics['vm-unavailable']).toBe(1);
      expect(vm.stops).toEqual([]);
      const lead = (await s.detail(run.id)).agents.find((a) => a.kind === 'lead');
      expect(lead?.status).toBe('FAILED');
      expect(lead?.latestActivity).toBe(FULL_AUTO_FAILURE_ACTIVITY['vm-unavailable']);
      expect(existsSync(join(folder, 'read', lead?.id ?? 'missing'))).toBe(false);
      expect(git(s.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    });

    it('does not start an agent whose provider cannot run in a VM, and asks nothing of the VM', async () => {
      const vm = fakeVmRuntime();
      const s = await setupControl({ vm });
      s.enableVm();
      const { projectVm: _projectVm, ...without } = s.fake.adapter.capabilities;
      const capabilities: ManagedCapabilities = without;
      Object.defineProperty(s.fake.adapter, 'capabilities', { value: capabilities });
      await s.startRun();
      expect(s.fake.agents).toEqual([]);
      expect(vm.prepares).toEqual([]);
      expect(s.control.counters().diagnostics['vm-unavailable']).toBe(1);
    });

    it('does not start a follow-up turn and ends it', async () => {
      const s = await setup();
      s.lead.finish('success');
      await s.control.idle();
      s.vm.failWith = 'Docker Sandboxes (sbx) is not installed.';
      s.clock.now = new Date(CONTROL_NOW.getTime() + 60_000);
      const before = s.fake.agents.length;
      const res = await s.post(`/api/runs/${s.runId}/chat`, { text: 'Why?' });
      expect(res.status).toBe(200);
      await s.control.idle();
      expect(s.fake.agents.length).toBe(before);
      const run = RunDetailDtoSchema.parse((await s.get(`/api/runs/${s.runId}`)).body);
      expect(run.followUp?.state).toBe('available');
      expect(s.control.counters().diagnostics['vm-unavailable']).toBe(1);
    });
  });

  describe('follow-up and rework turns', () => {
    it('runs a follow-up turn in the VM, in a refreshed checkout of the project', async () => {
      const s = await setup();
      const firstCwd = s.lead.spec.cwd;
      s.lead.emit({ type: 'lead-text', text: 'It is a small app.' });
      s.lead.finish('success');
      await s.control.idle();
      // The lead ended: its checkout and its VM hold are gone.
      expect(existsSync(firstCwd)).toBe(false);
      expect(stopsOf(s, s.lead.id)).toHaveLength(1);
      // The owner's repository moved on before the owner asked.
      writeFileSync(join(s.repo, 'later.txt'), 'later\n');
      git(s.repo, 'add', '--all');
      git(s.repo, 'commit', '--quiet', '-m', 'later');
      s.clock.now = new Date(CONTROL_NOW.getTime() + 60_000);
      expect((await s.post(`/api/runs/${s.runId}/chat`, { text: 'What changed?' })).status).toBe(
        200,
      );
      await s.control.idle();
      const turn = s.fake.agents.find((a) => a.spec.followUp !== undefined);
      if (turn === undefined) throw new Error('no follow-up turn started');
      expect(turn.spec.vm).toEqual(vmOf(s, s.lead.id));
      // A fresh identity in the VM for the new turn, in the same config folder (the session
      // resumes there): the first turn is stopped under its own identity, never the second's.
      const [firstVm, secondVm] = [s.lead.spec.vm, turn.spec.vm];
      expect(secondVm?.agentRunId).not.toBe(firstVm?.agentRunId);
      expect(secondVm?.configDir).toBe(firstVm?.configDir);
      expect(stopsOf(s, s.lead.id).map((v) => v.agentRunId)).toEqual([firstVm?.agentRunId]);
      // The same folder as the lead's own turn (its session resumes there), at the new HEAD.
      expect(turn.spec.cwd).toBe(firstCwd);
      expect(git(turn.spec.cwd, 'rev-parse', 'HEAD').trim()).toBe(head(s.repo));
      expect(existsSync(join(turn.spec.cwd, 'later.txt'))).toBe(true);
      expect(s.control.vmInUse(s.project.id)).toBe(true);
      turn.started();
      turn.emit({ type: 'lead-text', text: 'A file.' });
      turn.finish('success');
      await s.control.idle();
      expect(stopsOf(s, s.lead.id).map((v) => v.agentRunId)).toEqual([
        firstVm?.agentRunId,
        secondVm?.agentRunId,
      ]);
      expect(s.vm.leasesReleased).toBe(s.vm.leasesTaken);
      expect(existsSync(firstCwd)).toBe(false);
      expect(s.control.vmInUse(s.project.id)).toBe(false);
    });
  });

  describe('stopping the agent in its VM, exactly once', () => {
    it('when the turn ends', async () => {
      const s = await setup();
      const worker = await s.startWorker();
      worker.started();
      await s.control.idle();
      expect(stopsOf(s, worker.id)).toEqual([]);
      expect(s.control.vmInUse(s.project.id)).toBe(true);
      worker.finish('success');
      await s.control.idle();
      expect(stopsOf(s, worker.id)).toEqual([vmOf(s, worker.id)]);
      // The lead is still there, so the VM is still in use.
      expect(s.control.vmInUse(s.project.id)).toBe(true);
      s.lead.finish('success');
      await s.control.idle();
      expect(s.control.vmInUse(s.project.id)).toBe(false);
      expect(stopsOf(s, s.lead.id)).toHaveLength(1);
    });

    it('when the run is stopped', async () => {
      const s = await setup();
      const worker = await s.startWorker();
      worker.started();
      await s.control.idle();
      await s.post(`/api/runs/${s.runId}/stop`);
      await s.control.idle();
      expect(worker.aborted).toBe(true);
      expect(stopsOf(s, worker.id)).toHaveLength(1);
      expect(stopsOf(s, s.lead.id)).toHaveLength(1);
      expect(s.vm.stops).toHaveLength(2);
    });

    it('when an agent ignores the abort and the cancellation is forced', async () => {
      const s = await setup();
      const worker = await s.startWorker();
      worker.started();
      await s.control.idle();
      // The stream never ends, so the pump's own release never runs.
      worker.handle.abort = () => {};
      await s.post(`/api/runs/${s.runId}/stop`);
      expect((await s.detail(s.runId)).status).toBe('CANCELLING');
      expect(stopsOf(s, worker.id)).toEqual([]);
      s.clock.now = new Date(s.clock.now.getTime() + 60_000);
      s.control.sweep();
      await s.control.idle();
      expect(stopsOf(s, worker.id)).toHaveLength(1);
      expect((await s.detail(s.runId)).status).toBe('CANCELLED');
      // The stream ends late: the pump finds its handle gone and does not stop it again.
      worker.finish('cancelled');
      await s.control.idle();
      expect(stopsOf(s, worker.id)).toHaveLength(1);
    });

    it('does not complete a forced cancellation while the agent is not confirmed stopped', async () => {
      const s = await setup();
      const worker = await s.startWorker();
      worker.started();
      await s.control.idle();
      worker.handle.abort = () => {};
      // The VM runtime cannot confirm that the agent is gone (its client still lives).
      s.vm.stopped = (vm) => !vm.agentRunId.startsWith(`${worker.id}-`);
      await s.post(`/api/runs/${s.runId}/stop`);
      s.clock.now = new Date(s.clock.now.getTime() + 60_000);
      s.control.sweep();
      await s.control.idle();
      expect(stopsOf(s, worker.id)).toHaveLength(1);
      expect((await s.detail(s.runId)).status).toBe('CANCELLING');
      expect(s.control.counters().diagnostics['vm-agent-not-stopped']).toBe(1);
      // Still held: the VM counts as in use, so no other project's switch stops it.
      expect(s.control.vmInUse(s.project.id)).toBe(true);
      // The next sweep asks again; once the stop is confirmed the cancellation completes.
      s.vm.stopped = true;
      s.control.sweep();
      await s.control.idle();
      expect(stopsOf(s, worker.id)).toHaveLength(2);
      expect((await s.detail(s.runId)).status).toBe('CANCELLED');
      expect(s.control.vmInUse(s.project.id)).toBe(false);
      worker.finish('cancelled');
      await s.control.idle();
    });

    it('when the adapter throws on start', async () => {
      const s = await setup();
      s.fake.adapter.start = () => {
        throw new Error('no process');
      };
      await s.lead.callLead('start_agent', { role: 'Builder', task: 'Build' });
      await s.control.idle();
      const helper = (await s.detail(s.runId)).agents.find((a) => a.kind === 'worker');
      expect(helper?.status).toBe('FAILED');
      expect(s.vm.prepares.filter((p) => p.agentRunId === helper?.id)).toHaveLength(1);
      expect(stopsOf(s, helper?.id ?? '')).toHaveLength(1);
    });

    it('when the agent is stopped while its VM is being prepared', async () => {
      const s = await setup();
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const prepare = s.vm.prepare.bind(s.vm);
      s.vm.prepare = async (input) => {
        await gate;
        return prepare(input);
      };
      await s.lead.callLead('start_agent', { role: 'Builder', task: 'Build' });
      const starting = (await s.get(`/api/runs/${s.runId}`)).body as {
        agents: { id: string; kind: string }[];
      };
      const helperId = starting.agents.find((a) => a.kind === 'worker')?.id ?? '';
      expect(helperId).not.toBe('');
      s.control.stopAgent(s.runId, helperId);
      release();
      await s.control.idle();
      expect(s.fake.workers()).toEqual([]);
      expect(stopsOf(s, helperId)).toHaveLength(1);
    });

    it('when the app shuts down, once, and the pump does not stop it again', async () => {
      const s = await setup();
      const worker = await s.startWorker();
      worker.started();
      await s.control.idle();
      await s.control.close();
      expect(stopsOf(s, worker.id)).toHaveLength(1);
      expect(stopsOf(s, s.lead.id)).toHaveLength(1);
      expect(s.vm.stops).toHaveLength(2);
    });
  });

  describe('the project’s VM changes while an agent is starting', () => {
    it('never launches on the host an agent that was placed before the project got a VM', async () => {
      const vm = fakeVmRuntime();
      const s = await setupControl({ vm });
      await s.startRun();
      const lead = s.fake.lead();
      lead.started();
      await s.control.idle();
      // Placement is read at the start of the helper (no VM); the VM exists when it would launch.
      let reads = 0;
      vm.usesVm = () => ++reads > 1;
      await lead.callLead('start_agent', { role: 'Builder', task: 'Build' });
      await s.control.idle();
      expect(reads).toBeGreaterThan(1);
      expect(s.fake.workers()).toEqual([]);
      const run = (await s.get('/api/runs')).body as { id: string }[];
      const helper = (await s.detail(run[0]?.id ?? '')).agents.find((a) => a.kind === 'worker');
      expect(helper?.status).toBe('FAILED');
      expect(helper?.latestActivity).toBe(FULL_AUTO_FAILURE_ACTIVITY['vm-unavailable']);
      expect(s.control.counters().diagnostics['vm-unavailable']).toBe(1);
      expect(lead.sent.some((t) => t.includes('virtual machine'))).toBe(true);
    });

    it('does not launch an agent whose VM went away meanwhile, and stops what it held', async () => {
      const s = await setup();
      let reads = 0;
      s.vm.usesVm = () => ++reads <= 1;
      await s.lead.callLead('start_agent', { role: 'Builder', task: 'Build' });
      await s.control.idle();
      expect(s.fake.workers()).toEqual([]);
      const helper = (await s.detail(s.runId)).agents.find((a) => a.kind === 'worker');
      expect(helper?.status).toBe('FAILED');
      expect(s.vm.prepares.filter((p) => p.agentRunId === helper?.id)).toHaveLength(1);
      expect(stopsOf(s, helper?.id ?? '')).toHaveLength(1);
      expect(s.vm.leasesReleased).toBe(s.vm.leasesTaken);
    });

    it('does not start a follow-up turn on the host either', async () => {
      const vm = fakeVmRuntime();
      const s = await setupControl({ vm });
      const run = await s.startRun();
      const lead = s.fake.lead();
      lead.started();
      await s.control.idle();
      lead.finish('success');
      await s.control.idle();
      let reads = 0;
      vm.usesVm = () => ++reads > 1;
      s.clock.now = new Date(CONTROL_NOW.getTime() + 60_000);
      const before = s.fake.agents.length;
      expect((await s.post(`/api/runs/${run.id}/chat`, { text: 'Why?' })).status).toBe(200);
      await s.control.idle();
      expect(s.fake.agents.length).toBe(before);
      expect(s.control.counters().diagnostics['vm-unavailable']).toBe(1);
    });
  });

  it('knows which projects have agents in a VM', async () => {
    const s = await setup();
    expect(s.control.vmInUse(s.project.id)).toBe(true);
    expect(s.control.vmInUse('some-other-project')).toBe(false);
    s.lead.finish('success');
    await s.control.idle();
    expect(s.control.vmInUse(s.project.id)).toBe(false);
  });

  it('lists the read folders of VM projects as roots of their project', async () => {
    const s = await setup();
    const root = s.control
      .extraRoots()
      .find((r) => r.projectId === s.project.id && r.rootPath === join(s.folder, 'read'));
    expect(root).toBeDefined();
    expect(isPathInside(root?.rootPath ?? '', s.lead.spec.cwd)).toBe(true);
    expect(s.control.isManagedPath(s.lead.spec.cwd)).toBe(true);
  });
});
