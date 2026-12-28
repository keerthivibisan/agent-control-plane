import { EventEmitter } from 'node:events';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, SpawnOptions as NodeSpawnOptions } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  sbxAgentExecArgv,
  sbxAgentPrepareArgv,
  sbxAgentStopArgv,
  VM_AGENT_NOTHING_ALIVE,
  VM_AGENT_PREPARE_SCRIPT,
  VM_AGENT_READY_MARKER,
  type AgentVmSpec,
} from '@acp/core';
import type { VmSpawner } from '@acp/adapter-claude-code';
import { createVmAgentRuntime, type VmAgentRuntimeDeps } from '../../src/vm/agent-runtime.js';
import {
  STOP_UNCONFIRMED_REASON,
  type ProjectVmService,
  type VmExecLock,
} from '../../src/vm/types.js';
import {
  BALANCED_RULES,
  DENY_ALL_RULES,
  PROJECT,
  T0,
  anyFunction,
  setupVm,
  tempFolder,
  type VmHarness,
} from './fakes.js';
import { policyOf, setupVmWithPolicy } from './policy-fixture.js';
import { POLICY_FAILED_PREFIX } from '../../src/vm/policy-enforcer.js';
import { policySha256 } from '@acp/db';
import { DEFAULT_PROJECT_POLICY } from '@acp/core';

/*
 * ADR-0043 (proposed) phase 2b: the VM agent runtime over the real project VM service, a scripted
 * sbx client and a fake process spawner. Synthetic data only: no real `sbx`, `docker` or `claude`.
 */

const HOST_ENV = {
  PATH: '/usr/bin',
  HOME: '/Users/someone',
  ANTHROPIC_API_KEY: 'sk-host-secret',
  ANTHROPIC_AUTH_TOKEN: 'host-auth-secret',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth-host-secret',
  AWS_SECRET_ACCESS_KEY: 'aws-host-secret',
  GITHUB_TOKEN: 'gh-host-secret',
  ACP_HOOK_TOKEN: 'acp-host-secret',
  GIT_DIR: '/somewhere/.git',
};
/** The turn nonce every test runtime makes; a turn's VM identity is `<agent run id>-<nonce>`. */
const NONCE = '0123456789abcdef';
const SECRET_VALUES = Object.values(HOST_ENV).filter((v) => v.endsWith('secret'));

interface SpawnCall {
  file: string;
  args: string[];
  options: NodeSpawnOptions;
  child: FakeChild;
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly signals: string[] = [];
  kill(signal: string): boolean {
    this.signals.push(signal);
    this.killed = true;
    return true;
  }
  /** The process ends by itself with an exit status. */
  finish(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
  /** The process ends by a signal. */
  die(signal: NodeJS.Signals): void {
    this.signalCode = signal;
    this.emit('exit', null, signal);
    this.emit('close', null, signal);
  }
}

type Kind = 'exec' | 'stop' | 'prepare';
const kindOf = (args: readonly string[]): Kind =>
  args.includes('acp-stop') ? 'stop' : args.includes('acp-prepare') ? 'prepare' : 'exec';

interface Rig {
  h: VmHarness;
  runtime: ReturnType<typeof createVmAgentRuntime>;
  calls: SpawnCall[];
  /** The exit status of the next stop and prepare commands; default 0. */
  exit: { stop: number; prepare: number };
  /** Makes the spawner throw, and makes quiet commands never finish. */
  spawnThrows: { on: boolean };
  /** An agent's client that does not (yet) write the start script's line. */
  quietStart: { on: boolean };
  hang: { quiet: boolean };
  /** What a successful prepare command leaves in the project folder (default: the folder). */
  prepared: { effect: (configDir: string) => void };
  /** Every wait the runtime asked for, and a way to let the waiting ones go on. */
  sleeps: { ms: number; release: () => void }[];
  workspace: string;
  vm: AgentVmSpec;
  logs: VmHarness['logs'];
  ofKind(kind: Kind): SpawnCall[];
}

function rig(
  options: {
    vmStatus?: 'running' | 'stopped';
    env?: Record<string, string | undefined>;
    deps?: Partial<VmAgentRuntimeDeps>;
    gateSleep?: boolean;
    /** The VM service has a policy enforcer over a deny-all global policy (ADR-0043 §7). */
    policy?: boolean;
  } = {},
): Rig {
  const h: VmHarness = options.policy === true ? setupVmWithPolicy() : setupVm();
  const folder = join(h.projectsDir, PROJECT);
  mkdirSync(folder, { recursive: true });
  const workspace = realpathSync(folder);
  const name = h.nameOf(PROJECT);
  h.repo.insert({ projectId: PROJECT, name, memoryMiB: 3072, workspace });
  h.sbx.add(name, options.vmStatus ?? 'running', [workspace]);

  const calls: SpawnCall[] = [];
  const exit = { stop: 0, prepare: 0 };
  const spawnThrows = { on: false };
  const quietStart = { on: false };
  const hang = { quiet: false };
  const sleeps: Rig['sleeps'] = [];
  const prepared: Rig['prepared'] = {
    effect: (dir) => mkdirSync(dir, { recursive: true }),
  };
  const spawn: VmAgentRuntimeDeps['spawn'] = (file, args, spawnOptions) => {
    if (spawnThrows.on) throw new Error('spawn exploded');
    const child = new FakeChild();
    calls.push({ file, args, options: spawnOptions, child });
    const kind = kindOf(args);
    // The start script's line on stderr once it runs in the VM: the gateway's lock ends there.
    if (kind === 'exec' && !quietStart.on) {
      setImmediate(() => child.stderr.write(`${VM_AGENT_READY_MARKER}\n`));
    }
    if (kind !== 'exec' && !hang.quiet) {
      // What the prepare script does in the VM: the config folder appears in the shared folder.
      if (kind === 'prepare' && exit.prepare === 0) prepared.effect(args.at(-1) ?? '');
      setImmediate(() => child.finish(exit[kind]));
    }
    return child as unknown as ChildProcess;
  };
  const runtime = createVmAgentRuntime({
    service: h.service,
    repo: h.repo,
    spawn,
    env: options.env ?? HOST_ENV,
    logger: { log: (level, message, fields = {}) => void h.logs.push({ level, message, fields }) },
    graceMs: 5000,
    nonce: () => NONCE,
    sleep: (ms) =>
      options.gateSleep === false
        ? Promise.resolve()
        : new Promise<void>((resolve) => sleeps.push({ ms, release: resolve })),
    ...options.deps,
  });
  return {
    h,
    runtime,
    calls,
    exit,
    spawnThrows,
    quietStart,
    hang,
    prepared,
    sleeps,
    workspace,
    vm: {
      vmName: name,
      agentRunId: `run-1-${NONCE}`,
      configDir: join(workspace, 'claude', 'run-1'),
    },
    logs: h.logs,
    ofKind: (kind) => calls.filter((c) => kindOf(c.args) === kind),
  };
}

/**
 * The rig with its turn prepared (ADR-0043 §6: only a turn prepared in the VM's current generation
 * is launched). The prepare command and what it logged are then forgotten, so a test sees only
 * what it does itself.
 */
async function prepared(r: Rig): Promise<Rig> {
  const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
  if (!result.ok) throw new Error(`prepare failed: ${result.reason}`);
  result.release();
  r.calls.length = 0;
  r.h.sbx.calls.length = 0;
  r.logs.length = 0;
  return r;
}

/** Lets the runtime's pending promises and `setImmediate` callbacks run. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

function request(r: Rig, over: Partial<Parameters<VmSpawner>[1]> = {}): Parameters<VmSpawner>[1] {
  return {
    command: '/host/bin/claude',
    args: ['--output-format', 'stream-json', '--verbose'],
    cwd: join(r.workspace, 'repo'),
    env: { CLAUDE_CONFIG_DIR: r.vm.configDir },
    signal: new AbortController().signal,
    ...over,
  };
}

/** A process that failed at once: its first `error` event. */
function errorOf(proc: ReturnType<VmSpawner>): Promise<Error> {
  return new Promise((resolve) => proc.once('error', resolve));
}

describe('prepare', () => {
  it('runs the prepare script with the exact argv and returns the VM spec', async () => {
    const r = rig();
    const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    // No enforcer in this rig: nothing was applied, so no policy hash is claimed.
    expect(result).toEqual({ ok: true, vm: r.vm, release: anyFunction, policySha256: null });
    expect(r.calls).toHaveLength(1);
    const call = r.calls[0];
    expect(call?.file).toBe('sbx');
    expect(call?.args).toEqual(
      sbxAgentPrepareArgv({ name: r.vm.vmName, configDir: r.vm.configDir }),
    );
    expect(call?.args.at(-1)).toBe(join(r.workspace, 'claude', 'run-1'));
    expect(call?.options.shell).toBe(false);
    expect(call?.options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });

  it('applies the project’s policy first and returns the hash of what the VM’s rules match', async () => {
    const r = rig({ policy: true });
    const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    expect(result).toEqual({
      ok: true,
      vm: r.vm,
      release: anyFunction,
      policySha256: policySha256(DEFAULT_PROJECT_POLICY),
    });
    const order = r.h.sbx.calls.filter((c) => c.startsWith('policy-'));
    expect(order[0]).toBe(`policy-ls ${r.vm.vmName}`);
    expect(order.length).toBe(1 + DEFAULT_PROJECT_POLICY.egress.allowHosts.length);
    expect(r.calls).toHaveLength(1);
    if (result.ok) result.release();
  });

  it('does not prepare the agent’s folder when the policy cannot be applied (deny-all)', async () => {
    const r = rig({ policy: true });
    r.h.sbx.fail.policyAllow = 'timeout';
    const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason.startsWith(POLICY_FAILED_PREFIX)).toBe(true);
    // No script ran in the VM for this agent.
    expect(r.calls).toHaveLength(0);
  });

  it('prepares the agent when the policy is not enforced, with no hash', async () => {
    const r = rig({ policy: true });
    r.h.sbx.globalRules = BALANCED_RULES.map((rule) => ({ ...rule }));
    const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    expect(result).toMatchObject({ ok: true, policySha256: null });
    expect(r.calls).toHaveLength(1);
    if (result.ok) result.release();
  });

  it('starts a stopped VM first, through the service', async () => {
    const r = rig({ vmStatus: 'stopped' });
    const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    expect(result.ok).toBe(true);
    expect(r.h.sbx.calls).toContain(`start ${r.vm.vmName}`);
    expect(r.calls).toHaveLength(1);
  });

  it('keeps every token out of the sbx client environment', async () => {
    const r = rig();
    await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    const env = r.calls[0]?.options.env ?? {};
    expect(env.PATH).toBe('/usr/bin');
    for (const name of [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'GITHUB_TOKEN',
      'ACP_HOOK_TOKEN',
      'GIT_DIR',
    ]) {
      expect(env, name).not.toHaveProperty(name);
    }
  });

  it('fails closed when the project has no VM', async () => {
    const r = rig();
    r.h.repo.remove(PROJECT);
    expect(await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' })).toEqual({
      ok: false,
      reason: 'This project has no VM; create one first.',
    });
    expect(r.calls).toEqual([]);
  });

  it('fails closed with the service sentence when the VM cannot be made ready', async () => {
    const r = rig({ vmStatus: 'stopped' });
    r.h.sbx.fail.start = 'timeout';
    const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    expect(result).toEqual({
      ok: false,
      reason: 'The VM could not be started. Docker Sandboxes (sbx) did not answer in time.',
    });
    expect(r.calls).toEqual([]);
  });

  it('fails closed when ensureRunning itself throws', async () => {
    const r = rig();
    const service: ProjectVmService & VmExecLock = {
      ...r.h.service,
      ensureRunning: () => Promise.reject(new Error('bug')),
    };
    const runtime = createVmAgentRuntime({
      service,
      repo: r.h.repo,
      spawn: () => {
        throw new Error('must not spawn');
      },
    });
    const result = await runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    expect(result).toEqual({
      ok: false,
      reason: "The agent's folder in the VM could not be prepared.",
    });
  });

  it('fails closed with a fixed sentence when the prepare command fails', async () => {
    const r = rig();
    r.exit.prepare = 1;
    expect(await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' })).toEqual({
      ok: false,
      reason: "The agent's folder in the VM could not be prepared.",
    });
    expect(r.logs.some((l) => l.message === 'vm agent: prepare failed')).toBe(true);
    expect(JSON.stringify(r.logs)).not.toContain(r.workspace);
  });

