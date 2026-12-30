import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isPathInside } from '@acp/core';
import type { LeadChatVm } from '../../src/lead-chat/index.js';
import { fakeVmRuntime, type FakeVmRuntime } from '../control/vm-helpers.js';
import { stringMatching } from '../vm/fakes.js';
import { createRepositories } from '@acp/db';
import { setupLeadChat } from './helpers.js';

/*
 * ADR-0043 (proposed), phase 2b: the project assistant chats inside the project's VM when the
 * project has one. A fake VM runtime and a fake checkout stand in for sbx, the VM and git;
 * synthetic data only.
 */

let current: Awaited<ReturnType<typeof setupLeadChat>> | undefined;
afterEach(() => {
  current?.assistant.close();
  current = undefined;
});

interface Fixture {
  runtime: FakeVmRuntime;
  checkouts: string[];
  drops: string[];
  /** Makes the next checkout fail. */
  failCheckout: { value: boolean };
  vm: LeadChatVm;
}

function fixture(dataDir: () => string): Fixture {
  const runtime = fakeVmRuntime();
  const checkouts: string[] = [];
  const drops: string[] = [];
  const failCheckout = { value: false };
  const vm: LeadChatVm = {
    runtime,
    checkout(project) {
      if (failCheckout.value) return Promise.reject(new Error('git said no at /secret/path'));
      const folder = runtime.folders.get(project.id) ?? join(dataDir(), 'projects', project.id);
      const cwd = join(folder, 'read', 'assistant');
      mkdirSync(cwd, { recursive: true });
      checkouts.push(cwd);
      return Promise.resolve({ cwd });
    },
    dropCheckout(project) {
      drops.push(project.id);
      return Promise.resolve();
    },
  };
  return { runtime, checkouts, drops, failCheckout, vm };
}

async function setup(options: { withVm?: boolean; claudeProjectVm?: boolean } = {}) {
  let dir = '';
  const f = fixture(() => dir);
  const s = await setupLeadChat({
    vm: f.runtime,
    claudeProjectVm: options.claudeProjectVm ?? true,
    assistant: { vm: f.vm },
  });
  dir = s.dataDir;
  current = s;
  const folder = options.withVm === false ? undefined : f.runtime.enable(s.project.id, s.dataDir);
  return { ...s, ...f, folder };
}

async function chat(s: Awaited<ReturnType<typeof setup>>) {
  expect((await s.post('/session', {})).status).toBe(201);
  return s.post('/session/messages', { text: 'Hello' });
}

