import { PassThrough } from 'node:stream';
import type {
  AgentRoleKind,
  AgentVmSpec,
  ManagedAgentEvent,
  ManagedAgentSpec,
  ManagedCallbacks,
} from '@acp/core';
import type * as Sdk from '@anthropic-ai/claude-agent-sdk';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it, vi } from 'vitest';
import { buildOptions, CLAUDE_CODE_CAPABILITIES } from '../../src/managed/adapter.js';
import { GIT_DENY_RULES } from '../../src/managed/branch-guard.js';
import { createManagedClaudeCode, vmOf } from '../../src/managed/index.js';
import type { VmSpawner } from '../../src/managed/index.js';
import { SESSION_ID, assistant, fakeQuery, idle, init, result } from './fake-query.js';

/**
 * VM mode (ADR-0043) through a fake `query` and a fake spawner (synthetic; neither the real Agent
 * SDK nor `sbx` ever runs): every role gets the spawner and its config folder, never bypass mode
 * and no OS sandbox; an agent without a spawner never starts, on the host or anywhere.
 */

const realQuery = vi.hoisted(() => ({
  fn: (): never => {
    throw new Error('the real Agent SDK query() was called');
  },
}));
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const original = await importOriginal<typeof Sdk>();
  return { ...original, query: realQuery.fn };
});

const CWD = '/data/projects/p1/worktrees/run-1/agent-1';
const VM: AgentVmSpec = {
  vmName: 'acp-p-p1',
  agentRunId: 'agent-1',
  configDir: '/data/projects/p1/claude/agent-1',
};
const FULL_AUTO = {
  tempDir: '/data/tmp/run-1',
  denyRead: ['/home/owner/.ssh'],
  gitDirs: ['/data/repos/p1/.git'],
};
const FOLLOW_UP = { resumeSessionId: SESSION_ID };
const ALL_KINDS: readonly AgentRoleKind[] = [
  'lead',
  'planner',
  'reviewer',
  'worker',
  'tester',
  'assistant',
  'researcher',
];

function spec(kind: AgentRoleKind, extra: Partial<ManagedAgentSpec> = {}): ManagedAgentSpec {
  return {
    agentRunId: `agent-${kind}`,
    kind,
    cwd: CWD,
    prompt: 'Do the step',
    model: null,
    ...(kind === 'lead' || kind === 'planner' || kind === 'reviewer'
      ? { leadTools: () => Promise.resolve('ok') }
      : {}),
    ...extra,
  };
}

const callbacks: ManagedCallbacks = {
  requestPermission: () => Promise.resolve({ allow: false, message: 'no' }),
};

function fakeProcess(): SpawnedProcess {
  return {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    killed: false,
    exitCode: null,
    kill: () => true,
    on: () => undefined,
    once: () => undefined,
    off: () => undefined,
  };
}

function options(
  s: ManagedAgentSpec,
  spawner?: VmSpawner,
  env?: Readonly<Record<string, string>>,
): Sdk.Options {
  return buildOptions(s, callbacks, new AbortController(), env, undefined, spawner);
}

