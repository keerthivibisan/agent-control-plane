import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import {
  ProjectVmArgvError,
  parseSbxAllowOutput,
  parseSbxList,
  parseSbxPolicyRules,
  type SbxAllowAnswer,
  type SbxPolicyRule,
  type SbxSandbox,
  sbxPolicyAllowArgv,
  sbxPolicyListArgv,
  sbxPolicyRemoveArgv,
  sbxCreateArgv,
  sbxListArgv,
  sbxRemoveArgv,
  sbxStartArgv,
  sbxStopArgv,
  sbxVersionArgv,
} from '@acp/core';
import { managedAgentEnv } from '../control/env.js';
import type { CheckSpawnFn } from '../harness/runner.js';
import { errorFields, silentLogger, type Logger } from '../logger.js';
import type { SbxAvailability, SbxClient, SbxFailure, SbxResult } from './types.js';

/**
 * The `sbx` (Docker Sandboxes) commands the app runs (ADR-0043): is the CLI there, which project
 * VMs exist, and create, start, stop and remove one. Every command is an argument array built by
 * `@acp/core`, started with the check runner's policy: no shell, its own process group, the
 * filtered environment, a time limit. `sbx`'s own output is never logged or stored; only failure
 * kinds and exit codes are.
 */

export interface SbxClientDeps {
  spawn?: CheckSpawnFn;
  /** Source environment before filtering; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Time limit for each command except `create` (default 15 s). */
  timeoutMs?: number;
  /** Time limit for `create`, which may pull the image on the first run (default 10 minutes). */
  createTimeoutMs?: number;
  logger?: Logger;
}

export const SBX_NOT_INSTALLED = 'Docker Sandboxes (sbx) is not installed.';
export const SBX_NO_ANSWER = 'Docker Sandboxes did not answer in time.';
export const SBX_NOT_WORKING = 'Docker Sandboxes is installed but not working.';

const MAX_STDOUT_BYTES = 64 * 1024;
/** A VM's rule list has one entry per allowlist host (up to 100), each a few hundred bytes. */
const MAX_POLICY_STDOUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CREATE_TIMEOUT_MS = 600_000;
// The `vX.Y.Z` token of `sbx version`, with an optional pre-release suffix.
const VERSION_TOKEN = /\bv\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?(?![0-9A-Za-z.])/;

type Command =
  | 'version'
  | 'ls'
  | 'create'
  | 'start'
  | 'stop'
  | 'rm'
  | 'policy-ls'
  | 'policy-allow'
  | 'policy-rm';

interface SbxRun {
  code: number | null;
  stdout: string;
  /** The stdout cap was reached, so the output is incomplete. */
  truncated: boolean;
  /** Why it did not finish normally: not found, could not start, or the time limit. */
  failure: 'not-found' | 'spawn' | 'timeout' | null;
}

const defaultSpawn: CheckSpawnFn = (file, args, options) => nodeSpawn(file, args, options);

