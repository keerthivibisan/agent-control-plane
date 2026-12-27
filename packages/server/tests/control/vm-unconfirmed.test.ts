// Fake VM runtime, fake managed adapter, temp git repository: never sbx, claude or the Agent SDK.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FULL_AUTO_FAILURE_ACTIVITY } from '@acp/orchestrator';
import { CONTROL_NOW, setupControl } from './helpers.js';
import { fakeVmRuntime } from './vm-helpers.js';

/*
 * ADR-0043 (proposed), phase 2b fixes: an agent whose stop is not confirmed (`stop` answers
 * `{ stopped: false }`) is never ignored. Its hold on the VM and its read checkout stay, no agent
 * of the project is prepared meanwhile, and each sweep asks again until the stop is confirmed.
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

describe('an agent whose stop is not confirmed (ADR-0043)', () => {
  it('keeps the hold and the checkout, refuses the next turn, and releases after a confirmed retry', async () => {
    const s = await setup();
    const checkout = s.lead.spec.cwd;
    // The agent's own file: a checkout made again would not have it.
    writeFileSync(join(checkout, 'agent-note.txt'), 'still here\n');
    s.vm.stopped = false;
    s.lead.finish('success');
    await s.control.idle();
    // Not confirmed: the VM stays held, the checkout under the agent stays.
    expect(s.vm.stops).toHaveLength(1);
    expect(s.control.vmInUse(s.project.id)).toBe(true);
    expect(existsSync(checkout)).toBe(true);
    expect(s.control.counters().diagnostics['vm-agent-not-stopped']).toBe(1);

    // The owner's follow-up question must not prepare or check out anything meanwhile.
    s.clock.now = new Date(CONTROL_NOW.getTime() + 60_000);
    const before = s.fake.agents.length;
    const prepares = s.vm.prepares.length;
    expect((await s.post(`/api/runs/${s.runId}/chat`, { text: 'Why?' })).status).toBe(200);
    await s.control.idle();
    expect(s.fake.agents.length).toBe(before);
    expect(s.vm.prepares).toHaveLength(prepares);
    expect(existsSync(join(checkout, 'agent-note.txt'))).toBe(true);
    expect(s.control.counters().diagnostics['vm-unavailable']).toBe(1);

    // Each sweep asks again; while it is not confirmed the hold stays.
    const stopsBefore = s.vm.stops.length;
    s.control.sweep();
    await s.control.idle();
    expect(s.vm.stops.length).toBe(stopsBefore + 1);
    expect(s.control.vmInUse(s.project.id)).toBe(true);
    expect(existsSync(checkout)).toBe(true);

    // Confirmed: the hold and the checkout go.
    s.vm.stopped = true;
    s.control.sweep();
    await s.control.idle();
    expect(s.control.vmInUse(s.project.id)).toBe(false);
    expect(existsSync(checkout)).toBe(false);
    // The stop is not asked again once it is confirmed.
    const stopsAfter = s.vm.stops.length;
    s.control.sweep();
    await s.control.idle();
    expect(s.vm.stops).toHaveLength(stopsAfter);
  });

  it('refuses a helper of the same project, never preparing it, until the stop is confirmed', async () => {
    const s = await setup();
    const worker = await s.startWorker();
    worker.started();
    await s.control.idle();
    s.vm.stopped = (vm) => !vm.agentRunId.startsWith(`${worker.id}-`);
    worker.finish('success');
    await s.control.idle();
    expect(s.control.vmInUse(s.project.id)).toBe(true);

    const prepares = s.vm.prepares.length;
    await s.lead.callLead('start_agent', { role: 'Builder', task: 'Another' });
    await s.control.idle();
    expect(s.vm.prepares).toHaveLength(prepares);
    const helpers = (await s.detail(s.runId)).agents.filter((a) => a.kind === 'worker');
    const second = helpers.find((a) => a.id !== worker.id);
    expect(second?.status).toBe('FAILED');
    expect(second?.latestActivity).toBe(FULL_AUTO_FAILURE_ACTIVITY['vm-unavailable']);

    s.vm.stopped = true;
    s.control.sweep();
    await s.control.idle();
    await s.lead.callLead('start_agent', { role: 'Builder', task: 'Third' });
    await s.control.idle();
    expect(s.vm.prepares).toHaveLength(prepares + 1);
  });

  it('refuses a helper while another caller’s agent (the assistant’s) is not confirmed stopped', async () => {
    const s = await setup();
    // One registry per project in the VM runtime: a chat's agent whose stop was not confirmed.
    s.vm.stopped = false;
    await s.vm.stop({
      vmName: `acp-p-${s.project.id}`,
      agentRunId: 'assistant-0000000000000001',
      configDir: join(s.folder, 'claude', 'assistant'),
    });
    s.vm.stopped = true;
    const prepares = s.vm.prepares.length;
    const retries = s.vm.retries;
    await s.lead.callLead('start_agent', { role: 'Builder', task: 'Build it' });
    await s.control.idle();
    // Refused before any prepare, with the retry asked of the runtime (the one place it runs).
    expect(s.vm.prepares).toHaveLength(prepares);
    expect(s.vm.retries).toBeGreaterThan(retries);
    const helper = (await s.detail(s.runId)).agents.find((a) => a.kind === 'worker');
    expect(helper?.status).toBe('FAILED');
    expect(helper?.latestActivity).toBe(FULL_AUTO_FAILURE_ACTIVITY['vm-unavailable']);
  });
});