async function collect(events: AsyncIterable<ManagedAgentEvent>): Promise<ManagedAgentEvent[]> {
  const out: ManagedAgentEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

describe('vmOf', () => {
  it('returns the VM for every role, follow-ups included, and null without one', () => {
    for (const kind of ALL_KINDS) {
      expect(vmOf(spec(kind, { vm: VM }))).toEqual(VM);
      expect(vmOf(spec(kind))).toBeNull();
    }
    expect(vmOf(spec('lead', { vm: VM, followUp: FOLLOW_UP }))).toEqual(VM);
    expect(vmOf(spec('worker', { vm: VM, followUp: FOLLOW_UP }))).toEqual(VM);
    expect(vmOf(spec('worker', { vm: VM, rework: FOLLOW_UP }))).toEqual(VM);
  });
});

describe('SDK options of an agent in the project VM', () => {
  for (const kind of ALL_KINDS) {
    it(`${kind}: spawner, config folder, default mode, no bypass, no sandbox`, () => {
      const o = options(spec(kind, { vm: VM }), () => fakeProcess());
      expect(typeof o.spawnClaudeCodeProcess).toBe('function');
      expect(o.env?.CLAUDE_CONFIG_DIR).toBe(VM.configDir);
      expect(o.permissionMode).toBe('default');
      expect(o).not.toHaveProperty('allowDangerouslySkipPermissions');
      expect(o).not.toHaveProperty('sandbox');
      expect(typeof o.canUseTool).toBe('function');
    });

    it(`${kind}: the tools, MCP servers, hooks and deny rules are the host's`, () => {
      const host = options(spec(kind));
      const inVm = options(spec(kind, { vm: VM }), () => fakeProcess());
      expect(inVm.tools).toEqual(host.tools);
      expect(inVm.disallowedTools).toEqual(host.disallowedTools);
      expect(Object.keys(inVm.mcpServers ?? {})).toEqual(Object.keys(host.mcpServers ?? {}));
      expect(Object.keys(inVm.hooks ?? {})).toEqual(Object.keys(host.hooks ?? {}));
      expect(inVm.settingSources).toEqual([]);
      expect(inVm.strictMcpConfig).toBe(true);
    });
  }

  for (const kind of ['worker', 'tester'] as const) {
    it(`${kind}: the git-guard hook and the git deny rules stay`, () => {
      const o = options(spec(kind, { vm: VM }), () => fakeProcess());
      expect(o.hooks).toBeDefined();
      expect(o.disallowedTools).toEqual(expect.arrayContaining([...GIT_DENY_RULES]));
    });
  }

  it('a follow-up turn of a lead runs in the VM with its read-only tools', () => {
    const s = spec('lead', { vm: VM, followUp: FOLLOW_UP });
    const o = options(s, () => fakeProcess());
    expect(typeof o.spawnClaudeCodeProcess).toBe('function');
    expect(o.env?.CLAUDE_CONFIG_DIR).toBe(VM.configDir);
    expect(o.resume).toBe(FOLLOW_UP.resumeSessionId);
    expect(o.tools).toEqual(options(spec('lead', { followUp: FOLLOW_UP })).tools);
    expect(o.permissionMode).toBe('default');
  });

  it('a rework turn of a worker runs in the VM and resumes its session', () => {
    const o = options(spec('worker', { vm: VM, rework: FOLLOW_UP }), () => fakeProcess());
    expect(typeof o.spawnClaudeCodeProcess).toBe('function');
    expect(o.resume).toBe(FOLLOW_UP.resumeSessionId);
  });

  it('merges the caller env with CLAUDE_CONFIG_DIR, which wins', () => {
    const o = options(spec('worker', { vm: VM }), () => fakeProcess(), {
      PATH: '/bin',
      CLAUDE_CONFIG_DIR: '/host/.claude',
    });
    expect(o.env).toEqual({ PATH: '/bin', CLAUDE_CONFIG_DIR: VM.configDir });
  });

  it('spawnClaudeCodeProcess calls the spawner with the VM spec and the request', () => {
    const proc = fakeProcess();
    const spawner = vi.fn<VmSpawner>(() => proc);
    const o = options(spec('worker', { vm: VM }), spawner);
    const request: SpawnOptions = {
      command: 'claude',
      args: ['--print'],
      cwd: CWD,
      env: { A: 'b' },
      signal: new AbortController().signal,
    };
    const out = o.spawnClaudeCodeProcess?.(request);
    expect(spawner).toHaveBeenCalledTimes(1);
    expect(spawner).toHaveBeenCalledWith(VM, request);
    expect(out).toBe(proc);
  });

  it('an agent without a VM is the host agent: no spawner, no CLAUDE_CONFIG_DIR', () => {
    const o = options(spec('worker'), () => fakeProcess());
    expect(o.spawnClaudeCodeProcess).toBeUndefined();
    expect(o.env?.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it('building a VM agent without a spawner throws; nothing falls back to the host', () => {
    expect(() => options(spec('worker', { vm: VM }))).toThrow('No VM spawner');
  });
});

describe('Full auto and the tightened sandbox inside the VM', () => {
  for (const kind of ['worker', 'tester'] as const) {
    it(`${kind}: Full auto keeps auto mode, never bypass, no OS sandbox, no host TMPDIR`, () => {
      const host = options(spec(kind, { fullAuto: FULL_AUTO }));
      expect(host.sandbox).toBeDefined(); // the host agent is sandboxed, as before
      const o = options(spec(kind, { vm: VM, fullAuto: FULL_AUTO }), () => fakeProcess());
      expect(o.permissionMode).toBe('auto');
      expect(o).not.toHaveProperty('allowDangerouslySkipPermissions');
      expect(o).not.toHaveProperty('sandbox');
      expect(o.env?.CLAUDE_CONFIG_DIR).toBe(VM.configDir);
      expect(o.env).not.toHaveProperty('TMPDIR');
      expect(o.hooks).toBeDefined();
      expect(o.disallowedTools).toEqual(expect.arrayContaining([...GIT_DENY_RULES]));
    });
  }

  it('keeps the file-tool deny rules for the worktree git folder, .claude and the git dirs', () => {
    const o = options(spec('worker', { vm: VM, fullAuto: FULL_AUTO }), () => fakeProcess());
    expect(o.disallowedTools).toEqual(
      expect.arrayContaining([
        `Edit(//${CWD.slice(1)}/.git/**)`,
        `Edit(//${CWD.slice(1)}/.claude/**)`,
        'Edit(//data/repos/p1/.git/**)',
        'Read(//home/owner/.ssh/**)',
      ]),
    );
  });

  it('a tightened Full auto block (sandbox) stays in default mode, without the OS sandbox', () => {
    const o = options(spec('worker', { vm: VM, sandbox: FULL_AUTO }), () => fakeProcess());
    expect(o.permissionMode).toBe('default');
    expect(o).not.toHaveProperty('sandbox');
    expect(o).not.toHaveProperty('allowDangerouslySkipPermissions');
  });

  it('Full auto is never granted to a lead, planner, reviewer or follow-up in the VM', () => {
    for (const kind of ['lead', 'planner', 'reviewer'] as const) {
      const o = options(spec(kind, { vm: VM, fullAuto: FULL_AUTO }), () => fakeProcess());
      expect(o.permissionMode).toBe('default');
    }
    const f = options(spec('worker', { vm: VM, fullAuto: FULL_AUTO, followUp: FOLLOW_UP }), () =>
      fakeProcess(),
    );
    expect(f.permissionMode).toBe('default');
  });

  it('no role ever gets bypassPermissions in the VM', () => {
    for (const kind of ALL_KINDS) {
      for (const extra of [{}, { fullAuto: FULL_AUTO }, { sandbox: FULL_AUTO }]) {
        const o = options(spec(kind, { vm: VM, ...extra }), () => fakeProcess());
        expect(o.permissionMode).not.toBe('bypassPermissions');
        expect(o.allowDangerouslySkipPermissions).toBeUndefined();
      }
    }
  });
});

describe('a VM agent that cannot start', () => {
  for (const kind of ALL_KINDS) {
    it(`${kind} without a spawner never calls query and ends vm-unavailable`, async () => {
      const { query, calls } = fakeQuery(async function* (ctx) {
        await ctx.nextInput();
        yield await Promise.resolve({});
        await idle(ctx);
      });
      const events = await collect(
        createManagedClaudeCode({ query }).start(spec(kind, { vm: VM }), callbacks).events,
      );
      expect(calls).toHaveLength(0);
      expect(events).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        type: 'finished',
        outcome: 'error',
        failure: 'vm-unavailable',
      });
    });
  }

  it('without a spawner and without an injected query, the SDK query is never called', async () => {
    const events = await collect(
      createManagedClaudeCode().start(spec('worker', { vm: VM, fullAuto: FULL_AUTO }), callbacks)
        .events,
    );
    expect(events.at(-1)).toMatchObject({ outcome: 'error', failure: 'vm-unavailable' });
  });

  it('a follow-up without a spawner is refused the same way', async () => {
    const { query, calls } = fakeQuery(async function* (ctx) {
      await idle(ctx);
      yield await Promise.resolve({});
    });
    const events = await collect(
      createManagedClaudeCode({ query }).start(
        spec('lead', { vm: VM, followUp: FOLLOW_UP }),
        callbacks,
      ).events,
    );
    expect(calls).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ outcome: 'error', failure: 'vm-unavailable' });
  });

  it('send and abort on a refused agent do not throw out of the handle', async () => {
    const { query } = fakeQuery(async function* (ctx) {
      await idle(ctx);
      yield await Promise.resolve({});
    });
    const handle = createManagedClaudeCode({ query }).start(spec('worker', { vm: VM }), callbacks);
    await collect(handle.events);
    await expect(handle.send('more')).rejects.toMatchObject({ code: 'managed_agent_ended' });
    expect(() => handle.abort()).not.toThrow();
  });

  it('with a spawner but a query that throws before the session starts ends vm-unavailable', async () => {
    const { query, calls } = fakeQuery(async function* () {
      yield await Promise.reject(new Error('sbx exec failed'));
    });
    const events = await collect(
      createManagedClaudeCode({ query, vmSpawner: () => fakeProcess() }).start(
        spec('worker', { vm: VM }),
        callbacks,
      ).events,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.options.spawnClaudeCodeProcess).toBeDefined();
    expect(events.at(-1)).toMatchObject({
      type: 'finished',
      outcome: 'error',
      failure: 'vm-unavailable',
    });
  });

  it('a failure after the session started is an ordinary error, not vm-unavailable', async () => {
    const { query } = fakeQuery(async function* () {
      yield await Promise.resolve(init());
      throw new Error('connection reset');
    });
    const events = await collect(
      createManagedClaudeCode({ query, vmSpawner: () => fakeProcess() }).start(
        spec('worker', { vm: VM }),
        callbacks,
      ).events,
    );
    const end = events.at(-1);
    expect(end).toMatchObject({ type: 'finished', outcome: 'error' });
    expect(end).not.toHaveProperty('failure');
  });

  it('a rework turn tries a new session once, and that failure is vm-unavailable', async () => {
    const { query, calls } = fakeQuery(async function* () {
      yield await Promise.reject(new Error('sbx exec failed'));
    });
    const events = await collect(
      createManagedClaudeCode({ query, vmSpawner: () => fakeProcess() }).start(
        spec('worker', { vm: VM, rework: FOLLOW_UP }),
        callbacks,
      ).events,
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.options.resume).toBe(FOLLOW_UP.resumeSessionId);
    expect(calls[1]?.options.resume).toBeUndefined();
    // The new session is still in the VM.
    expect(calls[1]?.options.spawnClaudeCodeProcess).toBeDefined();
    expect(calls[1]?.options.env?.CLAUDE_CONFIG_DIR).toBe(VM.configDir);
    expect(events.at(-1)).toMatchObject({ outcome: 'error', failure: 'vm-unavailable' });
  });
});

