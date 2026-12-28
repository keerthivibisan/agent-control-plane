import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import {
  checkGitArgv,
  containerNetworkFor,
  DEFAULT_EXECUTION,
  DEP_CACHE_KEEP,
  depCacheEnabled,
  depVolumeName,
  DockerArgvError,
  dockerRunArgv,
  HarnessCheckSchema,
  HarnessSetupStepSchema,
  type CheckRun,
  type CheckRunStatus,
  type ContainerNetwork,
  type DockerArgvErrorCode,
  type DockerExecutionSettings,
  type ExecutionSettings,
  type HarnessCheck,
  type HarnessSetupStep,
  type SetupRun,
} from '@acp/core';
import { managedAgentEnv } from '../control/env.js';
import { errorFields, silentLogger, type Logger } from '../logger.js';
import { createDepCacheUse, depCacheKey, type DepCacheUse } from './dep-cache.js';
import { createDockerClient, DOCKER_NOT_RUNNING, type DockerClient } from './docker.js';
import { OutputTail } from './output.js';
import { realDirectory, resolveInside } from './paths.js';

/**
 * Runs a project's harness checks (ADR-0017 §3, the third allowed process kind after `git` and the
 * SDK's `claude`).
 *
 * - `argv[0]` is a bare command name (`^[a-z0-9][a-z0-9._-]*$`) resolved through `PATH`, started
 *   with the argument array and **no shell**: nothing in the manifest is ever parsed as shell text.
 *   The process is started with `child_process.spawn(file, args, { shell: false })`, the primitive
 *   under `execFile`: `execFile` buffers all output (a chatty test suite could hit its buffer cap
 *   and be killed) and cannot start a process group, so a timeout could not stop grandchildren
 *   such as test workers. Argument handling is identical.
 * - `cwd` is the check's folder, resolved through symlinks, inside the given checkout (an agent's
 *   worktree or the temporary main checkout), never anywhere else.
 * - Each check has its own timeout. On timeout the whole process group gets SIGTERM, then SIGKILL.
 * - One check at a time: a runner serialises every `run` call, across runs and projects.
 * - The environment is the server's without `ACP_*` and `GIT_*` (same filter as managed agents).
 * - Only the last 16 KiB of output is kept, redacted (`OutputTail`).
 *
 * Setup steps (ADR-0027 §1) run with exactly the same policy and through the same queue: in order,
 * the first that does not pass stops the rest, and a step that declares `network: true` is
 * refused (never started) unless the project's "Setup may use the network" switch is on.
 *
 * ADR-0041: a project whose owner chose the `docker` backend runs each step and check as its own
 * `docker run --rm` (core's `dockerRunArgv`: no network unless an allowed setup step, no
 * capabilities, limits, the checkout at the same path). Everything above still applies to the
 * `docker` client process. A timeout or stop also runs `docker kill` on the container, since
 * signalling the client does not stop it. If Docker or the image is missing nothing starts, and
 * nothing falls back to the host.
 */

/** The spawn options the runner uses; tests assert `shell: false`. */
export interface CheckSpawnOptions {
  cwd: string;
  env: Record<string, string>;
  shell: false;
  stdio: ['ignore', 'pipe', 'pipe'];
  /** Own process group (POSIX), so a timeout can stop the check's child processes too. */
  detached: boolean;
  windowsHide: true;
}

export type CheckSpawnFn = (
  file: string,
  args: string[],
  options: CheckSpawnOptions,
) => ChildProcess;

export interface CheckRunnerDeps {
  spawn?: CheckSpawnFn;
  /** Source environment before filtering; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
  newId?: () => string;
  /** Time between SIGTERM and SIGKILL after a timeout or stop (default 5 s). */
  killGraceMs?: number;
  logger?: Logger;
  /** ADR-0041: the `docker` commands besides `docker run`; defaults to one over `spawn`. */
  docker?: DockerClient;
  /** ADR-0041 §1: the project's owner-only execution setting; defaults to the host for all. */
  execution?: (projectId: string) => ExecutionSettings;
  /** The ids a container runs as; null where the platform has none (Windows). */
  user?: () => { uid: number; gid: number } | null;
  /**
   * ADR-0045: when each dependency cache volume was last used, which the sweep after a setup run
   * sorts by. Defaults to a record in memory only.
   */
  depCacheUse?: DepCacheUse;
}