describe('the assistant in a project VM (ADR-0043)', () => {
  it('chats in a checkout inside the VM folder, with the VM spec, and never on the host', async () => {
    const s = await setup();
    const sent = await chat(s);
    expect(sent.status).toBe(200);
    await s.flush();
    const agent = s.agent();
    expect(agent.spec.cwd).toBe(join(s.folder ?? '', 'read', 'assistant'));
    expect(agent.spec.cwd).not.toBe(s.repo);
    expect(isPathInside(s.folder ?? '', agent.spec.cwd)).toBe(true);
    expect(agent.spec.vm).toEqual({
      vmName: `acp-p-${s.project.id}`,
      // The turn's identity in the VM: the chat's id and a nonce.
      agentRunId: stringMatching(new RegExp(`^${agent.spec.agentRunId}-[0-9a-f]{16}$`)),
      configDir: join(s.folder ?? '', 'claude', agent.spec.agentRunId),
    });
    // The start's lease on the VM ended once the chat held it.
    expect(s.runtime.leasesReleased).toBe(s.runtime.leasesTaken);
    expect(s.runtime.prepares).toEqual([
      { projectId: s.project.id, agentRunId: agent.spec.agentRunId },
    ]);
    expect(s.assistant.vmInUse(s.project.id)).toBe(true);
  });

  it('carries the brief with the lead notes into the VM chat, and update_notes works there', async () => {
    const s = await setup();
    const lead = s.lead.leads.setEnabled(s.project.id, true);
    s.lead.notes.add(lead.id, { text: 'VM fact', author: 'lead' });
    expect((await chat(s)).status).toBe(200);
    await s.flush();
    const agent = s.agent();
    expect(agent.spec.vm).toBeDefined();
    expect(agent.spec.prompt).toContain('"VM fact"');
    expect(agent.spec.prompt).toContain('The standing lead is on');
    expect(agent.spec.prompt.endsWith("=== The owner's first message ===\nHello")).toBe(true);
    const reply = await agent.callChat('update_notes', {
      noteUpdates: [{ op: 'add', text: 'Learned in the VM' }],
    });
    expect(reply).toContain('2 notes now');
  });

  it('stops the VM agent once and drops the checkout when the chat ends', async () => {
    const s = await setup();
    await chat(s);
    await s.flush();
    expect((await s.post('/session/end')).status).toBeLessThan(300);
    await s.assistant.idle();
    expect(s.runtime.stops).toHaveLength(1);
    expect(s.drops).toEqual([s.project.id]);
    expect(s.assistant.vmInUse(s.project.id)).toBe(false);
    // Closing the service now stops nothing more.
    s.assistant.close();
    await s.assistant.idle();
    expect(s.runtime.stops).toHaveLength(1);
    expect(s.drops).toHaveLength(1);
  });

  it('a new start replaces the chat: the first one is stopped, the second one is placed', async () => {
    const s = await setup();
    await chat(s);
    await s.flush();
    await chat(s);
    await s.flush();
    await s.assistant.idle();
    expect(s.runtime.prepares).toHaveLength(2);
    expect(s.runtime.stops).toHaveLength(1);
    expect(s.runtime.stops[0]?.agentRunId).toMatch(
      new RegExp(`^${s.runtime.prepares[0]?.agentRunId}-[0-9a-f]{16}$`),
    );
    expect(s.assistant.vmInUse(s.project.id)).toBe(true);
  });

  it('stops the VM agent and drops the checkout when the service closes', async () => {
    const s = await setup();
    await chat(s);
    await s.flush();
    s.assistant.close();
    await s.assistant.idle();
    expect(s.runtime.stops).toHaveLength(1);
    expect(s.drops).toEqual([s.project.id]);
  });

  it('fails the chat with the VM’s own sentence when the VM is not ready, and starts nothing', async () => {
    const s = await setup();
    s.runtime.failWith = 'Docker Sandboxes (sbx) is not installed.';
    const sent = await chat(s);
    expect(sent.status).toBe(409);
    expect(sent.body.error).toEqual({
      code: 'vm_unavailable',
      message: 'Docker Sandboxes (sbx) is not installed.',
      requestId: expect.any(String) as string,
    });
    await s.flush();
    expect(s.fake.agents.filter((a) => a.spec.kind === 'assistant')).toHaveLength(0);
    await s.assistant.idle();
    // The checkout it made goes; there was no VM agent to stop.
    expect(s.drops).toEqual([s.project.id]);
    expect(s.runtime.stops).toEqual([]);
    expect(s.assistant.vmInUse(s.project.id)).toBe(false);
  });

  it('fails the chat when the checkout fails, with a fixed sentence that names no path', async () => {
    const s = await setup();
    s.failCheckout.value = true;
    const sent = await chat(s);
    expect(sent.status).toBe(409);
    expect(sent.body.error?.code).toBe('vm_unavailable');
    expect(sent.body.error?.message).toBe(
      "The project's files could not be prepared in its VM folder.",
    );
    expect(JSON.stringify(sent.body)).not.toContain('/secret/path');
    expect(s.runtime.prepares).toEqual([]);
    expect(s.fake.agents.filter((a) => a.spec.kind === 'assistant')).toHaveLength(0);
  });

  it('refuses a provider that cannot run in a VM when the chat starts, before any step', async () => {
    const s = await setup({ claudeProjectVm: false });
    const refused = await s.post('/session', {});
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('provider_unavailable');
    expect(refused.body.error?.message).toContain("cannot run inside the project's VM");
    expect(s.runtime.prepares).toEqual([]);
    expect(s.checkouts).toEqual([]);
    expect((await s.get('/session')).status).toBe(404);
  });

  it('refuses to start on the host a chat placed before the project got a VM', async () => {
    const s = await setup({ withVm: false });
    // Reads 1 (session start) and 2 (placement) say "no VM"; a VM exists at the re-check (3).
    let reads = 0;
    s.runtime.usesVm = () => ++reads > 2;
    const sent = await chat(s);
    expect(reads).toBeGreaterThan(1);
    expect(sent.status).toBe(409);
    expect(sent.body.error?.code).toBe('vm_unavailable');
    expect(sent.body.error?.message).toBe("The project's VM changed while the agent was starting.");
    await s.flush();
    expect(s.fake.agents.filter((a) => a.spec.kind === 'assistant')).toHaveLength(0);
    expect(s.assistant.vmInUse(s.project.id)).toBe(false);
  });

  it('refuses a chat whose VM went away meanwhile, and stops and cleans what it held', async () => {
    const s = await setup();
    let reads = 0;
    // Reads 1 and 2 say "VM"; the VM is gone at the re-check (3).
    s.runtime.usesVm = () => ++reads <= 2;
    const sent = await chat(s);
    expect(sent.status).toBe(409);
    expect(sent.body.error?.code).toBe('vm_unavailable');
    expect(sent.body.error?.message).toBe("The project's VM changed while the agent was starting.");
    await s.assistant.idle();
    expect(s.fake.agents.filter((a) => a.spec.kind === 'assistant')).toHaveLength(0);
    expect(s.runtime.prepares).toHaveLength(1);
    expect(s.runtime.stops).toHaveLength(1);
    expect(s.drops).toEqual([s.project.id]);
    expect(s.runtime.leasesReleased).toBe(s.runtime.leasesTaken);
    expect(s.assistant.vmInUse(s.project.id)).toBe(false);
  });

  it('treats an unreadable placement as "has a VM": refused, never on the host', async () => {
    const s = await setup({ withVm: false });
    let reads = 0;
    s.runtime.usesVm = () => {
      if (++reads > 2) throw new Error('db down');
      return false;
    };
    const sent = await chat(s);
    expect(sent.status).toBe(409);
    expect(sent.body.error?.code).toBe('vm_unavailable');
    expect(s.fake.agents.filter((a) => a.spec.kind === 'assistant')).toHaveLength(0);
  });

  it('keeps its hold and checkout while the agent is not confirmed stopped, refuses a new chat, and releases after a confirmed retry', async () => {
    const s = await setup();
    await chat(s);
    await s.flush();
    s.runtime.stopped = false;
    expect((await s.post('/session/end')).status).toBeLessThan(300);
    await s.assistant.idle();
    // Not confirmed: the chat's checkout stays and the VM stays held.
    expect(s.runtime.stops).toHaveLength(1);
    expect(s.drops).toEqual([]);
    expect(s.assistant.vmInUse(s.project.id)).toBe(true);

    // A new chat prepares nothing and checks nothing out.
    const prepares = s.runtime.prepares.length;
    const checkouts = s.checkouts.length;
    const refused = await chat(s);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('vm_unavailable');
    expect(refused.body.error?.message).toBe(
      'An earlier agent of this project did not stop; ACP is stopping the VM.',
    );
    await s.assistant.idle();
    expect(s.runtime.prepares).toHaveLength(prepares);
    expect(s.checkouts).toHaveLength(checkouts);
    expect(s.drops).toEqual([]);

    // Each sweep asks again; the hold stays while it is not confirmed.
    const stops = s.runtime.stops.length;
    s.assistant.sweep();
    await s.assistant.idle();
    expect(s.runtime.stops.length).toBe(stops + 1);
    expect(s.assistant.vmInUse(s.project.id)).toBe(true);
    expect(s.drops).toEqual([]);

    // Confirmed: the checkout goes, the hold is released, and a new chat starts.
    s.runtime.stopped = true;
    s.assistant.sweep();
    await s.assistant.idle();
    expect(s.drops).toEqual([s.project.id]);
    expect(s.assistant.vmInUse(s.project.id)).toBe(false);
    const again = s.runtime.stops.length;
    s.assistant.sweep();
    await s.assistant.idle();
    expect(s.runtime.stops).toHaveLength(again);
    expect((await chat(s)).status).toBe(200);
  });

  it('leaves a project without a VM exactly as before', async () => {
    const s = await setup({ withVm: false });
    await chat(s);
    await s.flush();
    const agent = s.agent();
    expect(agent.spec.cwd).toBe(s.repo);
    expect(agent.spec.vm).toBeUndefined();
    expect(s.runtime.prepares).toEqual([]);
    expect(s.checkouts).toEqual([]);
    expect(s.assistant.vmInUse(s.project.id)).toBe(false);
    s.assistant.end(s.project.id);
    await s.assistant.idle();
    expect(s.runtime.stops).toEqual([]);
    expect(s.drops).toEqual([]);
  });
});

