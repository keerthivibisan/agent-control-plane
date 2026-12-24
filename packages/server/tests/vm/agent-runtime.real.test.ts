import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projectVmName, type AgentVmSpec } from '@acp/core';
import type { VmSpawner } from '@acp/adapter-claude-code';
import { createVmAgentRuntime, type VmSpawnFn } from '../../src/vm/agent-runtime.js';
import { createProjectVmService } from '../../src/vm/project-vm-service.js';
import { createSbxClient } from '../../src/vm/sbx-client.js';
import { createFakeRepo } from './fakes.js';

/**
 * Runs the real `sbx` CLI, creates one real microVM and starts real processes in it. Opt in with
 * ACP_SANDBOX_TESTS=1 on a machine with Docker Sandboxes signed in. The first create may pull the
 * image (minutes), so the limits are long. The VM and its folder are removed in `afterAll`, even
 * when a step fails. The runtime only ever runs `claude` (ADR-0043: the CLI inside the VM is never
 * replaced). The stop tests swap it for a shell in this test's own `spawn` dep (`spawnWithShell`,
 * which production never passes): the launch still goes through the runtime, the exec gateway and
 * the fixed start script, and `stop` is the runtime's.
 */
const enabled = process.env.ACP_SANDBOX_TESTS === '1';
const ID = `realtest-${randomBytes(4).toString('hex')}`;
const NAME = projectVmName(ID);
const MEMORY_MIB = 1024;

/** Runs a fixed bash script in the VM (argument array, no host shell); its exit code. */
function inVm(script: string): number {
  try {
    execFileSync('sbx', ['--no-input', 'exec', NAME, 'bash', '-c', script], { stdio: 'ignore' });
    return 0;
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    return typeof status === 'number' ? status : -1;
  }
}

/** Whether a process whose command line starts with `sleep <seconds> ` runs in the VM. */
function sleepRuns(seconds: number): boolean {
  const script = `for f in /proc/[0-9]*/cmdline; do if tr '\\0' ' ' < "$f" 2>/dev/null | grep -q "^sleep ${seconds} "; then exit 0; fi; done; exit 1`;
  return inVm(script) === 0;
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return check();
}