  it('fails closed when sbx cannot be started or does not answer in time', async () => {
    const thrown = rig();
    thrown.spawnThrows.on = true;
    expect((await thrown.runtime.prepare({ projectId: PROJECT, agentRunId: 'x' })).ok).toBe(false);

    const slow = rig({ deps: { timeoutMs: 5 } });
    slow.hang.quiet = true;
    const result = await slow.runtime.prepare({ projectId: PROJECT, agentRunId: 'x' });
    expect(result).toEqual({
      ok: false,
      reason: "The agent's folder in the VM could not be prepared.",
    });
    expect(slow.calls[0]?.child.signals).toContain('SIGKILL');
  });

  it('refuses an agent run id that is not safe for a file name, before anything runs', async () => {
    const r = rig();
    for (const id of ['', 'a/b', '../x', 'a b', 'a'.repeat(101), 'a\nb', 'a;b']) {
      const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: id });
      expect(result, JSON.stringify(id)).toEqual({
        ok: false,
        reason: 'This agent run id cannot be used in a VM.',
      });
    }
    expect(r.calls).toEqual([]);
    expect(r.h.sbx.calls).toEqual([]);
  });

  it('never echoes sbx output: the reasons are fixed sentences', async () => {
    const r = rig();
    r.exit.prepare = 2;
    const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    expect(result).toEqual({
      ok: false,
      reason: "The agent's folder in the VM could not be prepared.",
    });
    // Whatever `sbx` printed would arrive on the child's streams; the runtime asks for none.
    expect(r.calls[0]?.options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });
});