export interface RunChecksInput {
  /** Absolute path of the checkout the checks run in (worktree root; manifest paths are relative). */
  root: string;
  checks: readonly HarnessCheck[];
  projectId: string;
  /** The orchestration run, or null for "Run checks now" on the main branch. */
  runId: string | null;
  /** The agent whose worktree this is, or null for the main branch. */
  agentRunId: string | null;
  /** Stops the current check and skips the rest (e.g. the run was cancelled). */
  signal?: AbortSignal;
  /** Called as each check finishes, for live progress. */
  onResult?: (result: CheckRun) => void;
}

export interface RunSetupInput {
  /** Absolute path of the worktree or checkout to prepare (manifest paths are relative to it). */
  root: string;
  steps: readonly HarnessSetupStep[];
  /** ADR-0027 §2: the project's `setupNetwork` switch; off refuses a step with `network: true`. */
  networkAllowed: boolean;
  projectId: string;
  runId: string | null;
  agentRunId: string | null;
  /** The commit the worktree or checkout is at, recorded with each step. */
  commit: string | null;
  signal?: AbortSignal;
  onResult?: (result: SetupRun) => void;
}

export interface CheckRunner {
  /** Runs `checks` in order and resolves with one `CheckRun` per check. Never rejects for a check. */
  run(input: RunChecksInput): Promise<CheckRun[]>;
  /**
   * ADR-0027 §1: runs the setup steps in order until one does not pass (failed, timed out,
   * errored, refused, interrupted) and resolves with one `SetupRun` per step that was tried.
   * Never rejects for a step.
   */
  runSetup(input: RunSetupInput): Promise<SetupRun[]>;
  /**
   * ADR-0041 §6: removes the check containers a crash left behind, for these projects. Queued like
   * a check, so it finishes before any check queued after it starts.
   */
  sweep(projectIds: ReadonlySet<string>): Promise<{ removed: number }>;
}

/** The plain reason a network step was not run (ADR-0027 §2). */
export const NETWORK_REFUSED_NOTE =
  'Not run: this step uses the network, and the project setting "Setup may use the network" is off.';

/**
 * F-2: a check or setup step that is branch-managing git or gh (core's `checkGitArgv`, F-1's
 * command guard) is never started: a check is recorded `error`, a setup step `refused`.
 */
export const BRANCH_CHECK_NOTE =
  'Not run: this check changes branches; the app owns branches and commits.';
export const BRANCH_SETUP_NOTE =
  'Not run: this setup step changes branches; the app owns branches and commits.';

/**
 * The abort reason the check service passes when the app shuts down (WG-F3). Checks it stops are
 * stored as `interrupted`, not as a result: the merge gates run them again after the restart. Any
 * other abort (the run was stopped) keeps its results, `error` and `skipped`, which block.
 */
export class ChecksShutdown extends Error {
  constructor() {
    super('The app is shutting down');
    this.name = 'ChecksShutdown';
  }
}

const byShutdown = (signal: AbortSignal | undefined): boolean =>
  signal?.reason instanceof ChecksShutdown;

/** ADR-0041 §7: why nothing ran in docker mode. A check is recorded `error`, a step `refused`. */
export function dockerUnavailableNote(reason: string): string {
  return `Not run: Docker is not available. ${reason} This project runs its checks in Docker.`;
}
export function dockerImageMissingNote(image: string): string {
  return `Not run: the Docker image '${image}' is not on this computer. Pull or build it, then run again.`;
}
const DOCKER_REFUSAL = /Not run: (?:Docker is not available|the Docker image )/;
export const EXECUTION_UNREADABLE_NOTE =
  "Not run: Docker is not available. The project's execution setting could not be read.";
/** `docker run` exits 125 when Docker itself failed, before the command ran. */
export const DOCKER_RUN_FAILED_NOTE =
  'Docker could not start the container, so there is no result.';
const DOCKER_RUN_FAILED = 125;

