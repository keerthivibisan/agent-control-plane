import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LeadChatVm } from '../../src/lead-chat/index.js';
import { createSessionScheduler } from '../../src/control/session-scheduler.js';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import { setupLeadChat } from './helpers.js';

/*
 * ADR-0044 §8 step 3: the project assistant's chat takes a session slot from its first message
 * until it ends, behind the same scheduler as the run's agents. Fake adapter and fake VM runtime.
 */

let current: Awaited<ReturnType<typeof setupLeadChat>> | undefined;
afterEach(() => {
  current?.assistant.close();
  current = undefined;
});

async function setup(options: { vm?: boolean } = {}) {
  const sessions = createSessionScheduler();
  const runtime = fakeVmRuntime();
  let dir = '';
  const vm: LeadChatVm = {
    runtime,
    checkout(project) {
      const cwd = join(
        runtime.folders.get(project.id) ?? join(dir, 'projects', project.id),
        'read',
      );
      mkdirSync(cwd, { recursive: true });
      return Promise.resolve({ cwd });
    },
    dropCheckout: () => Promise.resolve(),
  };
  const s = await setupLeadChat({
    ...(options.vm === true && { vm: runtime, claudeProjectVm: true }),
    assistant: { sessions, ...(options.vm === true && { vm }) },
  });
  dir = s.dataDir;
  current = s;
  if (options.vm === true) runtime.enable(s.project.id, s.dataDir);
  return { ...s, sessions, runtime };
}

/** Takes every slot of the machine for other sessions. */
function fill(s: { sessions: ReturnType<typeof createSessionScheduler> }) {
  return ['a', 'b', 'c'].map((key) => s.sessions.acquire({ class: 'root', key }).slot);
}