describe('spawn: argv and environment', () => {
  it('runs claude through the fixed start script, with the exact argv', async () => {
    const r = await prepared(rig());
    const proc = r.runtime.spawn(r.vm, request(r));
    await settle();
    // The SDK's streams reach the client once the gateway launched it (ADR-0043 §6).
    const sent: string[] = [];
    r.calls[0]?.child.stdin.on('data', (c: Buffer) => sent.push(String(c)));
    const got: string[] = [];
    proc.stdout.on('data', (c: Buffer) => got.push(String(c)));
    proc.stdin.write('to-agent');
    r.calls[0]?.child.stdout.write('from-agent');
    await settle();
    expect(sent.join('')).toBe('to-agent');
    expect(got.join('')).toBe('from-agent');
    const call = r.calls[0];
    expect(call?.file).toBe('sbx');
    expect(call?.args).toEqual(
      sbxAgentExecArgv({
        name: r.vm.vmName,
        cwd: join(r.workspace, 'repo'),
        agentRunId: r.vm.agentRunId,
        envNames: ['CLAUDE_CONFIG_DIR'],
        args: ['--output-format', 'stream-json', '--verbose'],
      }),
    );
    expect(call?.args).not.toContain('/host/bin/claude');
    expect(call?.args.slice(-4)).toEqual(['claude', '--output-format', 'stream-json', '--verbose']);
    expect(call?.options.shell).toBe(false);
    expect(call?.options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(call?.options.detached).toBe(process.platform !== 'win32');
  });

  it('passes only allowlisted names with -e, and no value is in argv', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(
      r.vm,
      request(r, {
        env: {
          CLAUDE_CONFIG_DIR: r.vm.configDir,
          CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
          CLAUDE_AGENT_SDK_VERSION: '9.9.9',
          CLAUDE_CODE_INSIDE: join(r.workspace, 'repo', 'a.txt'),
          // None of these may pass:
          PATH: '/usr/bin',
          HOME: '/Users/someone',
          ANTHROPIC_API_KEY: 'sk-request-secret',
          ANTHROPIC_BASE_URL: 'https://elsewhere.example',
          CLAUDE_CODE_OAUTH_TOKEN: 'oauth-request-secret',
          CLAUDE_CODE_API_KEY_HELPER: 'helper',
          CLAUDE_CODE_USE_BEDROCK: '1',
          CLAUDE_CODE_OUTSIDE: '/etc/passwd',
          CLAUDE_CODE_SIBLING: `${r.workspace}-evil/x`,
          CLAUDE_CODE_NEWLINE: 'a\nb',
          CLAUDE_CODE_UNDEFINED: undefined,
          GITHUB_TOKEN: 'gh-request-secret',
          ACP_HOOK_TOKEN: 'acp-request-secret',
        },
      }),
    );
    await settle();
    const args = r.calls[0]?.args ?? [];
    const names: string[] = [];
    args.forEach((a, i) => {
      if (args[i - 1] === '-e') names.push(a);
    });
    expect(names.sort()).toEqual([
      'CLAUDE_AGENT_SDK_VERSION',
      'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_CODE_INSIDE',
      'CLAUDE_CONFIG_DIR',
    ]);
    const joined = args.join('\n');
    for (const value of ['sdk-ts', '9.9.9', 'sk-request-secret', 'oauth-request-secret']) {
      expect(joined).not.toContain(value);
    }
    // The paths of the folders are in argv only as `-w` and the config dir is not.
    expect(args.filter((a) => a === r.vm.configDir)).toEqual([]);
  });

  it('puts the values only in the sbx client environment, without any token', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(
      r.vm,
      request(r, {
        env: {
          CLAUDE_CONFIG_DIR: r.vm.configDir,
          CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
          ANTHROPIC_API_KEY: 'sk-request-secret',
          CLAUDE_CODE_OAUTH_TOKEN: 'oauth-request-secret',
        },
      }),
    );
    await settle();
    const env = r.calls[0]?.options.env ?? {};
    expect(env.CLAUDE_CONFIG_DIR).toBe(r.vm.configDir);
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBe('sdk-ts');
    expect(env.PATH).toBe('/usr/bin');
    for (const name of [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'GITHUB_TOKEN',
      'ACP_HOOK_TOKEN',
      'GIT_DIR',
    ]) {
      expect(env, name).not.toHaveProperty(name);
    }
    const values = Object.values(env);
    for (const secret of [...SECRET_VALUES, 'sk-request-secret', 'oauth-request-secret']) {
      expect(values).not.toContain(secret);
    }
  });

  it('uses the agent’s own config folder when the request has none', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r, { env: {} }));
    await settle();
    expect(r.calls[0]?.options.env?.CLAUDE_CONFIG_DIR).toBe(r.vm.configDir);
    expect(r.calls[0]?.args).toContain('CLAUDE_CONFIG_DIR');
  });

  it('refuses a CLAUDE_CONFIG_DIR that is not the agent’s own', async () => {
    const r = await prepared(rig());
    for (const dir of [
      join(r.workspace, 'claude', 'run-2'),
      join(r.workspace, 'claude'),
      '/root/.claude',
      '',
      `${r.vm.configDir}/`,
    ]) {
      const proc = r.runtime.spawn(r.vm, request(r, { env: { CLAUDE_CONFIG_DIR: dir } }));
      await settle();
      const error = await errorOf(proc);
      expect(error.message, dir).toBe('The agent asked for a config folder other than its own.');
    }
    expect(r.calls).toEqual([]);
  });

  it('refuses a VM spec whose config folder is not the one prepare makes', async () => {
    const r = await prepared(rig());
    for (const configDir of [
      join(r.workspace, 'claude', 'other'),
      join(r.workspace, 'elsewhere', 'run-1'),
      '/root/.claude',
    ]) {
      const proc = r.runtime.spawn({ ...r.vm, configDir }, request(r, { env: {} }));
      await settle();
      expect((await errorOf(proc)).message).toBe(
        "The agent's config folder is not the one the app made for it in the VM.",
      );
    }
    expect(r.calls).toEqual([]);
  });

  it('refuses a VM the app has no record of, and a bad agent run id', async () => {
    const r = await prepared(rig());
    const unknown = r.runtime.spawn({ ...r.vm, vmName: 'acp-p-other' }, request(r));
    await settle();
    expect((await errorOf(unknown)).message).toBe("This project's VM is not known to the app.");
    const badId = r.runtime.spawn({ ...r.vm, agentRunId: 'a;b' }, request(r));
    await settle();
    expect((await errorOf(badId)).message).toBe('This agent run id cannot be used in a VM.');
    expect(r.calls).toEqual([]);
  });
});

describe('spawn: refusals answer with a process that fails at once', () => {
  it('refuses a cwd outside the VM workspace', async () => {
    const r = await prepared(rig());
    const outside = [
      '/tmp',
      '/',
      `${r.workspace}-evil`,
      join(r.workspace, '..'),
      `${r.workspace}/../escape`,
      'relative/dir',
    ];
    for (const cwd of outside) {
      const proc = r.runtime.spawn(r.vm, request(r, { cwd }));
      await settle();
      const error = await errorOf(proc);
      expect(error.message, cwd).toBe("The agent's folder is outside the project's VM folder.");
    }
    expect(r.calls).toEqual([]);
  });

  it('refuses a missing cwd', async () => {
    const r = await prepared(rig());
    const noCwd = request(r);
    delete noCwd.cwd;
    const proc = r.runtime.spawn(r.vm, noCwd);
    await settle();
    expect((await errorOf(proc)).message).toContain('outside');
    expect(r.calls).toEqual([]);
  });

  it('accepts the workspace itself and a deep path inside it', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r, { cwd: r.workspace }));
    await settle();
    r.runtime.spawn(r.vm, request(r, { cwd: join(r.workspace, 'a', 'b', 'c') }));
    await settle();
    expect(r.ofKind('exec')).toHaveLength(2);
  });

  it('returns streams that are ended, never throws, and has nothing to kill', async () => {
    const r = await prepared(rig());
    const proc = r.runtime.spawn(r.vm, request(r, { cwd: '/tmp' }));
    await settle();
    const failed = errorOf(proc);
    expect(proc.killed).toBe(false);
    expect(proc.exitCode).toBeNull();
    expect(proc.kill('SIGTERM')).toBe(false);
    const ended = new Promise<void>((resolve) => proc.stdout.once('end', resolve));
    proc.stdout.resume();
    await ended;
    proc.stdin.write('ignored\n');
    expect((await failed).message).toContain('outside');
    await settle();
    expect(r.calls).toEqual([]);
  });

  it('refuses a cwd sbx would misread (a colon)', async () => {
    const r = await prepared(rig());
    const proc = r.runtime.spawn(r.vm, request(r, { cwd: join(r.workspace, 'a:b') }));
    await settle();
    expect((await errorOf(proc)).message).toBe(
      'The agent cannot be started in the VM with these arguments.',
    );
    expect(r.calls).toEqual([]);
  });

  it('refuses arguments the argv builder refuses (a NUL, too many)', async () => {
    const r = await prepared(rig());
    for (const args of [['a\0b'], Array.from({ length: 513 }, () => 'x')]) {
      const proc = r.runtime.spawn(r.vm, request(r, { args }));
      await settle();
      expect((await errorOf(proc)).message).toBe(
        'The agent cannot be started in the VM with these arguments.',
      );
    }
    expect(r.calls).toEqual([]);
  });

  it('refuses when the sbx client cannot be started', async () => {
    const r = await prepared(rig());
    r.spawnThrows.on = true;
    const proc = r.runtime.spawn(r.vm, request(r));
    await settle();
    expect((await errorOf(proc)).message).toBe('The VM client could not be started.');
  });

  it('logs the reason of a refusal and never a path or a value', async () => {
    const r = await prepared(rig());
    const proc = r.runtime.spawn(r.vm, request(r, { cwd: '/tmp/secret-place' }));
    await settle();
    await errorOf(proc);
    const text = JSON.stringify(r.logs);
    expect(text).toContain('vm agent: spawn refused');
    expect(text).not.toContain('secret-place');
    expect(text).not.toContain(r.workspace);
  });
});