describe('the assistant in a VM: usage and the shared stop registry (ADR-0043 §6)', () => {
  it('records a VM chat’s Claude usage from the stream (its transcripts are never read)', async () => {
    const s = await setup();
    expect((await chat(s)).status).toBe(200);
    await s.flush();
    const agent = s.agent();
    expect(agent.spec.vm).toBeDefined();
    agent.started('sess-vm-chat', 'claude-test');
    agent.usage('msg-vm-chat', { input: 5, output: 2, cacheCreation: null, cacheRead: 1 });
    agent.usage('msg-vm-chat', { input: 5, output: 9, cacheCreation: null, cacheRead: 1 });
    await s.flush();
    const record = createRepositories(s.db).usage.getRecord('claude-code', 'msg-vm-chat');
    expect(record).toMatchObject({ source: 'managed', provenance: 'observed' });
    expect(record?.tokens).toEqual({ input: 5, output: 9, cacheCreation: null, cacheRead: 1 });
  });

  it('refuses a chat while a run’s agent of the project is not confirmed stopped', async () => {
    const s = await setup();
    // A run's agent (another caller of the same runtime) whose stop was not confirmed.
    s.runtime.stopped = false;
    await s.runtime.stop({
      vmName: `acp-p-${s.project.id}`,
      agentRunId: 'worker-1-0000000000000001',
      configDir: join(s.folder ?? '', 'claude', 'worker-1'),
    });
    expect((await s.post('/session', {})).status).toBe(201);
    const sent = await s.post('/session/messages', { text: 'Hello' });
    expect(sent.status).toBe(409);
    expect(JSON.stringify(sent.body)).toContain('did not stop');
    expect(s.checkouts).toEqual([]);
  });
});