function dockerArgvNote(code: DockerArgvErrorCode, what: string): string {
  switch (code) {
    case 'invalid-path':
      return `The ${what} was not run: the checkout's path cannot be mounted into a container (it has a comma, a quote or a line break).`;
    case 'invalid-user':
      return `The ${what} was not run: commands never run as root in a container. Start the app as your own user.`;
    case 'invalid-image':
      return `The ${what} was not run: the project's Docker image setting is not valid.`;
    case 'invalid-argv':
      return `This ${what} is not valid and was not run.`;
    default:
      return `The container for this ${what} could not be prepared, so it was not run.`;
  }
}

/** Where one call's commands run, decided once per call so a run never switches halfway. */
type Backend =
  | { kind: 'host' }
  | { kind: 'docker'; settings: DockerExecutionSettings; user: { uid: number; gid: number } | null }
  | { kind: 'refused'; note: string };
type RunnableBackend = Exclude<Backend, { kind: 'refused' }>;

const defaultUser = (): { uid: number; gid: number } | null =>
  typeof process.getuid === 'function' && typeof process.getgid === 'function'
    ? { uid: process.getuid(), gid: process.getgid() }
    : null;

const DEFAULT_KILL_GRACE_MS = 5000;
const BARE_COMMAND = /^[a-z0-9][a-z0-9._-]*$/;

const defaultSpawn: CheckSpawnFn = (file, args, options) => nodeSpawn(file, args, options);