describe('abort, kill and stop', () => {
  const stopSignals = (r: Rig): string[] => r.ofKind('stop').map((c) => c.args.at(-1) ?? '');

  /** Lets the first sleep (the grace period) be asked for, then lets it go on. */
  async function graceThenKill(r: Rig): Promise<void> {
    await settle();
    expect(r.sleeps).toHaveLength(1);
    expect(r.sleeps[0]?.ms).toBe(5000);
    r.sleeps[0]?.release();
    await settle();
  }

  it('on abort: leaves the client alone, sends TERM, and sends KILL only after the grace period', async () => {
    const r = await prepared(rig());
    const abort = new AbortController();
    r.runtime.spawn(r.vm, request(r, { signal: abort.signal }));
    await settle();
    const child = r.calls[0]?.child;
    abort.abort();
    await settle();
    // The client's exit is the proof that the agent is gone, so it is not killed first.
    expect(child?.signals).toEqual([]);
    expect(stopSignals(r)).toEqual(['TERM']);
    expect(r.ofKind('stop')[0]?.args).toEqual(
      sbxAgentStopArgv({ name: r.vm.vmName, agentRunId: r.vm.agentRunId, signal: 'TERM' }),
    );
    // Still in the grace period: no KILL yet.
    expect(r.sleeps).toHaveLength(1);
    await graceThenKill(r);
    expect(stopSignals(r)).toEqual(['TERM', 'KILL']);
    expect(r.ofKind('stop')[1]?.args).toEqual(
      sbxAgentStopArgv({ name: r.vm.vmName, agentRunId: r.vm.agentRunId, signal: 'KILL' }),
    );
    for (const call of r.ofKind('stop')) {
      expect(call.options.shell).toBe(false);
      expect(call.options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    }
  });

  it('stops at once when the signal was already aborted', async () => {
    const r = await prepared(rig());
    const abort = new AbortController();
    abort.abort();
    r.runtime.spawn(r.vm, request(r, { signal: abort.signal }));
    await settle();
    await settle();
    expect(stopSignals(r)).toEqual(['TERM']);
    expect(r.calls[0]?.child.signals).toEqual([]);
  });

  it('on kill(): asks the VM to end the agent (TERM, then KILL after the grace period)', async () => {
    const r = await prepared(rig());
    const proc = r.runtime.spawn(r.vm, request(r));
    await settle();
    expect(proc.kill('SIGTERM')).toBe(true);
    expect(r.calls[0]?.child.signals).toEqual([]);
    await graceThenKill(r);
    expect(stopSignals(r)).toEqual(['TERM', 'KILL']);
  });

  it('treats kill(SIGKILL) like any kill: the VM ends the agent, TERM then KILL', async () => {
    const r = await prepared(rig());
    const proc = r.runtime.spawn(r.vm, request(r));
    await settle();
    proc.kill('SIGKILL');
    expect(r.calls[0]?.child.signals).toEqual([]);
    await graceThenKill(r);
    expect(stopSignals(r)).toEqual(['TERM', 'KILL']);
  });

  it('stops once however many times it is killed and aborted', async () => {
    const r = await prepared(rig());
    const abort = new AbortController();
    const proc = r.runtime.spawn(r.vm, request(r, { signal: abort.signal }));
    await settle();
    proc.kill('SIGTERM');
    proc.kill('SIGKILL');
    abort.abort();
    await graceThenKill(r);
    expect(stopSignals(r)).toEqual(['TERM', 'KILL']);
  });

  it('does not stop an agent that finished by itself', async () => {
    const r = await prepared(rig());
    const abort = new AbortController();
    const proc = r.runtime.spawn(r.vm, request(r, { signal: abort.signal }));
    await settle();
    r.calls[0]?.child.finish(0);
    expect(proc.exitCode).toBe(0);
    abort.abort();
    proc.kill('SIGTERM');
    await settle();
    expect(r.ofKind('stop')).toEqual([]);
    expect(r.calls[0]?.child.signals).toEqual([]);
  });

  it('stops an agent whose client was killed by a signal it did not send', async () => {
    const r = await prepared(rig());
    const abort = new AbortController();
    r.runtime.spawn(r.vm, request(r, { signal: abort.signal }));
    await settle();
    r.calls[0]?.child.die('SIGHUP');
    abort.abort();
    await settle();
    expect(stopSignals(r)).toEqual(['TERM']);
  });

  it('does not let an earlier spawn’s late stop end a later spawn of the same turn', async () => {
    const r = await prepared(rig());
    const first = new AbortController();
    r.runtime.spawn(r.vm, request(r, { signal: first.signal }));
    await settle();
    r.runtime.spawn(r.vm, request(r));
    await settle();
    first.abort();
    await settle();
    expect(r.ofKind('stop')).toEqual([]);
    expect(r.ofKind('exec')[0]?.child.signals).toEqual([]);
    expect(r.ofKind('exec')[1]?.child.signals).toEqual([]);
  });

  it('gives every turn its own identity: a late stop of one turn names only its own group file', async () => {
    const nonces = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'];
    const r = rig({ deps: { nonce: () => nonces.shift() ?? 'cccccccccccccccc' } });
    const one = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    const two = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    if (!one.ok || !two.ok) throw new Error('not prepared');
    expect(one.vm.agentRunId).toBe('run-1-aaaaaaaaaaaaaaaa');
    expect(two.vm.agentRunId).toBe('run-1-bbbbbbbbbbbbbbbb');
    // The config folder is the agent's own for every turn: a resumed session finds its transcript.
    expect(one.vm.configDir).toBe(two.vm.configDir);
    expect(one.vm.configDir).toBe(join(r.workspace, 'claude', 'run-1'));
    const abort = new AbortController();
    r.runtime.spawn(one.vm, request(r, { signal: abort.signal, env: {} }));
    await settle();
    r.runtime.spawn(two.vm, request(r, { env: {} }));
    await settle();
    abort.abort();
    await settle();
    expect(r.ofKind('stop').map((c) => c.args.at(-2))).toEqual(['run-1-aaaaaaaaaaaaaaaa']);
    expect(r.ofKind('exec')[1]?.child.signals).toEqual([]);
    // The two turns' start scripts get their own identity, so their group files differ.
    expect(r.ofKind('exec').map((c) => c.args[c.args.indexOf('acp-agent') + 1])).toEqual([
      'run-1-aaaaaaaaaaaaaaaa',
      'run-1-bbbbbbbbbbbbbbbb',
    ]);
  });

  it('refuses a turn identity that is not the agent’s id and a nonce, or whose folder is another’s', async () => {
    const r = await prepared(rig());
    for (const agentRunId of [
      'run-1',
      'run-1-short',
      'run-1-0123456789ABCDEF',
      'x-0123456789abcdef',
    ]) {
      const proc = r.runtime.spawn({ ...r.vm, agentRunId }, request(r, { env: {} }));
      await settle();
      const message = (await errorOf(proc)).message;
      expect(message, agentRunId).toMatch(/cannot be used in a VM|not the one the app made/);
    }
    expect(r.calls).toEqual([]);
  });

  it('keeps the identity inside VM_AGENT_RUN_ID’s length: the agent id leaves room for the nonce', async () => {
    const r = await prepared(rig());
    const ok = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'a'.repeat(83) });
    expect(ok.ok && ok.vm.agentRunId.length).toBe(100);
    const tooLong = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'a'.repeat(84) });
    expect(tooLong).toEqual({ ok: false, reason: 'This agent run id cannot be used in a VM.' });
  });

  it('stop(vm) on a live client sends TERM, waits, sends KILL, and joins a stop already running', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    const a = r.runtime.stop(r.vm);
    const b = r.runtime.stop(r.vm);
    await settle();
    expect(stopSignals(r)).toEqual(['TERM']);
    r.sleeps[0]?.release();
    await settle();
    expect(stopSignals(r)).toEqual(['TERM', 'KILL']);
    // The client outlived KILL: the VM was stopped and the client ended, so a later stop has
    // nothing left to stop.
    r.sleeps[1]?.release();
    await Promise.all([a, b]);
    expect(await r.runtime.stop(r.vm)).toEqual({ stopped: true });
    expect(stopSignals(r)).toEqual(['TERM', 'KILL']);
  });

  it('sends no command to a VM that is not running (an exec would start it again)', async () => {
    const r = await prepared(rig({ vmStatus: 'stopped' }));
    await r.runtime.stop(r.vm);
    expect(r.calls).toEqual([]);
    expect(r.h.sbx.calls.some((c) => c.startsWith('start'))).toBe(false);
  });

  it('skips the KILL when the VM was stopped during the grace period', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    const done = r.runtime.stop(r.vm);
    await settle();
    expect(stopSignals(r)).toEqual(['TERM']);
    // The owner stops the VM (the status cache is a few seconds old by now).
    const vm = r.h.sbx.sandboxes.get(r.vm.vmName);
    expect(vm).toBeDefined();
    if (vm !== undefined) r.h.sbx.sandboxes.set(r.vm.vmName, { ...vm, status: 'stopped' });
    r.h.clock.now = new Date(T0.getTime() + 10_000);
    r.sleeps[0]?.release();
    await done;
    expect(stopSignals(r)).toEqual(['TERM']);
  });

  it('sends nothing for a VM the app has no record of', async () => {
    const r = await prepared(rig());
    await r.runtime.stop({ ...r.vm, vmName: 'acp-p-unknown' });
    expect(r.calls).toEqual([]);
  });

  it('never throws: a refused argv, a failing sbx, a throwing spawner, a broken service', async () => {
    const refused = await prepared(rig());
    // An id no client can have: nothing ran under it, so there is nothing to stop.
    await expect(refused.runtime.stop({ ...refused.vm, agentRunId: 'a;b' })).resolves.toEqual({
      stopped: true,
    });
    expect(refused.calls).toEqual([]);

    const failing = await prepared(rig({ gateSleep: false }));
    failing.exit.stop = 3;
    failing.runtime.spawn(failing.vm, request(failing));
    await settle();
    // The client outlived both failing commands: the VM is stopped (trusted) and it ends.
    await expect(failing.runtime.stop(failing.vm)).resolves.toEqual({ stopped: true });
    expect(failing.ofKind('stop')).toHaveLength(2);
    const failLogs = failing.logs.filter((l) => l.message === 'vm agent: stop failed');
    expect(failLogs.map((l) => l.fields)).toEqual([
      { signal: 'TERM', exitCode: 3, failure: null },
      { signal: 'KILL', exitCode: 3, failure: null },
    ]);

    const throwing = await prepared(rig({ gateSleep: false }));
    throwing.runtime.spawn(throwing.vm, request(throwing));
    await settle();
    throwing.spawnThrows.on = true;
    await expect(throwing.runtime.stop(throwing.vm)).resolves.toEqual({ stopped: true });

    const broken = await prepared(rig({ gateSleep: false }));
    const service: ProjectVmService & VmExecLock = {
      ...broken.h.service,
      status: () => Promise.reject(new Error('service down')),
    };
    const runtime = createVmAgentRuntime({
      service,
      repo: broken.h.repo,
      spawn: () => {
        throw new Error('must not spawn');
      },
      sleep: () => Promise.resolve(),
    });
    await expect(runtime.stop(broken.vm)).resolves.toEqual({ stopped: true });
  });

  it('gives each stop command a time limit and kills a client that hangs', async () => {
    const r = await prepared(rig({ gateSleep: false, deps: { timeoutMs: 5 } }));
    r.hang.quiet = true;
    r.runtime.spawn(r.vm, request(r));
    await settle();
    await r.runtime.stop(r.vm);
    expect(r.ofKind('stop')).toHaveLength(2);
    for (const call of r.ofKind('stop')) expect(call.child.signals).toContain('SIGKILL');
    expect(r.logs.filter((l) => l.fields.failure === 'timeout')).toHaveLength(2);
  });

  it('logs failure kinds only, never a value or a path', async () => {
    const r = await prepared(rig());
    const abort = new AbortController();
    r.runtime.spawn(
      r.vm,
      request(r, {
        signal: abort.signal,
        env: { CLAUDE_CONFIG_DIR: r.vm.configDir, CLAUDE_CODE_X: 'value-xyz' },
      }),
    );
    await settle();
    abort.abort();
    await settle();
    r.sleeps[0]?.release();
    await settle();
    const text = JSON.stringify(r.logs);
    for (const forbidden of ['value-xyz', r.workspace, ...SECRET_VALUES]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe('confirming that the agent is gone (the client is the trusted signal)', () => {
  const stopSignals = (r: Rig): string[] => r.ofKind('stop').map((c) => c.args.at(-1) ?? '');
  const sbxStops = (r: Rig) => r.h.sbx.calls.filter((c) => c.startsWith('stop '));

  /** Spawns the agent's client and starts a stop; returns the pending stop and the client. */
  async function stopping(r: Rig) {
    r.runtime.spawn(r.vm, request(r));
    await settle();
    const client = r.ofKind('exec')[0]?.child;
    if (client === undefined) throw new Error('no client');
    const done = r.runtime.stop(r.vm);
    await settle();
    return { done, client };
  }

  it('is stopped when the client exits after TERM and KILL, and the VM stays up', async () => {
    const r = await prepared(rig());
    const { done, client } = await stopping(r);
    r.sleeps[0]?.release(); // the grace before KILL
    await settle();
    expect(stopSignals(r)).toEqual(['TERM', 'KILL']);
    client.die('SIGKILL');
    await expect(done).resolves.toEqual({ stopped: true });
    expect(sbxStops(r)).toEqual([]);
    expect(client.signals).toEqual([]);
  });

  it('stops the whole VM when the client outlives TERM and KILL: the group file was forged or deleted', async () => {
    const r = await prepared(rig());
    const { done, client } = await stopping(r);
    r.sleeps[0]?.release();
    await settle();
    // Both stop commands "succeeded", yet the client (the agent's session) is still there.
    expect(r.sleeps[1]?.ms).toBe(5000);
    r.sleeps[1]?.release();
    await expect(done).resolves.toEqual({ stopped: true });
    expect(sbxStops(r)).toEqual([`stop ${r.vm.vmName}`]);
    expect(r.h.sbx.sandboxes.get(r.vm.vmName)?.status).toBe('stopped');
    // Only once the VM is stopped is the host's client ended.
    expect(client.signals).toContain('SIGKILL');
    expect(r.h.repo.get(PROJECT)?.lastError).toContain('did not stop');
    expect(r.logs.some((l) => l.message.includes('not confirmed gone, stopping the vm'))).toBe(
      true,
    );
  });

  it('is not stopped when the VM cannot be stopped either, and the client is left alone', async () => {
    const r = await prepared(rig());
    r.h.sbx.fail.stop = 'exit';
    const { done, client } = await stopping(r);
    r.sleeps[0]?.release();
    await settle();
    r.sleeps[1]?.release();
    await settle();
    // Two more tries, each after a grace period.
    r.sleeps[2]?.release();
    await settle();
    r.sleeps[3]?.release();
    await expect(done).resolves.toEqual({ stopped: false });
    expect(sbxStops(r)).toHaveLength(3);
    expect(client.signals).toEqual([]);
    expect(r.logs.some((l) => l.level === 'error')).toBe(true);
  });

  it('a stop that failed leaves the agent stoppable again', async () => {
    const r = await prepared(rig());
    r.h.sbx.fail.stop = 'exit';
    const { done } = await stopping(r);
    for (let i = 0; i < 4; i++) {
      r.sleeps[i]?.release();
      await settle();
    }
    await expect(done).resolves.toEqual({ stopped: false });
    delete r.h.sbx.fail.stop;
    const again = r.runtime.stop(r.vm);
    await settle();
    for (let i = 4; i < 7; i++) {
      r.sleeps[i]?.release();
      await settle();
    }
    await expect(again).resolves.toEqual({ stopped: true });
  });

  it('ends a client that lingers when the VM is found stopped, and says the agent is gone', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    const client = r.ofKind('exec')[0]?.child;
    const vm = r.h.sbx.sandboxes.get(r.vm.vmName);
    if (vm !== undefined) r.h.sbx.sandboxes.set(r.vm.vmName, { ...vm, status: 'stopped' });
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: true });
    expect(client?.signals).toEqual(['SIGKILL']);
    expect(r.ofKind('stop')).toEqual([]);
  });

  it('does not claim the agent is gone when the VM state cannot be read and its client lives', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    // sbx cannot list the VMs: the gateway starts nothing (an exec could start a stopped VM).
    r.h.sbx.fail.list = 'timeout';
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: false });
    // Nothing was sent to a VM whose state is unknown, and the client was not ended.
    expect(r.ofKind('stop')).toEqual([]);
    expect(r.ofKind('exec')[0]?.child.signals).toEqual([]);
  });

  it('keeps a client in the count until it exits, and forgets it afterwards', async () => {
    const r = await prepared(rig());
    const { done, client } = await stopping(r);
    client.finish(0);
    r.sleeps[0]?.release();
    await expect(done).resolves.toEqual({ stopped: true });
    expect(sbxStops(r)).toEqual([]);
  });
});

