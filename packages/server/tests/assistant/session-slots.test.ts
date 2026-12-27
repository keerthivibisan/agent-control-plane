import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssistantVm } from '../../src/assistant/index.js';
import { createSessionScheduler } from '../../src/control/session-scheduler.js';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import { setupAssistant } from './helpers.js';

/*
 * ADR-0044 §8 step 3: the project assistant's chat takes a session slot from its first message
 * until it ends, behind the same scheduler as the run's agents. Fake adapter and fake VM runtime.
 */

let current: Awaited<ReturnType<typeof setupAssistant>> | undefined;
afterEach(() => {
  current?.assistant.close();
  current = undefined;
});

async function setup(options: { vm?: boolean } = {}) {
  const sessions = createSessionScheduler();
  const runtime = fakeVmRuntime();
  let dir = '';
  const vm: AssistantVm = {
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
  const s = await setupAssistant({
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
  return ['a', 'b', 'c'].map((key) => s.sessions.acquire({ class: 'agent', key }).slot);
}

describe('the assistant and the session cap', () => {
  it('a chat holds one slot from its first message until it ends', async () => {
    const s = await setup();
    expect((await s.post('/session', {})).status).toBe(201);
    expect(s.sessions.stats().running.agent).toBe(0);
    expect((await s.post('/session/messages', { text: 'Hello' })).status).toBe(200);
    expect(s.sessions.stats().running.agent).toBe(1);
    expect((await s.post('/session/end')).status).toBeLessThan(300);
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { agent: 0 } });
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
    expect(s.sessions.stats()).toMatchObject({ waiting: 0, running: { agent: 3 } });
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
    expect(s.sessions.stats().running.agent).toBe(2);
  });

  it('a VM chat whose stop is not confirmed keeps its slot until a sweep confirms it', async () => {
    const s = await setup({ vm: true });
    await s.post('/session', {});
    expect((await s.post('/session/messages', { text: 'Hello' })).status).toBe(200);
    await s.flush();
    expect(s.sessions.stats().running.agent).toBe(1);
    s.runtime.stopped = false;
    await s.post('/session/end');
    await s.assistant.idle();
    expect(s.sessions.stats().running.agent).toBe(1);
    s.runtime.stopped = true;
    s.assistant.sweep();
    await s.assistant.idle();
    expect(s.sessions.stats().running.agent).toBe(0);
  });
});