export function createCheckRunner(deps: CheckRunnerDeps = {}): CheckRunner {
  const spawn = deps.spawn ?? defaultSpawn;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const killGraceMs = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const logger = deps.logger ?? silentLogger;
  const docker =
    deps.docker ?? createDockerClient({ spawn, ...(deps.env && { env: deps.env }), logger });
  const execution = deps.execution ?? (() => DEFAULT_EXECUTION);
  const userIds = deps.user ?? defaultUser;
  const depUse = deps.depCacheUse ?? createDepCacheUse({ now, logger });
  const posix = process.platform !== 'win32';
  let queue: Promise<unknown> = Promise.resolve();

  /**
   * ADR-0041 §7: the call's backend, checked the first time a command would start (never for a
   * call whose commands are all refused or skipped). Fails closed: no setting, no Docker or no
   * image means nothing runs.
   */
  function backendOf(projectId: string): () => Promise<Backend> {
    let pending: Promise<Backend> | null = null;
    const resolve = async (): Promise<Backend> => {
      let settings: ExecutionSettings;
      try {
        settings = execution(projectId);
      } catch (error) {
        logger.log('error', 'harness.execution_setting_unreadable', errorFields(error));
        return { kind: 'refused', note: EXECUTION_UNREADABLE_NOTE };
      }
      if (settings.backend === 'host') return { kind: 'host' };
      const up = await docker.available();
      if (!up.ok) return { kind: 'refused', note: dockerUnavailableNote(up.reason) };
      const image = await docker.imageExists(settings.image);
      if (image === 'missing') {
        return { kind: 'refused', note: dockerImageMissingNote(settings.image) };
      }
      if (image === 'unavailable') {
        return { kind: 'refused', note: dockerUnavailableNote(DOCKER_NOT_RUNNING) };
      }
      return { kind: 'docker', settings, user: userIds() };
    };
    return () => (pending ??= resolve());
  }

  async function runAll(input: RunChecksInput): Promise<CheckRun[]> {
    const backend = backendOf(input.projectId);
    const results: CheckRun[] = [];
    let root: string | null = null;
    let rootProblem: string | null = null;
    try {
      root = await realDirectory(input.root);
    } catch {
      rootProblem = 'The checkout to run the checks in does not exist.';
    }
    const env = managedAgentEnv(deps.env ?? process.env);
    for (const check of input.checks) {
      const startedAt = now().toISOString();
      const base = {
        id: newId(),
        runId: input.runId,
        agentRunId: input.agentRunId,
        projectId: input.projectId,
        checkId: check.id,
        name: check.name,
        required: check.required,
        startedAt,
      };
      let result: CheckRun;
      if (input.signal?.aborted === true) {
        result = byShutdown(input.signal)
          ? finished(base, 'interrupted', null, 0, 'Not run: the app stopped. It runs again.')
          : finished(base, 'skipped', null, 0, 'Not run: the run was stopped.');
      } else if (root === null) {
        result = finished(base, 'error', null, 0, rootProblem ?? 'No checkout.');
      } else {
        result = await runOne(check, root, env, base, input.signal, backend);
      }
      results.push(result);
      input.onResult?.(result);
    }
    return results;
  }

  type Outcome = Pick<CheckRun, 'exitCode' | 'durationMs' | 'outputTail'> & {
    status: 'passed' | 'failed' | 'timed-out' | 'error' | 'interrupted';
  };

  const done = (
    status: Outcome['status'],
    exitCode: number | null,
    durationMs: number,
    note: string,
  ): Outcome => ({ status, exitCode, durationMs, outputTail: new OutputTail().finish([note]) });

  /**
   * ADR-0041 §7: the container could not be prepared, so nothing started. A check records it as
   * `error`; a setup step as `refused` (see `notStartedNotes`).
   */
  const notStartedNotes = new WeakSet<Outcome>();
  const notStarted = (note: string): Outcome => {
    const outcome = done('error', null, 0, note);
    notStartedNotes.add(outcome);
    return outcome;
  };

  /**
   * One command with the ADR-0017 §3 policy (checks and setup steps alike). In docker mode the
   * same policy starts `docker run` for it in a container named `container.name`.
   */
  async function runCommand(
    spec: { argv: readonly string[]; cwd?: string | undefined; timeoutSec: number },
    root: string,
    env: Record<string, string>,
    signal: AbortSignal | undefined,
    what: string,
    backend: RunnableBackend,
    container: {
      name: string;
      network: ContainerNetwork;
      runId: string | null;
      projectId: string;
      /** ADR-0045: a setup step's dependency cache volume; a check never has one. */
      depCache?: { volume: string } | null;
    },
  ): Promise<Outcome> {
    const argv0 = spec.argv[0];
    if (argv0 === undefined || !BARE_COMMAND.test(argv0)) {
      return done('error', null, 0, `This ${what} is not valid and was not run.`);
    }
    const cwd = await resolveInside(root, spec.cwd ?? '.');
    if (cwd === null || !(await isDirectory(cwd))) {
      return done(
        'error',
        null,
        0,
        `The ${what}'s folder (${spec.cwd ?? '.'}) does not exist inside the checkout.`,
      );
    }

    let file = argv0;
    let args = spec.argv.slice(1);
    const inDocker = backend.kind === 'docker';
    if (backend.kind === 'docker') {
      if (backend.user === null) {
        const note = `The ${what} was not run: this computer gives no user id to run the container as.`;
        return notStarted(note);
      }
      try {
        args = dockerRunArgv({
          image: backend.settings.image,
          name: container.name,
          runId: container.runId,
          projectId: container.projectId,
          user: backend.user,
          limits: backend.settings.limits,
          network: container.network,
          root,
          workdir: cwd,
          argv: spec.argv,
          ...(container.depCache !== undefined &&
            container.depCache !== null && { depCache: container.depCache }),
        });
        file = 'docker';
      } catch (error) {
        if (error instanceof DockerArgvError) return notStarted(dockerArgvNote(error.code, what));
        throw error;
      }
    }
    // The preflight and the folder checks above wait on I/O: a stop in that time starts nothing.
    if (signal?.aborted === true) {
      return byShutdown(signal)
        ? done('interrupted', null, 0, 'Not run: the app stopped. It runs again.')
        : done('error', null, 0, 'Not run: the run was stopped.');
    }

    const started = performance.now();
    const tail = new OutputTail();
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        cwd,
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: posix,
        windowsHide: true,
      });
    } catch (error) {
      logger.log('warn', 'harness.check_spawn_failed', errorFields(error));
      return done('error', null, 0, `The command '${file}' could not be started.`);
    }

    return new Promise<Outcome>((resolve) => {
      let settled = false;
      let stoppedBy: 'timeout' | 'abort' | null = null;
      let spawnError: (Error & { code?: unknown }) | null = null;
      let killing: Promise<boolean> = Promise.resolve(true);
      const timers: NodeJS.Timeout[] = [];

      const settle = (code: number | null, sig: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        signal?.removeEventListener('abort', onAbort);
        child.stdout?.destroy();
        child.stderr?.destroy();
        const durationMs = Math.max(0, Math.round(performance.now() - started));
        const notes: string[] = [];
        let status: Outcome['status'];
        let exitCode: number | null = null;
        if (spawnError !== null) {
          status = 'error';
          notes.push(
            spawnError.code === 'ENOENT'
              ? `The command '${file}' was not found on PATH.`
              : `The command '${file}' could not be started.`,
          );
        } else if (stoppedBy === 'timeout') {
          status = 'timed-out';
          notes.push(`Stopped after ${spec.timeoutSec} s: the time limit was reached.`);
        } else if (stoppedBy === 'abort' && byShutdown(signal)) {
          status = 'interrupted';
          notes.push('Stopped when the app stopped, so there is no result. It runs again.');
        } else if (stoppedBy === 'abort') {
          status = 'error';
          notes.push('Stopped before it finished: the run was stopped.');
        } else if (code === 0) {
          status = 'passed';
          exitCode = 0;
        } else if (inDocker && code === DOCKER_RUN_FAILED) {
          // Docker's own failure, not the project's command: never recorded as a failed check.
          status = 'error';
          notes.push(DOCKER_RUN_FAILED_NOTE);
        } else {
          status = 'failed';
          exitCode = code;
          if (code === null && sig !== null) notes.push(`The command was ended by signal ${sig}.`);
        }
        const finish = (): void =>
          resolve({ status, exitCode, durationMs, outputTail: tail.finish(notes) });
        if (!inDocker || stoppedBy === null) {
          finish();
          return;
        }
        // ADR-0041 §5: `--rm` removes a container that exited, but one the app stopped may still
        // run. The result (and with it the queue and the checkout) waits until Docker has stopped
        // and removed it; each docker command has its own time limit.
        void (async () => {
          await killing;
          if (!(await docker.remove(container.name))) {
            notes.push(
              'Docker did not confirm the container was removed; it may still be running.',
            );
          }
          finish();
        })();
      };

      const kill = (sig: NodeJS.Signals): void => {
        const pid = child.pid;
        try {
          // A negative pid signals the whole process group the command leads (detached above).
          if (posix && pid !== undefined) process.kill(-pid, sig);
          else child.kill(sig);
        } catch {
          // Already gone.
        }
      };
      const stop = (why: 'timeout' | 'abort'): void => {
        if (settled || stoppedBy !== null) return;
        stoppedBy = why;
        // ADR-0041 §5: signalling the docker client does not stop its container.
        if (inDocker) killing = docker.kill(container.name);
        kill('SIGTERM');
        timers.push(
          setTimeout(() => {
            kill('SIGKILL');
            // If something still holds the pipes open, give up waiting for them.
            timers.push(setTimeout(() => settle(null, 'SIGKILL'), killGraceMs));
          }, killGraceMs),
        );
      };
      const onAbort = (): void => stop('abort');

      child.stdout?.on('data', (chunk: Buffer) => tail.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => tail.push(chunk));
      child.on('error', (error: Error & { code?: unknown }) => {
        // Only a failed start reaches here before exit; later errors (a failed kill) are ignored.
        if (child.pid === undefined) {
          spawnError = error;
          settle(null, null);
        }
      });
      child.on('close', (code, sig) => settle(code, sig));
      timers.push(setTimeout(() => stop('timeout'), spec.timeoutSec * 1000));
      if (signal !== undefined) {
        if (signal.aborted) stop('abort');
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async function runOne(
    check: HarnessCheck,
    root: string,
    env: Record<string, string>,
    base: Omit<CheckRun, 'status' | 'exitCode' | 'durationMs' | 'outputTail'>,
    signal: AbortSignal | undefined,
    backendFor: () => Promise<Backend>,
  ): Promise<CheckRun> {
    // Defence in depth: the manifest was validated when read, but the runner never trusts that.
    if (!HarnessCheckSchema.safeParse(check).success) {
      return finished(base, 'error', null, 0, 'This check is not valid and was not run.');
    }
    // F-2: never started, wherever it runs (a worktree, a tip checkout, the main branch).
    if (checkGitArgv(check.argv) !== null) {
      return finished(base, 'error', null, 0, BRANCH_CHECK_NOTE);
    }
    const backend = await backendFor();
    if (backend.kind === 'refused') return finished(base, 'error', null, 0, backend.note);
    const container = {
      name: `acp-check-${base.id}`,
      // ADR-0041 §4: a check never gets a network.
      network: 'none' as const,
      runId: base.runId,
      projectId: base.projectId,
    };
    return {
      ...base,
      ...(await runCommand(check, root, env, signal, 'check', backend, container)),
    };
  }

  /**
   * ADR-0045: the volume a setup call's steps share, made ready once on the first step that
   * runs. Null (no cache, the steps still run) when the setting is off, the checkout has no
   * lockfile, or the volume could not be made ready. It never falls back to the host.
   */
  async function prepareDepCache(
    backend: RunnableBackend,
    root: string,
    projectId: string,
  ): Promise<{ volume: string } | null> {
    if (backend.kind !== 'docker' || !depCacheEnabled(backend.settings)) return null;
    if (backend.user === null) return null;
    const key = await depCacheKey(root);
    if (key === null) return null;
    let volume: string;
    try {
      volume = depVolumeName(projectId, key);
    } catch (error) {
      logger.log('warn', 'harness.dep_cache_not_used', {
        code: error instanceof DockerArgvError ? error.code : 'unknown',
      });
      return null;
    }
    const ready = await docker.prepareDepVolume({
      projectId,
      volume,
      image: backend.settings.image,
      user: backend.user,
      name: `acp-check-${newId()}`,
    });
    if (!ready) {
      logger.log('warn', 'harness.dep_cache_not_used', { code: 'volume-not-ready' });
      return null;
    }
    depUse.touch(volume);
    return { volume };
  }

  async function setupAll(input: RunSetupInput): Promise<SetupRun[]> {
    const results: SetupRun[] = [];
    let cache: Promise<{ volume: string } | null> | null = null;
    let root: string | null;
    try {
      root = await realDirectory(input.root);
    } catch {
      root = null;
    }
    const env = managedAgentEnv(deps.env ?? process.env);
    const backendFor = backendOf(input.projectId);
    for (const step of input.steps) {
      const base = {
        id: newId(),
        projectId: input.projectId,
        runId: input.runId,
        agentRunId: input.agentRunId,
        stepId: step.id,
        name: step.name,
        startedAt: now().toISOString(),
        commit: input.commit,
      };
      let outcome: Omit<SetupRun, keyof typeof base>;
      if (input.signal?.aborted === true) {
        outcome = byShutdown(input.signal)
          ? done('interrupted', null, 0, 'Not run: the app stopped.')
          : done('error', null, 0, 'Not run: the run was stopped.');
      } else if (root === null) {
        outcome = done('error', null, 0, 'The checkout to prepare does not exist.');
      } else if (!HarnessSetupStepSchema.safeParse(step).success) {
        outcome = done('error', null, 0, 'This setup step is not valid and was not run.');
      } else if (checkGitArgv(step.argv) !== null) {
        // F-2: never started; like any refusal, it stops the rest of the setup.
        outcome = {
          status: 'refused',
          exitCode: null,
          durationMs: 0,
          outputTail: new OutputTail().finish([BRANCH_SETUP_NOTE]),
        };
      } else if (step.network === true && !input.networkAllowed) {
        // ADR-0027 §2: never started, so nothing reached the network.
        outcome = {
          status: 'refused',
          exitCode: null,
          durationMs: 0,
          outputTail: new OutputTail().finish([NETWORK_REFUSED_NOTE]),
        };
      } else {
        const backend = await backendFor();
        if (backend.kind === 'refused') {
          // ADR-0041 §7: Docker or its image is missing; like any refusal, it stops the setup.
          outcome = {
            status: 'refused',
            exitCode: null,
            durationMs: 0,
            outputTail: new OutputTail().finish([backend.note]),
          };
        } else {
          const network = containerNetworkFor({
            kind: 'setup',
            stepNetwork: step.network === true,
            setupNetworkAllowed: input.networkAllowed,
            setting: backend.kind === 'docker' ? backend.settings.network : 'none',
          });
          const depCache = await (cache ??= prepareDepCache(backend, root, input.projectId));
          const ran = await runCommand(step, root, env, input.signal, 'setup step', backend, {
            name: `acp-check-${base.id}`,
            network,
            runId: base.runId,
            projectId: base.projectId,
            depCache,
          });
          outcome = notStartedNotes.has(ran) ? { ...ran, status: 'refused' } : ran;
        }
      }
      const result: SetupRun = { ...base, ...outcome };
      results.push(result);
      input.onResult?.(result);
      // The first step that does not pass stops the setup (ADR-0027 §1).
      if (result.status !== 'passed') break;
    }
    // ADR-0045 §4: after a setup run that used a cache, keep the project's newest two volumes.
    if (cache !== null && (await cache) !== null) {
      try {
        const swept = await docker.sweepDepVolumes(
          input.projectId,
          (volume) => depUse.lastUsed(volume),
          DEP_CACHE_KEEP,
        );
        depUse.forget(swept.removed);
      } catch (error) {
        logger.log('warn', 'harness.dep_cache_sweep_failed', errorFields(error));
      }
    }
    return results;
  }

  return {
    run(input) {
      const next = queue.then(() => runAll(input));
      // The queue continues whatever happens to one call.
      queue = next.catch(() => undefined);
      return next;
    },
    runSetup(input) {
      // The same queue as checks: one command at a time across runs and projects.
      const next = queue.then(() => setupAll(input));
      queue = next.catch(() => undefined);
      return next;
    },
    sweep(projectIds) {
      const next = queue.then(() => docker.sweep(projectIds));
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

function finished(
  base: Omit<CheckRun, 'status' | 'exitCode' | 'durationMs' | 'outputTail'>,
  status: CheckRunStatus,
  exitCode: number | null,
  durationMs: number,
  note: string,
): CheckRun {
  return { ...base, status, exitCode, durationMs, outputTail: new OutputTail().finish([note]) };
}

/**
 * ADR-0027 §1: the checks of a checkout whose setup did not pass, recorded as not run (`skipped`,
 * which never counts as a pass) with a plain note saying why. When the app stopped during the
 * setup they are `interrupted` instead (WG-F3: no result, so the merge gates run them again).
 */
export function checksNotRun(
  input: Pick<RunChecksInput, 'checks' | 'projectId' | 'runId' | 'agentRunId'>,
  failedStep: Pick<SetupRun, 'name' | 'status' | 'exitCode'> &
    Partial<Pick<SetupRun, 'outputTail'>>,
  now: () => Date = () => new Date(),
  newId: () => string = randomUUID,
): CheckRun[] {
  const status = failedStep.status === 'interrupted' ? 'interrupted' : 'skipped';
  const note = `Not run: ${setupFailureNote(failedStep)}`;
  return input.checks.map((check) =>
    finished(
      {
        id: newId(),
        runId: input.runId,
        agentRunId: input.agentRunId,
        projectId: input.projectId,
        checkId: check.id,
        name: check.name,
        required: check.required,
        startedAt: now().toISOString(),
      },
      status,
      null,
      0,
      note,
    ),
  );
}

/** The plain sentence for a setup step that did not pass (the ticket, the lead, skipped checks). */
export function setupFailureNote(
  failed: Pick<SetupRun, 'name' | 'status' | 'exitCode'> & Partial<Pick<SetupRun, 'outputTail'>>,
): string {
  const how =
    failed.status === 'refused'
      ? failed.outputTail?.includes(BRANCH_SETUP_NOTE) === true
        ? 'was not run: it changes branches, and the app owns branches and commits'
        : // Without the output (older callers), a refusal was always the network switch.
          failed.outputTail === undefined || failed.outputTail.includes(NETWORK_REFUSED_NOTE)
          ? 'was not run: it uses the network, and "Setup may use the network" is off'
          : DOCKER_REFUSAL.test(failed.outputTail ?? '')
            ? 'was not run: Docker or its image is not available'
            : 'was not run: its container could not be prepared'
      : failed.status === 'timed-out'
        ? 'timed out'
        : failed.status === 'failed'
          ? `failed${failed.exitCode === null ? '' : ` (exit ${failed.exitCode})`}`
          : failed.status === 'interrupted'
            ? 'was interrupted'
            : 'could not run';
  return `Setup step '${failed.name}' ${how}.`;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