describe.skipIf(!enabled)('VM agent runtime (real sbx)', { timeout: 900_000 }, () => {
  // sbx mounts the folder at the same path, so use real paths (macOS /var is a symlink).
  const dataDir = enabled ? realpathSync(mkdtempSync(join(tmpdir(), 'acp-vm-agent-real-'))) : '';
  const repo = createFakeRepo([ID]);
  const service = createProjectVmService({
    repo,
    projects: { getById: (id) => (id === ID ? { id } : undefined) },
    sbx: createSbxClient(),
    dataDir,
    logger: { log: () => undefined },
    now: () => new Date(),
  });
  /**
   * Test-only (never in production, which passes no `spawn`): the real `sbx` spawn, except that a
   * launch whose command is `claude` and whose first argument is `ACP_TEST_SHELL=<script>` runs
   * `bash -c <script>` in its place. Everything else is the runtime's real path: its argv, the
   * gateway's lock and VM checks, the start script, the stop scripts.
   */
  const spawnWithShell: VmSpawnFn = (file, args, options) => {
    const at = args.indexOf('claude');
    const marker = args[at + 1] ?? '';
    if (at > 0 && marker.startsWith('ACP_TEST_SHELL=')) {
      return nodeSpawn(file, [...args.slice(0, at), 'bash', '-c', marker.slice(15)], options);
    }
    return nodeSpawn(file, args, options);
  };
  const runtime = createVmAgentRuntime({ service, repo, graceMs: 1500, spawn: spawnWithShell });

  /** Prepares a turn and launches `script` through the runtime in its place of `claude`. */
  async function launch(agentRunId: string, script: string) {
    const prepared = await runtime.prepare({ projectId: ID, agentRunId });
    if (!prepared.ok) throw new Error(`prepare failed: ${prepared.reason}`);
    prepared.release();
    const proc = runtime.spawn(prepared.vm, {
      command: '/host/bin/not-used',
      args: [`ACP_TEST_SHELL=${script}`],
      cwd: workspace,
      env: { CLAUDE_CONFIG_DIR: prepared.vm.configDir },
      signal: new AbortController().signal,
    });
    proc.stdout.on('data', () => {});
    const exited = new Promise<number | null>((resolve) => {
      proc.once('exit', (code) => resolve(code));
      proc.once('error', () => resolve(null));
    });
    return { vm: prepared.vm, exited };
  }
  let vm: AgentVmSpec;
  let workspace = '';

  beforeAll(async () => {
    const created = await service.create(ID, { memoryMiB: MEMORY_MIB });
    expect(created.status).toBe('running');
    workspace = repo.get(ID)?.workspace ?? '';
    expect(workspace).not.toBe('');
  }, 900_000);

  afterAll(async () => {
    try {
      await service.remove(ID);
    } catch {
      // Fall through to the direct removal.
    }
    try {
      // Argument array, no shell. A VM that is already gone makes this fail: that is fine.
      execFileSync('sbx', ['--no-input', 'rm', '--force', NAME], { stdio: 'ignore' });
    } catch {
      // Already removed.
    }
    if (dataDir !== '') rmSync(dataDir, { recursive: true, force: true });
  }, 120_000);

  it('prepares an agent folder in the VM', async () => {
    const result = await runtime.prepare({ projectId: ID, agentRunId: 'real-1' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    vm = result.vm;
    result.release();
    // A turn's identity in the VM: the agent run id and its own nonce; the config folder is the
    // agent's own.
    expect(vm.vmName).toBe(NAME);
    expect(vm.agentRunId).toMatch(/^real-1-[0-9a-f]{16}$/);
    expect(vm.configDir).toBe(join(workspace, 'claude', 'real-1'));
    // The folder is private and holds the placeholder credential the proxy replaces.
    const script = `[ "$(stat -c %a "${vm.configDir}")" = 700 ] && [ -f "${vm.configDir}/.credentials.json" ]`;
    expect(inVm(script)).toBe(0);
  });

  it('runs claude --version in the VM through the runtime spawner', async () => {
    const request: Parameters<VmSpawner>[1] = {
      command: '/host/bin/not-used',
      args: ['--version'],
      cwd: workspace,
      env: { CLAUDE_CONFIG_DIR: vm.configDir },
      signal: new AbortController().signal,
    };
    const proc = runtime.spawn(vm, request);
    let out = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    const code = await new Promise<number | null>((resolve) => {
      proc.once('exit', (c) => resolve(c));
      proc.once('error', () => resolve(null));
    });
    expect(code).toBe(0);
    expect(out).toContain('Claude Code');
  });

  it('refuses a folder outside the VM workspace with an error, not a throw', async () => {
    const proc = runtime.spawn(vm, {
      command: 'claude',
      args: ['--version'],
      cwd: tmpdir(),
      env: { CLAUDE_CONFIG_DIR: vm.configDir },
      signal: new AbortController().signal,
    });
    const error = await new Promise<Error>((resolve) => proc.once('error', resolve));
    expect(error.message).toContain('outside');
  });

  it('stop kills the whole process group of an agent launched through the gateway', async () => {
    const { vm: sleeper, exited } = await launch('real-sleep', 'sleep 31337 & sleep 31338');
    let ended = false;
    void exited.then(() => {
      ended = true;
    });
    expect(await until(() => sleepRuns(31337) && sleepRuns(31338), 60_000)).toBe(true);
    expect(inVm(`[ -s /tmp/acp/${sleeper.agentRunId}.pgid ]`)).toBe(0);

    await expect(runtime.stop(sleeper)).resolves.toEqual({ stopped: true });

    expect(await until(() => !sleepRuns(31337) && !sleepRuns(31338), 30_000)).toBe(true);
    // The client ended with the agent, and the KILL step removed the group record.
    expect(await until(() => ended, 30_000)).toBe(true);
    expect(inVm(`[ ! -e /tmp/acp/${sleeper.agentRunId}.pgid ]`)).toBe(0);
  });

  it('the release after a clean exit kills a background child the agent left', async () => {
    // The CLI's stand-in exits 0 at once and leaves a child running in its group (its stdio
    // closed, so the client can end).
    const { vm: left, exited } = await launch(
      'real-left',
      'sleep 31339 </dev/null >/dev/null 2>&1 & exit 0',
    );
    expect(await exited).toBe(0);
    expect(await until(() => sleepRuns(31339), 30_000)).toBe(true);

    await expect(runtime.stop(left)).resolves.toEqual({ stopped: true });

    expect(await until(() => !sleepRuns(31339), 30_000)).toBe(true);
    expect(inVm(`[ ! -e /tmp/acp/${left.agentRunId}.pgid ]`)).toBe(0);
  });

  it('stop of an agent that is not running is a no-op', async () => {
    await expect(
      runtime.stop({
        ...vm,
        agentRunId: 'real-none-0000000000000000',
        configDir: join(workspace, 'claude', 'real-none'),
      }),
    ).resolves.toEqual({ stopped: true });
  });
});
