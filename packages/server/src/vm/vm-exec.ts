import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Readable } from 'node:stream';
import {
  VM_AGENT_READY_MARKER,
  VM_OVERWRITE_MAX_PATHS,
  projectVmName,
  sbxVmOverwriteArgv,
  sbxVmPlaceArgv,
  sbxVmRemoveArgv,
  sbxVmSnapshotArgv,
} from '@acp/core';
import type { ProjectVmRepository } from '@acp/db';
import { managedAgentEnv } from '../control/env.js';
import { errorFields, silentLogger, type Logger } from '../logger.js';
import { VmRefusedError, WorkspaceError } from '../workspace/errors.js';
import type { VmArgv, VmExec } from '../workspace/vm-layout.js';
import type { PolicyBinding } from './policy-enforcer.js';
import type { ProjectVmService, VmExecLock, VmFolderAccess } from './types.js';

/** The spawn of every `sbx exec` (the gateway's). Tests replace it. */
export type VmSpawnFn = (file: string, args: string[], options: SpawnOptions) => ChildProcess;

/**
 * ADR-0043 §6: the host's only way into a project's VM folder while its VM may run: `sbx exec`
 * commands (argument arrays from `@acp/core`, `shell: false`, their own process group, the
 * filtered environment, a time limit). A tar goes in on stdin or comes out on stdout; `sbx`'s
 * stderr is drained and dropped, and nothing it prints is logged or put in an answer.
 */

/**
 * ADR-0043 §6: the one gateway every `sbx exec` goes through (agent launches, stop and prepare
 * scripts, tar in and out, removals). `sbx exec` starts a stopped VM, so a command is only started
 * while the machine-wide lock of VM switching is held and sbx, asked under that lock, says the VM
 * runs (and, for an agent, that it is still the generation the agent was prepared in). Otherwise
 * nothing is started. The lock is held until a short command ends, and until a launched agent's
 * start script says it runs inside the VM (or the client ends). The only other `sbx exec` is the
 * service's own start (`sbx exec <vm> true`), under the same lock.
 */
export interface VmGateway {
  run(
    projectId: string,
    args: readonly string[],
    options?: {
      stdin?: Readable;
      stdout?: (out: Readable) => Promise<unknown>;
      timeoutMs?: number;
      generation?: number;
    },
  ): Promise<GatewayResult>;
  launch(
    projectId: string,
    args: readonly string[],
    options: {
      env: Record<string, string>;
      generation: number;
      /**
       * ADR-0043 §7: the policy the launch was prepared under. Checked under the lock right before
       * the spawn; a PUT, a failed apply or a changed global policy since refuses it (`policy`).
       * Absent: the project has no policy enforcer, nothing to check.
       */
      policy?: PolicyBinding;
      readyMs?: number;
      /** Aborted (the agent's stop) while the launch waits for the lock: nothing is started. */
      signal?: AbortSignal;
    },
  ): Promise<{ ok: true; child: ChildProcess } | { ok: false; why: LaunchRefusal }>;
}

/** Why a launch started nothing. `cancelled`: its agent was stopped while it waited. */
export type LaunchRefusal = GatewayRefusal | 'spawn' | 'cancelled';

/**
 * Why nothing was started. `stale`: the VM's generation is not the one asked for. `policy`: the
 * project's network policy is not what the launch was prepared under (ADR-0043 §7).
 */
export type GatewayRefusal =
  'not-running' | 'unknown' | 'stale' | 'bad-argv' | 'policy' | 'policy-unverified';

export type GatewayResult =
  | { kind: 'ran'; code: number | null; failure: null | 'spawn' | 'timeout'; generation: number }
  | { kind: 'refused'; why: GatewayRefusal };

export interface VmGatewayDeps {
  lock: VmExecLock;
  spawn?: VmSpawnFn;
  env?: Readonly<Record<string, string | undefined>>;
  logger?: Logger;
  /** Default time limit of `run` (10 minutes: a snapshot of a large tree). */
  timeoutMs?: number;
  /** How long a launch may take to say it runs in the VM (default 30 s). */
  readyMs?: number;
}

const SECRET_NAME = /TOKEN|SECRET|PASSW|CREDENTIAL|KEY|AUTH|^ANTHROPIC_/i;
const posix = process.platform !== 'win32';
const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_READY_MS = 30_000;

/** The server's own environment, without anything secret-like: `sbx` keeps its own sign-in. */
export function sbxClientEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(managedAgentEnv(source))) {
    if (!SECRET_NAME.test(key)) out[key] = value;
  }
  return out;
}

function killGroup(child: ChildProcess): void {
  try {
    if (posix && child.pid !== undefined && child.pid > 1) process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already gone.
  }
}

/** `sbx --no-input exec … <the project's VM> …`, and nothing else. */
function forProject(args: readonly string[], projectId: string): boolean {
  let name: string;
  try {
    name = projectVmName(projectId);
  } catch {
    return false;
  }
  return args[0] === '--no-input' && args[1] === 'exec' && args.indexOf(name) > 1;
}