describe('stop after the client has gone: what the CLI started is stopped too, without waiting for nothing', () => {
  const stopSignals = (r: Rig): string[] => r.ofKind('stop').map((c) => c.args.at(-1) ?? '');

  it('asks the VM even after a clean exit, and waits for nothing when the script finds nothing alive', async () => {
    const r = await prepared(rig());
    r.exit.stop = VM_AGENT_NOTHING_ALIVE;
    r.runtime.spawn(r.vm, request(r));
    await settle();
    r.calls[0]?.child.finish(0);
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: true });
    // One TERM (the script's own check says the group and the cgroup are empty): no grace period,
    // no KILL, and no VM stop.
    expect(stopSignals(r)).toEqual(['TERM']);
    expect(r.sleeps).toEqual([]);
    expect(r.h.sbx.calls.filter((c) => c.startsWith('stop '))).toEqual([]);
    // A failed agent (a non-zero status) is treated the same.
    const failed = await prepared(rig());
    failed.exit.stop = VM_AGENT_NOTHING_ALIVE;
    failed.runtime.spawn(failed.vm, request(failed));
    await settle();
    failed.calls[0]?.child.finish(1);
    await expect(failed.runtime.stop(failed.vm)).resolves.toEqual({ stopped: true });
    expect(stopSignals(failed)).toEqual(['TERM']);
    expect(failed.sleeps).toEqual([]);
    // The stop ran once: asking again sends nothing.
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: true });
    expect(stopSignals(r)).toEqual(['TERM']);
  });

  it('after a clean exit with a child left: TERM, grace, KILL, then a check that nothing is left', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    r.calls[0]?.child.finish(0);
    const done = r.runtime.stop(r.vm);
    await settle();
    expect(stopSignals(r)).toEqual(['TERM']);
    expect(r.sleeps).toHaveLength(1);
    expect(r.sleeps[0]?.ms).toBe(5000);
    // After the KILL the script finds nothing of the agent: confirmed, without stopping the VM.
    r.exit.stop = VM_AGENT_NOTHING_ALIVE;
    r.sleeps[0]?.release();
    await expect(done).resolves.toEqual({ stopped: true });
    expect(stopSignals(r)).toEqual(['TERM', 'KILL', 'TERM']);
    expect(r.h.sbx.calls.filter((c) => c.startsWith('stop '))).toEqual([]);
  });

  it('does not touch a VM that is not running after a clean exit', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    r.calls[0]?.child.finish(0);
    const vm = r.h.sbx.sandboxes.get(r.vm.vmName);
    if (vm !== undefined) r.h.sbx.sandboxes.set(r.vm.vmName, { ...vm, status: 'stopped' });
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: true });
    // Asked under the gateway's lock, the VM is not running: nothing is started (an exec would
    // start it again).
    expect(r.ofKind('stop')).toEqual([]);
    expect(r.h.sbx.calls.filter((c) => c.startsWith('start '))).toEqual([]);
  });

  it('a clean exit whose stop commands fail is not confirmed: the hold stays, the retry stops the VM', async () => {
    const r = await prepared(rig({ gateSleep: false }));
    r.exit.stop = 3;
    r.runtime.spawn(r.vm, request(r));
    await settle();
    r.calls[0]?.child.finish(0);
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: false });
    expect(stopSignals(r)).toEqual(['TERM', 'KILL', 'TERM']);
    expect(r.h.sbx.calls.filter((c) => c.startsWith('stop '))).toEqual([]);
    // One registry for every caller: no agent of the project is prepared meanwhile.
    expect(r.runtime.stopUnconfirmed(PROJECT)).toBe(true);
    const refused = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-2' });
    expect(refused).toEqual({ ok: false, reason: STOP_UNCONFIRMED_REASON });
    await settle();
    // The retry (started by that refusal) ends in `sbx stop` of the VM, the trusted end.
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: true });
    expect(r.h.sbx.calls.filter((c) => c.startsWith('stop '))).toEqual([`stop ${r.vm.vmName}`]);
    expect(r.runtime.stopUnconfirmed(PROJECT)).toBe(false);
  });

  it('answers at once for an agent that never ran (its launch was refused)', async () => {
    const r = await prepared(rig());
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: true });
    expect(r.calls).toEqual([]);
    expect(r.sleeps).toEqual([]);
  });

  it('keeps the whole TERM, grace and KILL while the client is alive', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    const done = r.runtime.stop(r.vm);
    await settle();
    expect(stopSignals(r)).toEqual(['TERM']);
    expect(r.sleeps[0]?.ms).toBe(5000);
    r.sleeps[0]?.release();
    await settle();
    expect(stopSignals(r)).toEqual(['TERM', 'KILL']);
    r.calls[0]?.child.die('SIGKILL');
    await expect(done).resolves.toEqual({ stopped: true });
  });

  it('keeps it too when the client was killed by a signal: that says nothing about the agent', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    r.calls[0]?.child.die('SIGHUP');
    const done = r.runtime.stop(r.vm);
    await settle();
    expect(stopSignals(r)).toEqual(['TERM']);
    r.sleeps[0]?.release();
    // The check after the KILL finds something left: not confirmed.
    await expect(done).resolves.toEqual({ stopped: false });
    expect(stopSignals(r)).toEqual(['TERM', 'KILL', 'TERM']);
  });

  it('does not trust "nothing alive" for a client killed by a signal: the file is the agent’s to delete', async () => {
    const r = await prepared(rig());
    r.exit.stop = VM_AGENT_NOTHING_ALIVE;
    r.runtime.spawn(r.vm, request(r));
    await settle();
    r.calls[0]?.child.die('SIGHUP');
    const done = r.runtime.stop(r.vm);
    await settle();
    expect(stopSignals(r)).toEqual(['TERM']);
    expect(r.sleeps).toHaveLength(1);
    r.sleeps[0]?.release();
    // Only the check after the KILL counts.
    await expect(done).resolves.toEqual({ stopped: true });
    expect(stopSignals(r)).toEqual(['TERM', 'KILL', 'TERM']);
  });

  it('does not trust "nothing alive" while the client is alive: the group file was forged or deleted', async () => {
    const r = await prepared(rig());
    r.exit.stop = VM_AGENT_NOTHING_ALIVE;
    r.runtime.spawn(r.vm, request(r));
    await settle();
    const done = r.runtime.stop(r.vm);
    await settle();
    r.sleeps[0]?.release();
    await settle();
    expect(stopSignals(r)).toEqual(['TERM', 'KILL']);
    // The client outlived both: the VM is stopped, as before.
    r.sleeps[1]?.release();
    await expect(done).resolves.toEqual({ stopped: true });
    expect(r.h.sbx.calls.filter((c) => c.startsWith('stop '))).toHaveLength(1);
  });

  it('a client that exits during the grace period ends the stop after the KILL, without a second wait', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    const done = r.runtime.stop(r.vm);
    await settle();
    r.calls[0]?.child.finish(0);
    r.sleeps[0]?.release();
    await expect(done).resolves.toEqual({ stopped: true });
    expect(r.sleeps).toHaveLength(1);
  });

  it('forgets how an earlier spawn ended when the same turn is spawned again', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    r.calls[0]?.child.die('SIGHUP');
    r.runtime.spawn(r.vm, request(r));
    await settle();
    r.calls[1]?.child.finish(0);
    r.exit.stop = VM_AGENT_NOTHING_ALIVE;
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: true });
    // A clean finish of the latest client: one TERM answered "nothing alive", no grace wait.
    expect(stopSignals(r)).toEqual(['TERM']);
    expect(r.sleeps).toEqual([]);
  });
});