export function createSbxClient(deps: SbxClientDeps = {}): SbxClient {
  const spawn = deps.spawn ?? defaultSpawn;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const createTimeoutMs = deps.createTimeoutMs ?? DEFAULT_CREATE_TIMEOUT_MS;
  const logger = deps.logger ?? silentLogger;
  const posix = process.platform !== 'win32';

  function runSbx(
    args: readonly string[],
    limitMs: number,
    maxBytes = MAX_STDOUT_BYTES,
  ): Promise<SbxRun> {
    let child: ChildProcess;
    try {
      child = spawn('sbx', [...args], {
        cwd: process.cwd(),
        env: managedAgentEnv(deps.env ?? process.env),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: posix,
        windowsHide: true,
      });
    } catch (error) {
      logger.log('warn', 'sbx.spawn_failed', errorFields(error));
      return Promise.resolve({ code: null, stdout: '', truncated: false, failure: 'spawn' });
    }
    return new Promise<SbxRun>((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      let settled = false;
      let timedOut = false;
      let failure: SbxRun['failure'] = null;
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({
          code,
          stdout: Buffer.concat(chunks).toString('utf8'),
          truncated,
          failure: timedOut ? 'timeout' : failure,
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          // The whole process group, like a check (detached above): `sbx` may have helpers.
          if (posix && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
        finish(null);
      }, limitMs);
      child.stdout?.on('data', (chunk: Buffer) => {
        const room = maxBytes - size;
        if (chunk.length > room) {
          truncated = true;
          if (room > 0) chunks.push(chunk.subarray(0, room));
          size = maxBytes;
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      // stderr is drained so a chatty `sbx` never blocks on a full pipe, and dropped: it can name
      // paths and is never needed, because a failed stop or remove is judged by `sbx ls` instead.
      child.stderr?.on('data', () => {});
      child.on('error', (error: Error & { code?: unknown }) => {
        if (child.pid !== undefined) return;
        failure = error.code === 'ENOENT' ? 'not-found' : 'spawn';
        if (failure === 'spawn') logger.log('warn', 'sbx.spawn_failed', errorFields(error));
        finish(null);
      });
      child.on('close', (code) => finish(code));
    });
  }

  /** The kind of failure of a finished run, or null when it succeeded (exit 0, nothing cut off). */
  function failureOf(run: SbxRun): SbxFailure | null {
    if (run.failure === 'not-found') return 'not-installed';
    if (run.failure !== null) return run.failure;
    return run.code === 0 ? null : 'exit';
  }

  /** The argument array, or null (logged) for a name or path core would not put in one. */
  function argvOf(command: Command, build: () => string[]): string[] | null {
    try {
      return build();
    } catch (error) {
      const argvError = error instanceof ProjectVmArgvError ? error.code : 'unknown';
      logger.log('warn', 'sbx.command_failed', { command, failure: 'exit', argvError });
      return null;
    }
  }

  /** Runs one command whose success is its exit code; a failure is logged by kind only. */
  async function runChecked(
    command: Command,
    build: () => string[],
    limitMs: number,
  ): Promise<SbxResult<void>> {
    const args = argvOf(command, build);
    if (args === null) return { ok: false, failure: 'exit' };
    const run = await runSbx(args, limitMs);
    const failure = failureOf(run);
    if (failure === null) return { ok: true, value: undefined };
    logger.log('warn', 'sbx.command_failed', { command, failure, exitCode: run.code });
    return { ok: false, failure };
  }

  async function list(): Promise<SbxResult<SbxSandbox[]>> {
    const run = await runSbx(sbxListArgv(), timeoutMs);
    const failure = failureOf(run);
    if (failure !== null) {
      logger.log('warn', 'sbx.command_failed', { command: 'ls', failure, exitCode: run.code });
      return { ok: false, failure };
    }
    // Cut-short output is never parsed: half of a JSON array is not a smaller list.
    const sandboxes = run.truncated ? null : parseSbxList(run.stdout);
    if (sandboxes === null) {
      logger.log('warn', 'sbx.command_failed', { command: 'ls', failure: 'bad-output' });
      return { ok: false, failure: 'bad-output' };
    }
    return { ok: true, value: sandboxes };
  }

  /**
   * Stop and remove succeed when the VM ends up as asked, however `sbx` words it when there was
   * nothing to do. So a non-zero exit is not trusted: the VM's real state is read with `ls`.
   * `done` says whether that state is the wanted one (stopped or gone for stop, gone for remove).
   */
  async function settle(
    command: 'stop' | 'rm',
    name: string,
    build: () => string[],
    done: (status: string | undefined) => boolean,
  ): Promise<SbxResult<void>> {
    // A bad name is refused before anything runs; `ls` must never turn it into "already gone".
    if (argvOf(command, build) === null) return { ok: false, failure: 'exit' };
    const first = await runChecked(command, build, timeoutMs);
    if (first.ok) return first;
    // A missing `sbx`, a timeout or a spawn failure: `ls` cannot settle it.
    if (first.failure !== 'exit') return first;
    const listed = await list();
    if (listed.ok && done(listed.value.find((s) => s.name === name)?.status)) {
      return { ok: true, value: undefined };
    }
    return first;
  }

  async function available(): Promise<SbxAvailability> {
    const run = await runSbx(sbxVersionArgv(), timeoutMs);
    if (run.failure === 'not-found') return { ok: false, reason: SBX_NOT_INSTALLED };
    if (run.failure === 'timeout') return { ok: false, reason: SBX_NO_ANSWER };
    const version = VERSION_TOKEN.exec(run.stdout)?.[0];
    if (run.code !== 0 || run.failure !== null || version === undefined) {
      logger.log('warn', 'sbx.command_failed', {
        command: 'version',
        failure: run.failure ?? 'exit',
        exitCode: run.code,
      });
      return { ok: false, reason: SBX_NOT_WORKING };
    }
    return { ok: true, version };
  }

  /** The rules `sbx policy ls [<vm>]` prints; cut-short or misshapen output is never parsed. */
  async function policyRules(name?: string): Promise<SbxResult<SbxPolicyRule[]>> {
    const args = argvOf('policy-ls', () => sbxPolicyListArgv(name));
    if (args === null) return { ok: false, failure: 'exit' };
    const run = await runSbx(args, timeoutMs, MAX_POLICY_STDOUT_BYTES);
    const failure = failureOf(run);
    if (failure !== null) {
      logger.log('warn', 'sbx.command_failed', {
        command: 'policy-ls',
        failure,
        exitCode: run.code,
      });
      return { ok: false, failure };
    }
    const rules = run.truncated ? null : parseSbxPolicyRules(run.stdout);
    if (rules === null) {
      logger.log('warn', 'sbx.command_failed', { command: 'policy-ls', failure: 'bad-output' });
      return { ok: false, failure: 'bad-output' };
    }
    return { ok: true, value: rules };
  }

  async function policyAllow(name: string, host: string): Promise<SbxResult<SbxAllowAnswer>> {
    const args = argvOf('policy-allow', () => sbxPolicyAllowArgv(name, host));
    if (args === null) return { ok: false, failure: 'exit' };
    const run = await runSbx(args, timeoutMs);
    const failure = failureOf(run);
    if (failure !== null) {
      logger.log('warn', 'sbx.command_failed', {
        command: 'policy-allow',
        failure,
        exitCode: run.code,
      });
      return { ok: false, failure };
    }
    // Success is told by what sbx printed: a rule's id, or that another rule already covers it.
    const answer = run.truncated ? null : parseSbxAllowOutput(run.stdout);
    if (answer === null) {
      logger.log('warn', 'sbx.command_failed', { command: 'policy-allow', failure: 'bad-output' });
      return { ok: false, failure: 'bad-output' };
    }
    return { ok: true, value: answer };
  }

  return {
    available,

    list,

    policyRules,

    policyAllow,

    policyRemove: (name, ruleId) =>
      runChecked('policy-rm', () => sbxPolicyRemoveArgv(name, ruleId), timeoutMs),

    create: (input) => runChecked('create', () => sbxCreateArgv(input), createTimeoutMs),

    start: (name) => runChecked('start', () => sbxStartArgv(name), timeoutMs),

    stop: (name) =>
      settle(
        'stop',
        name,
        () => sbxStopArgv(name),
        // Only a confirmed stop counts: an unknown state (for example `stopping`) could still be
        // running, and the one-running-VM rule depends on this answer.
        (status) => status === 'stopped' || status === undefined,
      ),

    remove: (name) =>
      settle(
        'rm',
        name,
        () => sbxRemoveArgv(name),
        (status) => status === undefined,
      ),
  };
}