describe('a VM agent that runs', () => {
  it('works through the spawner and ends normally', async () => {
    const { query, calls } = fakeQuery(async function* (ctx) {
      await ctx.nextInput();
      yield init();
      yield assistant('m1', [{ type: 'text', text: 'hi' }]);
      yield result();
      await idle(ctx);
    });
    const spawner = vi.fn<VmSpawner>(() => fakeProcess());
    const events = await collect(
      createManagedClaudeCode({ query, vmSpawner: spawner }).start(
        spec('worker', { vm: VM }),
        callbacks,
      ).events,
    );
    expect(calls).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'finished', outcome: 'success' });
    // The fake query never spawns; the spawner is only wired into the options.
    expect(calls[0]?.options.spawnClaudeCodeProcess).toBeDefined();
    expect(spawner).not.toHaveBeenCalled();
  });

  it('Full auto in the VM still fails closed when the session is not in auto mode', async () => {
    const { query } = fakeQuery(async function* (ctx) {
      await ctx.nextInput();
      yield { ...(init() as object), permissionMode: 'default' };
      yield assistant('m1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]);
      yield result();
      await idle(ctx);
    });
    const events = await collect(
      createManagedClaudeCode({ query, vmSpawner: () => fakeProcess() }).start(
        spec('worker', { vm: VM, fullAuto: FULL_AUTO }),
        callbacks,
      ).events,
    );
    expect(events.at(-1)).toMatchObject({
      outcome: 'error',
      failure: 'auto-mode-unavailable',
    });
    expect(events.some((e) => e.type === 'activity')).toBe(false);
  });

  it('Full auto in the VM runs when the session is in auto mode', async () => {
    const { query, calls } = fakeQuery(async function* (ctx) {
      await ctx.nextInput();
      yield { ...(init() as object), permissionMode: 'auto' };
      yield result();
      await idle(ctx);
    });
    const events = await collect(
      createManagedClaudeCode({ query, vmSpawner: () => fakeProcess() }).start(
        spec('worker', { vm: VM, fullAuto: FULL_AUTO }),
        callbacks,
      ).events,
    );
    expect(calls[0]?.options.permissionMode).toBe('auto');
    expect(events.at(-1)).toMatchObject({ type: 'finished', outcome: 'success' });
  });
});

describe('capabilities', () => {
  it('the Claude Code adapter declares projectVm', () => {
    expect(CLAUDE_CODE_CAPABILITIES.projectVm).toBe(true);
    expect(createManagedClaudeCode().capabilities.projectVm).toBe(true);
  });
});