describe('the assistant and the session cap', () => {
  it('a chat holds one slot from its first message until it ends', async () => {
    const s = await setup();
    expect((await s.post('/session', {})).status).toBe(201);
    expect(s.sessions.stats().running.root).toBe(0);
    expect((await s.post('/session/messages', { text: 'Hello' })).status).toBe(200);
    expect(s.sessions.stats().running.root).toBe(1);
    expect((await s.post('/session/end')).status).toBeLessThan(300);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 0 } });
  });

  it('waits for a slot when the machine is full, and starts when one frees', async () => {
    const s = await setup();
    const held = fill(s);
    expect((await s.post('/session', {})).status).toBe(201);
    const sent = s.post('/session/messages', { text: 'Hello' });
    await vi.waitFor(() => expect(s.sessions.stats().waiting).toBe(1));
    expect(s.fake.agents.filter((a) => a.spec.kind === 'assistant')).toHaveLength(0);
    expect((await s.get('/session')).body.status).toBe('starting');
    held[0]?.release();
    expect((await sent).status).toBe(200);
    expect(s.fake.agents.filter((a) => a.spec.kind === 'assistant')).toHaveLength(1);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 3 } });
  });

  it('ending the chat while it waits cancels the wait and starts nothing', async () => {
    const s = await setup();
    const held = fill(s);
    await s.post('/session', {});
    const sent = s.post('/session/messages', { text: 'Hello' });
    await vi.waitFor(() => expect(s.sessions.stats().waiting).toBe(1));
    expect((await s.post('/session/end')).status).toBeLessThan(300);
    await sent;
    expect(s.sessions.stats().waiting).toBe(0);
    held[0]?.release();
    await s.flush();
    expect(s.fake.agents.filter((a) => a.spec.kind === 'assistant')).toHaveLength(0);
    // Nothing leaked: the chat never held a slot, and the others still do.
    expect(s.sessions.stats().running.root).toBe(2);
  });

  it('keeps the slot of an ended chat until its stream has really ended', async () => {
    // Codex's reproduction: ending a chat asked its agent to stop and gave the slot away at once,
    // so a fourth session started while the old one still streamed.
    const s = await setup();
    await s.post('/session', {});
    expect((await s.post('/session/messages', { text: 'Hello' })).status).toBe(200);
    const agent = s.fake.assistant();
    // An agent that ignores the abort: its stream stays open.
    agent.handle.abort = () => undefined;
    const others = ['a', 'b'].map((key) => s.sessions.acquire({ class: 'root', key }).slot);
    expect(others.every((o) => o !== undefined)).toBe(true);

    expect((await s.post('/session/end')).status).toBeLessThan(300);
    await s.flush();
    const fourth = s.sessions.acquire({ class: 'root', key: 'fourth' });
    expect(fourth.slot).toBeUndefined();
    expect(s.sessions.stats()).toMatchObject({ waiting: 1, running: { root: 3 } });
    expect(agent.ended).toBe(false);

    // The stream closes: now, and only now, the slot goes to the one that waits.
    agent.finish('cancelled');
    await s.flush();
    expect(await fourth.granted).not.toBeNull();
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 3 } });
  });

  it('frees the slot of an ended chat at once when its stream ends with the abort', async () => {
    const s = await setup();
    await s.post('/session', {});
    await s.post('/session/messages', { text: 'Hello' });
    expect(s.sessions.stats().running.root).toBe(1);
    await s.post('/session/end');
    await s.flush();
    expect(s.sessions.stats().running.root).toBe(0);
  });

  it('a VM chat whose stop is not confirmed keeps its slot until a sweep confirms it', async () => {
    const s = await setup({ vm: true });
    await s.post('/session', {});
    expect((await s.post('/session/messages', { text: 'Hello' })).status).toBe(200);
    await s.flush();
    expect(s.sessions.stats().running.root).toBe(1);
    s.runtime.stopped = false;
    await s.post('/session/end');
    await s.assistant.idle();
    expect(s.sessions.stats().running.root).toBe(1);
    s.runtime.stopped = true;
    s.assistant.sweep();
    await s.assistant.idle();
    expect(s.sessions.stats().running.root).toBe(0);
  });

  it('two first messages sent together start one agent, one slot, and deliver both messages', async () => {
    // Codex's reproduction: both messages saw no agent yet and each started a launch; the second
    // overwrote the first's handle and slot, and one slot leaked.
    const s = await setup();
    await s.post('/session', {});
    const [first, second] = await Promise.all([
      s.post('/session/messages', { text: 'One' }),
      s.post('/session/messages', { text: 'Two' }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    const agents = s.fake.agents.filter((a) => a.spec.kind === 'assistant');
    expect(agents).toHaveLength(1);
    expect(agents[0]?.spec.prompt).toMatch(/=== The owner's first message ===\nOne$/);
    expect(agents[0]?.sent).toEqual(['Two']);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 1 } });
    await s.post('/session/end');
    await s.flush();
    expect(s.sessions.stats().running.root).toBe(0);
  });

  it('a second first message waits for a launch that waits for a slot, and starts nothing itself', async () => {
    const s = await setup();
    const held = fill(s);
    await s.post('/session', {});
    const one = s.post('/session/messages', { text: 'One' });
    await vi.waitFor(() => expect(s.sessions.stats().waiting).toBe(1));
    const two = s.post('/session/messages', { text: 'Two' });
    await s.flush();
    // One launch is waiting for a slot: the second message adds no second wait.
    expect(s.sessions.stats().waiting).toBe(1);
    held[0]?.release();
    expect([(await one).status, (await two).status]).toEqual([200, 200]);
    const agents = s.fake.agents.filter((a) => a.spec.kind === 'assistant');
    expect(agents).toHaveLength(1);
    expect(agents[0]?.sent).toEqual(['Two']);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 3 } });
  });

  it('a second first message is refused when the launch it joined was ended', async () => {
    const s = await setup();
    const held = fill(s);
    await s.post('/session', {});
    const one = s.post('/session/messages', { text: 'One' });
    await vi.waitFor(() => expect(s.sessions.stats().waiting).toBe(1));
    const two = s.post('/session/messages', { text: 'Two' });
    await s.flush();
    await s.post('/session/end');
    await one;
    expect((await two).status).toBe(409);
    held[0]?.release();
    await s.flush();
    expect(s.fake.agents.filter((a) => a.spec.kind === 'assistant')).toHaveLength(0);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { root: 2 } });
  });
});