export function createVmGateway(deps: VmGatewayDeps): VmGateway {
  const spawn = deps.spawn ?? ((file, args, options) => nodeSpawn(file, args, options));
  const logger = deps.logger ?? silentLogger;
  const defaultTimeout = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultReady = deps.readyMs ?? DEFAULT_READY_MS;
  const env = () => sbxClientEnv(deps.env ?? process.env);

  function refusalOf(
    vm: { state: 'running' | 'down' | 'unknown'; generation: number },
    generation: number | undefined,
  ): GatewayRefusal | null {
    if (vm.state === 'down') return 'not-running';
    if (vm.state === 'unknown') return 'unknown';
    if (generation !== undefined && generation !== vm.generation) return 'stale';
    return null;
  }

  async function run(
    projectId: string,
    args: readonly string[],
    options: {
      stdin?: Readable;
      stdout?: (out: Readable) => Promise<unknown>;
      timeoutMs?: number;
      generation?: number;
    } = {},
  ): Promise<GatewayResult> {
    if (!forProject(args, projectId)) return { kind: 'refused', why: 'bad-argv' };
    return deps.lock.withExecLock(projectId, async (vm) => {
      const refused = refusalOf(vm, options.generation);
      if (refused !== null) {
        logger.log('info', 'vm exec: not started', { why: refused });
        return { kind: 'refused' as const, why: refused };
      }
      const ran = await runChild(args, options, options.timeoutMs ?? defaultTimeout);
      return { kind: 'ran' as const, ...ran, generation: vm.generation };
    });
  }

  /** One command to its end, under the caller's lock. Rejects only when `stdout`'s consumer does. */
  function runChild(
    args: readonly string[],
    io: { stdin?: Readable; stdout?: (out: Readable) => Promise<unknown> },
    limitMs: number,
  ): Promise<{ code: number | null; failure: null | 'spawn' | 'timeout' }> {
    let child: ChildProcess;
    try {
      child = spawn('sbx', [...args], {
        cwd: process.cwd(),
        env: env(),
        shell: false,
        stdio: [io.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        detached: posix,
        windowsHide: true,
      });
    } catch (error) {
      logger.log('warn', 'vm exec: sbx not started', errorFields(error));
      return Promise.resolve({ code: null, failure: 'spawn' });
    }
    child.stderr?.on('data', () => {});
    child.stderr?.on('error', () => {});
    let spawnFailed = false;
    const exited = new Promise<number | null>((resolve) => {
      child.once('error', (error) => {
        spawnFailed = true;
        logger.log('warn', 'vm exec: sbx failed to run', errorFields(error));
        resolve(null);
      });
      child.once('close', (code) => resolve(code));
    });
    const feeding = new Promise<void>((resolve, reject) => {
      if (io.stdin === undefined || child.stdin === null) {
        resolve();
        return;
      }
      const sink = child.stdin;
      // A broken pipe means the command ended early; its exit status says why.
      sink.on('error', () => resolve());
      io.stdin.on('error', (error) => {
        sink.destroy();
        reject(error instanceof WorkspaceError ? error : failed());
      });
      io.stdin.pipe(sink);
      sink.on('finish', () => resolve());
    });
    const reading: Promise<unknown> =
      child.stdout === null
        ? Promise.resolve()
        : io.stdout !== undefined
          ? io.stdout(child.stdout)
          : Promise.race([
              new Promise<void>((resolve) => {
                child.stdout?.on('data', () => {});
                child.stdout?.on('end', resolve);
                child.stdout?.on('error', () => resolve());
              }),
              exited,
            ]);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ code: null; failure: 'timeout' }>((resolve) => {
      timer = setTimeout(() => {
        killGroup(child);
        logger.log('warn', 'vm exec: timed out', {});
        resolve({ code: null, failure: 'timeout' });
      }, limitMs);
    });
    const all = (async () => {
      try {
        await Promise.all([feeding, reading]);
      } catch (error) {
        // The consumer refused the stream (a hostile tar, a cap): the command is ended.
        killGroup(child);
        child.stdout?.destroy();
        await exited;
        throw error;
      }
      const code = await exited;
      return { code, failure: spawnFailed ? ('spawn' as const) : null };
    })();
    return Promise.race([all, timeout]).finally(() => clearTimeout(timer));
  }

  async function launch(
    projectId: string,
    args: readonly string[],
    options: {
      env: Record<string, string>;
      generation: number;
      policy?: PolicyBinding;
      readyMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ ok: true; child: ChildProcess } | { ok: false; why: LaunchRefusal }> {
    if (!forProject(args, projectId)) return { ok: false, why: 'bad-argv' };
    if (options.signal?.aborted === true) return { ok: false, why: 'cancelled' };
    // A function, not a constant: it is asked again after each await below.
    const cancelled = (): boolean => options.signal?.aborted === true;
    return deps.lock.withExecLock(projectId, async (vm) => {
      // Checked under the lock, right before the spawn: a stop that came while this waited for
      // the lock has already been told nothing runs, so nothing may start now.
      if (cancelled()) {
        logger.log('info', 'vm exec: agent not launched', { why: 'cancelled' });
        return { ok: false as const, why: 'cancelled' as const };
      }
      const refused = refusalOf(vm, options.generation);
      if (refused !== null) {
        logger.log('info', 'vm exec: agent not launched', { why: refused });
        return { ok: false as const, why: refused };
      }
      // ADR-0043 §7: the policy approved at preparation may have changed (a PUT, a failed apply, the
      // owner's global policy) while this waited for the lock: asked again, right before the spawn.
      if (options.policy !== undefined) {
        const verdict = await vm.policyHolds(options.policy);
        if (verdict !== 'holds') {
          const why =
            verdict === 'unverified' ? ('policy-unverified' as const) : ('policy' as const);
          logger.log('info', 'vm exec: agent not launched', { why });
          return { ok: false as const, why };
        }
        // The check awaited sbx: a cancel that came meanwhile has told the lock nothing runs.
        if (cancelled()) {
          logger.log('info', 'vm exec: agent not launched', { why: 'cancelled' });
          return { ok: false as const, why: 'cancelled' as const };
        }
      }
      let child: ChildProcess;
      try {
        child = spawn('sbx', [...args], {
          cwd: process.cwd(),
          // The client reads the values of `-e NAME` from its own environment.
          env: { ...env(), ...options.env },
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: posix,
          windowsHide: true,
        });
      } catch (error) {
        logger.log('warn', 'vm exec: sbx not started', errorFields(error));
        return { ok: false as const, why: 'spawn' as const };
      }
      // Held until the start script says it runs in the VM: from then on this client cannot start
      // a stopped VM any more. A client that ends first, or says nothing in time, is let go too
      // (it is then the runtime's to judge from its exit, which it reads from the child even when
      // the event came before it listened). One that never started (`error` with no pid) fails.
      let notStarted = false;
      await new Promise<void>((resolve) => {
        let seen = '';
        const done = () => {
          clearTimeout(timer);
          child.stderr?.off('data', onData);
          resolve();
        };
        const onData = (chunk: Buffer | string) => {
          seen = (seen + String(chunk)).slice(-4096);
          if (seen.includes(VM_AGENT_READY_MARKER)) done();
        };
        const timer = setTimeout(() => {
          logger.log('warn', 'vm exec: agent did not say it started in time', {});
          killGroup(child);
          done();
        }, options.readyMs ?? defaultReady);
        child.stderr?.on('data', onData);
        child.once('exit', done);
        child.once('error', (error) => {
          if (child.pid === undefined) {
            notStarted = true;
            logger.log('warn', 'vm exec: sbx not started', errorFields(error));
          }
          done();
        });
      });
      if (notStarted) return { ok: false as const, why: 'spawn' as const };
      return { ok: true as const, child };
    });
  }

  return { run, launch };
}

export interface VmExecDeps {
  service: Pick<ProjectVmService, 'ensureRunning'> & VmFolderAccess;
  repo: Pick<ProjectVmRepository, 'get'>;
  /** Every command goes through it. */
  gateway: VmGateway;
  logger?: Logger;
}

export const VM_ARGV: VmArgv = {
  place: sbxVmPlaceArgv,
  overwrite: sbxVmOverwriteArgv,
  remove: sbxVmRemoveArgv,
  snapshot: sbxVmSnapshotArgv,
  maxPaths: VM_OVERWRITE_MAX_PATHS,
};

const failed = (): WorkspaceError =>
  new WorkspaceError('invalid-workspace', "A command in the project's VM did not succeed");

export function createVmExec(deps: VmExecDeps): VmExec {
  const logger = deps.logger ?? silentLogger;
  return {
    workspaceOf: (projectId) => deps.repo.get(projectId)?.workspace,
    ensureRunning: (projectId) => deps.service.ensureRunning(projectId),
    useVm: (projectId, ops) => deps.service.useVm(projectId, ops),
    async run(projectId, args, io = {}) {
      const result = await deps.gateway.run(projectId, args, io);
      if (result.kind === 'refused') {
        logger.log('warn', 'vm exec: command refused', { why: result.why });
        throw new VmRefusedError(
          result.why,
          result.why === 'not-running'
            ? "The project's VM is not running, so the command was not started"
            : result.why === 'stale'
              ? "The project's VM changed, so the command was not started"
              : "A command in the project's VM did not succeed",
        );
      }
      if (result.code !== 0) {
        logger.log('warn', 'vm exec: command failed', {
          exitCode: result.code,
          failure: result.failure,
        });
        throw failed();
      }
    },
  };
}