describe('usesVm', () => {
  it('is true exactly when the project has a VM record', () => {
    const r = rig();
    expect(r.runtime.usesVm(PROJECT)).toBe(true);
    expect(r.runtime.usesVm('p-222')).toBe(false);
    r.h.repo.remove(PROJECT);
    expect(r.runtime.usesVm(PROJECT)).toBe(false);
  });

  it('is true while the project’s VM is being created: its agents must not start on the host', async () => {
    const r = rig();
    r.h.repo.remove(PROJECT);
    r.h.sbx.sandboxes.delete(r.vm.vmName);
    expect(r.runtime.usesVm(PROJECT)).toBe(false);
    const release = r.h.sbx.hold('create');
    const creating = r.h.service.create(PROJECT, {});
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(r.runtime.usesVm(PROJECT)).toBe(true);
    release();
    await creating;
    expect(r.runtime.usesVm(PROJECT)).toBe(true);
  });
});

describe('the config folder is checked in the VM only (ADR-0043 §6)', () => {
  it('never looks at the agent’s config folder on the host, and fails when the VM script refuses', async () => {
    const outside = tempFolder('acp-vm-outside-');
    const r = rig();
    // A link the agent planted: the host does not follow or even look (no host path into a
    // running VM's folder); only the script in the VM checks it, and here it says no (exit 3).
    r.prepared.effect = (dir) => {
      mkdirSync(join(dir, '..'), { recursive: true });
      symlinkSync(outside, dir);
    };
    r.exit.prepare = 3;
    const result = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    expect(result).toEqual({
      ok: false,
      reason: "The agent's folder in the VM could not be prepared.",
    });
    // And when the script is content, the host takes its answer without a host check.
    const ok = rig();
    ok.prepared.effect = () => undefined;
    expect((await ok.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' })).ok).toBe(true);
  });

  it('the script itself refuses links at `claude` and at the agent’s folder', () => {
    expect(VM_AGENT_PREPARE_SCRIPT).toContain('[ -L "$p" ]');
    expect(VM_AGENT_PREPARE_SCRIPT.indexOf('[ -L "$p" ]')).toBeLessThan(
      VM_AGENT_PREPARE_SCRIPT.indexOf('install -d'),
    );
  });
});

describe('the generation a turn was prepared in (ADR-0043, git broker)', () => {
  it('is known after prepare, changes with the VM, and is unknown for a turn never prepared', async () => {
    const r = rig();
    const none = r.runtime.generationOf?.(r.vm);
    expect(none).toBeUndefined();
    const first = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    if (!first.ok) throw new Error('not prepared');
    first.release();
    const generation = r.runtime.generationOf?.(first.vm);
    expect(typeof generation).toBe('number');
    // A restart of the VM is another generation: the turn prepared before keeps its own number,
    // which the exec gateway (and the broker's tree read) then refuse as stale.
    expect(await r.h.service.forceStop(PROJECT)).toBe(true);
    const again = await r.h.service.ensureRunning(PROJECT);
    if (!again.ok) throw new Error('not running');
    again.release();
    const next = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    if (!next.ok) throw new Error('not prepared');
    next.release();
    expect(r.runtime.generationOf?.(next.vm)).not.toBe(generation);
    expect(r.runtime.generationOf?.({ ...first.vm, agentRunId: 'other-turn' })).toBeUndefined();
  });
});

describe('one exec gateway: no `sbx exec` can start a VM the app stopped (ADR-0043 §6)', () => {
  const sbxStarts = (r: Rig) => r.h.sbx.calls.filter((c) => c.startsWith('start '));

  it('refuses a launch prepared before the VM was stopped and started again (stale generation)', async () => {
    const r = await prepared(rig());
    // Another agent's stop could not be confirmed: the VM was stopped, then started again.
    expect(await r.h.service.forceStop(PROJECT)).toBe(true);
    const again = await r.h.service.ensureRunning(PROJECT);
    if (!again.ok) throw new Error('not running');
    again.release();
    const proc = r.runtime.spawn(r.vm, request(r));
    const error = await errorOf(proc);
    expect(error.message).toContain('prepared again on its next turn');
    expect(r.ofKind('exec')).toEqual([]);
    // A new turn is prepared in the new generation and launches.
    const next = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    if (!next.ok) throw new Error('not prepared');
    r.runtime.spawn(next.vm, request(r));
    await settle();
    expect(r.ofKind('exec')).toHaveLength(1);
  });

  it('refuses a launch prepared before the app stopped the VM, even when it runs again', async () => {
    const r = await prepared(rig());
    expect(await r.h.service.forceStop(PROJECT)).toBe(true);
    // Started again outside the app (the owner's `sbx`, say): the stop alone made it stale.
    const vm = r.h.sbx.sandboxes.get(r.vm.vmName);
    if (vm !== undefined) r.h.sbx.sandboxes.set(r.vm.vmName, { ...vm, status: 'running' });
    const error = await errorOf(r.runtime.spawn(r.vm, request(r)));
    expect(error.message).toContain('prepared again on its next turn');
    expect(r.ofKind('exec')).toEqual([]);
  });

  it('refuses a launch prepared under a policy that was saved over since, and prepares a new turn under the new one', async () => {
    const r = await prepared(rig({ policy: true }));
    const h = r.h as ReturnType<typeof setupVmWithPolicy>;
    // The owner's PUT: another policy is saved (and applied, or not) before the agent starts.
    h.store.save(PROJECT, policyOf('other.example.org'));
    const error = await errorOf(r.runtime.spawn(r.vm, request(r)));
    expect(error.message).toContain('network policy changed');
    expect(r.ofKind('exec')).toEqual([]);
    const next = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    if (!next.ok) throw new Error('not prepared');
    r.runtime.spawn(next.vm, request(r));
    await settle();
    expect(r.ofKind('exec')).toHaveLength(1);
  });

  it('refuses a launch when an apply failed after it was prepared, even for the same policy', async () => {
    const r = await prepared(rig({ policy: true }));
    const h = r.h as ReturnType<typeof setupVmWithPolicy>;
    // Another agent's prepare re-applies and fails: the VM's rules are not known any more.
    h.sbx.fail.policyLs = 'timeout';
    const other = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-2' });
    expect(other.ok).toBe(false);
    delete h.sbx.fail.policyLs;
    const error = await errorOf(r.runtime.spawn(r.vm, request(r)));
    expect(error.message).toContain('network policy changed');
    expect(r.ofKind('exec')).toEqual([]);
  });

  it('refuses a launch with a retryable reason when the policy cannot be read under the launch lock', async () => {
    const r = await prepared(rig({ policy: true }));
    const h = r.h as ReturnType<typeof setupVmWithPolicy>;
    h.sbx.fail.policyLs = 'timeout';
    const error = await errorOf(r.runtime.spawn(r.vm, request(r)));
    expect(error.message).toContain('could not be checked');
    expect(error.message).toContain('Try again');
    expect(r.ofKind('exec')).toEqual([]);
    delete h.sbx.fail.policyLs;
    const next = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-1' });
    if (!next.ok) throw new Error('not prepared');
    r.runtime.spawn(next.vm, request(r));
    await settle();
    expect(r.ofKind('exec')).toHaveLength(1);
  });

  it('refuses a launch when the owner changed the global policy to allow-all after it was prepared as applied', async () => {
    const r = await prepared(rig({ policy: true }));
    const h = r.h as ReturnType<typeof setupVmWithPolicy>;
    h.sbx.globalRules = BALANCED_RULES.map((rule) => ({ ...rule }));
    const error = await errorOf(r.runtime.spawn(r.vm, request(r)));
    expect(error.message).toContain('network policy changed');
    expect(r.ofKind('exec')).toEqual([]);
  });

  it('a second agent preparing the same applied policy does not disturb the first one’s launch', async () => {
    const r = await prepared(rig({ policy: true }));
    const other = await r.runtime.prepare({ projectId: PROJECT, agentRunId: 'run-2' });
    expect(other.ok).toBe(true);
    if (other.ok) other.release();
    r.runtime.spawn(r.vm, request(r));
    await settle();
    expect(r.ofKind('exec')).toHaveLength(1);
  });

  it('refuses a launch prepared as "not enforced" once the owner has switched to deny-all', async () => {
    const r = rig({ policy: true });
    const h = r.h as ReturnType<typeof setupVmWithPolicy>;
    h.sbx.globalRules = BALANCED_RULES.map((rule) => ({ ...rule }));
    const ready = await prepared(r);
    h.sbx.globalRules = DENY_ALL_RULES.map((rule) => ({ ...rule }));
    const error = await errorOf(ready.runtime.spawn(ready.vm, request(ready)));
    expect(error.message).toContain('network policy changed');
    expect(ready.ofKind('exec')).toEqual([]);
  });

  it('a launch during a host operation on the stopped VM waits for it, then starts nothing', async () => {
    const r = await prepared(rig());
    expect(await r.h.service.forceStop(PROJECT)).toBe(true);
    r.h.sbx.calls.length = 0;
    let release!: () => void;
    const hostWork = new Promise<void>((resolve) => (release = resolve));
    const holding = r.h.service.useVm(PROJECT, {
      running: () => Promise.resolve('vm'),
      stopped: async () => {
        await hostWork;
        return 'host';
      },
    });
    await settle();
    const proc = r.runtime.spawn(r.vm, request(r));
    const failed = errorOf(proc);
    await settle();
    // Nothing started while the host works on the folder.
    expect(r.ofKind('exec')).toEqual([]);
    release();
    expect(await holding).toBe('host');
    await failed;
    // The VM was not running under the lock: no client, and no VM start.
    expect(r.ofKind('exec')).toEqual([]);
    expect(sbxStarts(r)).toEqual([]);
    expect(r.h.sbx.sandboxes.get(r.vm.vmName)?.status).toBe('stopped');
  });

  it('a stop asked while the VM is held stopped sends nothing and says the agent is gone', async () => {
    const r = await prepared(rig());
    r.runtime.spawn(r.vm, request(r));
    await settle();
    const client = r.ofKind('exec')[0]?.child;
    // The VM shuts down (an owner's stop, say) and a host operation holds it stopped.
    const vm = r.h.sbx.sandboxes.get(r.vm.vmName);
    if (vm !== undefined) r.h.sbx.sandboxes.set(r.vm.vmName, { ...vm, status: 'stopped' });
    let release!: () => void;
    const hostWork = new Promise<void>((resolve) => (release = resolve));
    const holding = r.h.service.useVm(PROJECT, {
      running: () => Promise.resolve(),
      stopped: () => hostWork,
    });
    await settle();
    const stopped = r.runtime.stop(r.vm);
    await settle();
    expect(r.ofKind('stop')).toEqual([]);
    release();
    await holding;
    await expect(stopped).resolves.toEqual({ stopped: true });
    expect(r.ofKind('stop')).toEqual([]);
    expect(sbxStarts(r)).toEqual([]);
    expect(client?.signals).toEqual(['SIGKILL']);
  });

  it('holds the lock until the start script says it runs in the VM', async () => {
    const r = await prepared(rig());
    r.quietStart.on = true;
    r.runtime.spawn(r.vm, request(r));
    await settle();
    expect(r.ofKind('exec')).toHaveLength(1);
    // The client may still be starting the VM's side: nothing else gets the lock meanwhile.
    let other = false;
    const waiting = r.h.service
      .useVm(PROJECT, { running: () => Promise.resolve(), stopped: () => Promise.resolve() })
      .then(() => (other = true));
    await settle();
    expect(other).toBe(false);
    r.ofKind('exec')[0]?.child.stderr.write(`${VM_AGENT_READY_MARKER}\n`);
    await waiting;
    expect(other).toBe(true);
  });

  it('a forced stop of the VM waits for a launch’s start line: it never stops a VM mid-launch', async () => {
    const r = await prepared(rig());
    r.quietStart.on = true;
    r.runtime.spawn(r.vm, request(r));
    await settle();
    expect(r.ofKind('exec')).toHaveLength(1);
    r.h.sbx.calls.length = 0;
    let done = false;
    const forced = r.h.service.forceStop(PROJECT).then((ok) => {
      done = true;
      return ok;
    });
    await settle();
    // The client may be starting the VM: no stop meanwhile (the exec would start it again).
    expect(done).toBe(false);
    expect(r.h.sbx.calls.filter((c) => c.startsWith('stop '))).toEqual([]);
    r.ofKind('exec')[0]?.child.stderr.write(`${VM_AGENT_READY_MARKER}\n`);
    await expect(forced).resolves.toBe(true);
    expect(r.h.sbx.calls.filter((c) => c.startsWith('stop '))).toEqual([`stop ${r.vm.vmName}`]);
    expect(sbxStarts(r)).toEqual([]);
  });

  it('lets the lock go when a starting client ends without the line', async () => {
    const r = await prepared(rig());
    r.quietStart.on = true;
    r.runtime.spawn(r.vm, request(r));
    await settle();
    r.ofKind('exec')[0]?.child.finish(125);
    await expect(
      r.h.service.useVm(PROJECT, {
        running: () => Promise.resolve(1),
        stopped: () => Promise.resolve(2),
      }),
    ).resolves.toBe(1);
  });

  it('tells the SDK of a client that ended before the start line, even a listener that comes later', async () => {
    const r = await prepared(rig());
    r.quietStart.on = true;
    const proc = r.runtime.spawn(r.vm, request(r));
    const early: unknown[][] = [];
    proc.on('exit', (...args: unknown[]) => void early.push(args));
    await settle();
    // Ends while the gateway still waits for the line: its `exit` comes before the runtime listens.
    r.ofKind('exec')[0]?.child.finish(125);
    await settle();
    expect(early).toEqual([[125, null]]);
    expect(proc.exitCode).toBe(125);
    const late: unknown[][] = [];
    proc.once('exit', (...args: unknown[]) => void late.push(args));
    await settle();
    expect(late).toEqual([[125, null]]);
    // How it ended is known: a stop asks the VM, and does not wait on a client that is gone.
    r.exit.stop = VM_AGENT_NOTHING_ALIVE;
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: true });
  });

  it('a stop while the launch waits for the lock cancels it: stopped, and the launch never execs', async () => {
    const r = await prepared(rig());
    // Another command holds the lock (the VM runs): the launch queues behind it.
    let release!: () => void;
    const hostWork = new Promise<void>((resolve) => (release = resolve));
    const holding = r.h.service.withExecLock(PROJECT, () => hostWork);
    await settle();
    const proc = r.runtime.spawn(r.vm, request(r));
    const failed = errorOf(proc);
    await settle();
    expect(r.ofKind('exec')).toEqual([]);
    let answer: { stopped: boolean } | undefined;
    const stopped = r.runtime.stop(r.vm).then((a) => (answer = a));
    await settle();
    // No answer while the launch could still start.
    expect(answer).toBeUndefined();
    release();
    await holding;
    await stopped;
    expect(answer).toEqual({ stopped: true });
    expect((await failed).message).toContain('stopped before it started');
    await settle();
    expect(r.ofKind('exec')).toEqual([]);
    expect(r.ofKind('stop')).toEqual([]);
  });

  it('a kill while the launch waits for the lock: the launch never execs', async () => {
    const r = await prepared(rig());
    let release!: () => void;
    const hostWork = new Promise<void>((resolve) => (release = resolve));
    const holding = r.h.service.withExecLock(PROJECT, () => hostWork);
    await settle();
    const proc = r.runtime.spawn(r.vm, request(r));
    const failed = errorOf(proc);
    await settle();
    proc.kill('SIGTERM');
    release();
    await holding;
    await failed;
    await settle();
    expect(r.ofKind('exec')).toEqual([]);
  });

  it('fails the spawn of a client that could not start (an error before any pid)', async () => {
    const r = await prepared(rig());
    r.quietStart.on = true;
    const proc = r.runtime.spawn(r.vm, request(r));
    const failed = errorOf(proc);
    await settle();
    r.ofKind('exec')[0]?.child.emit('error', new Error('spawn sbx ENOENT'));
    const error = await failed;
    expect(error.message).not.toContain('ENOENT');
    // Nothing ran: a stop has nothing to ask the VM.
    await expect(r.runtime.stop(r.vm)).resolves.toEqual({ stopped: true });
    expect(r.ofKind('stop')).toEqual([]);
  });
});
