import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { join } from 'node:path';
import {
  ProjectVmArgvError,
  VM_AGENT_NOTHING_ALIVE,
  VM_AGENT_RUN_ID,
  isPathInside,
  sbxAgentExecArgv,
  sbxAgentPrepareArgv,
  sbxAgentStopArgv,
  type AgentVmSpec,
} from '@acp/core';
import type { VmSpawner } from '@acp/adapter-claude-code';
import type { ProjectVmRepository } from '@acp/db';
import { errorFields, silentLogger, type Logger } from '../logger.js';
import {
  STOP_UNCONFIRMED_REASON,
  type ProjectVmService,
  type VmAgentRuntime,
  type VmExecLock,
} from './types.js';
import type { PolicyBinding } from './policy-enforcer.js';
import { createVmGateway, type VmGateway, type VmSpawnFn } from './vm-exec.js';

export type { VmSpawnFn } from './vm-exec.js';

/**
 * ADR-0043 (proposed) phase 2b: where an agent runs when its project has a VM. `prepare` makes the
 * VM ready for one agent (running, with the agent's own config folder), `spawn` is the adapter's
 * `VmSpawner` (the SDK talks to `claude` inside the VM over the `sbx exec` client's stdio), and
 * `stop` ends the agent's whole process group inside the VM, which killing the client does not.
 *
 * Rules kept here:
 * - every `sbx` command is an argument array from `@acp/core`, `shell: false`, its own process
 *   group; `sbx`'s output is drained and dropped, never logged and never put in an answer;
 * - the VM never receives a token. The owner's sign-in lives in the `sbx` proxy; the VM holds only
 *   a placeholder. So `ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_TOKEN` and anything named like a secret
 *   neither passes into the VM (`-e NAME`) nor stays in the `sbx` client's own environment;
 * - the values of the passed names live only in the `sbx` client's environment, never in argv;
 * - a refused spawn still answers with a process that fails at once, so the SDK reports an error
 *   instead of the server throwing;
 * - every turn of an agent has its own identity in the VM, `<agent run id>-<16 hex>`, which names
 *   its process-group file: a late stop of one turn can never end the next turn;
 * - a release always asks the VM to end what the agent started, also after a clean exit of its
 *   client: TERM to the agent's process group and cgroup, KILL after the grace period only if
 *   something is left (the stop script says when nothing is, and then no grace is waited). The
 *   agent has `sudo` in its VM, so this containment is advisory: the host's guarantees (the
 *   snapshot seal, host-only checks) never depend on it.
 * - every `sbx exec` goes through the exec gateway (`vm-exec.ts`, ADR-0043 §6): nothing starts
 *   unless the VM runs, asked under the lock of VM switching, and an agent is launched only in
 *   the VM generation it was prepared in;
 * - a live client is the agent: it is confirmed gone when the client exits or the VM is stopped
 *   (a client that outlives TERM and KILL gets the whole VM stopped). After its client ended, a
 *   turn is confirmed gone only when the stop script, asked again after the KILL, finds nothing
 *   left (advisory: the agent has sudo), or when the VM is not running. Otherwise the turn joins
 *   the project's registry of unconfirmed stops: no agent of the project is prepared until the
 *   retry (this runtime's, ending in `sbx stop`) confirms it.
 */

export interface VmAgentRuntimeDeps {
  service: ProjectVmService & VmExecLock;
  repo: ProjectVmRepository;
  /** ADR-0043 §6: every `sbx exec` goes through it. Default: one over `service`'s lock. */
  gateway?: VmGateway;
  /** The spawn of the default gateway. Tests replace it. */
  spawn?: VmSpawnFn;
  /** Source environment before filtering; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  logger?: Logger;
  /** Time between the TERM and the KILL of a stop (default 5 s). */
  graceMs?: number;
  /** Waits `ms`; tests replace it so no test waits on a clock. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Time limit of each stop and prepare command (default 10 s and 20 s). */
  timeoutMs?: number;
  /** The 16 hex characters that make each turn's identity unique. Default: random. */
  nonce?: () => string;
}

const DEFAULT_GRACE_MS = 5_000;
/** One `sbx exec` of a stop or a prepare: both are short, fixed scripts. */
const STOP_TIMEOUT_MS = 10_000;
const PREPARE_TIMEOUT_MS = 20_000;

/**
 * The SDK's own switches for the CLI. A name is passed only when it matches this and is not
 * secret-like. `CLAUDE_CODE_USE_*` would point the CLI at another provider instead of the proxy.
 */
const SDK_FLAG = /^(?:CLAUDE_CODE_|CLAUDE_AGENT_SDK_)[A-Z0-9_]{1,52}$/;
const PROVIDER_SWITCH = /^CLAUDE_CODE_USE_/;
const SECRET_NAME = /TOKEN|SECRET|PASSW|CREDENTIAL|KEY|AUTH/i;
const MAX_ENV_NAME = 64;
const MAX_ENV_VALUE = 32 * 1024;
/** A turn's identity in the VM: the agent run id, a hyphen and 16 hex characters. */
const TURN_ID = /^(.+)-[0-9a-f]{16}$/;
const TURN_SUFFIX = 17;
const MAX_FORCED_STOPS = 3;

function isSecretName(name: string): boolean {
  return name.toUpperCase().startsWith('ANTHROPIC_') || SECRET_NAME.test(name);
}

/** The reason strings are the app's own: never `sbx` output, never a path or a value. */
const REASON = {
  badRunId: 'This agent run id cannot be used in a VM.',
  prepare: "The agent's folder in the VM could not be prepared.",
  prepareArgs: "The agent's folder path cannot be used in the VM.",
  unknownVm: "This project's VM is not known to the app.",
  badConfigDir: "The agent's config folder is not the one the app made for it in the VM.",
  wrongConfigDir: 'The agent asked for a config folder other than its own.',
  outsideWorkspace: "The agent's folder is outside the project's VM folder.",
  badArgs: 'The agent cannot be started in the VM with these arguments.',
  noStreams: 'The VM client gave no way to talk to the agent.',
  spawn: 'The VM client could not be started.',
  notPrepared: 'This agent turn was not prepared in its VM.',
  vmChanged:
    "The project's VM was stopped or restarted since the agent was prepared; it is prepared again on its next turn.",
  cancelled: 'The agent was stopped before it started in the VM.',
  policyChanged:
    "The project's network policy changed, or could not be confirmed, before the agent started; it is prepared again on its next turn.",
  policyUnverified:
    "The project's network policy could not be checked just before the agent started, so it was not started. Try again.",
} as const;

const posix = process.platform !== 'win32';

type Signal = 'SIGTERM' | 'SIGKILL';

type Listener = (...args: never[]) => void;

interface LiveClient {
  child: ChildProcess;
  /** Settles when the client has exited (or never started). */
  exited: Promise<void>;
}

/**
 * `on`, `once` and `off` of a spawned process, over an emitter. The SDK only uses `exit` and
 * `error`; a listener's own parameter types are the SDK's, so they are not restated here.
 */
function forwardEvents(emitter: EventEmitter, failure?: FailureSlot) {
  const widen = (listener: Listener) => listener as (...args: unknown[]) => void;
  /** A failure that happened before anyone listened is told to the first `error` listener. */
  const replay = (event: string) => {
    if (event !== 'error' || failure?.error === undefined || failure.told) return;
    const error = failure.error;
    failure.told = true;
    setImmediate(() => emitter.emit('error', error));
  };
  /** An `exit` listener that comes after the exit is told it at once: it would wait forever. */
  const late = (event: string, listener: Listener): boolean => {
    const exit = failure?.exit;
    if (event !== 'exit' || exit === undefined) return false;
    setImmediate(() => widen(listener)(exit.code, exit.signal));
    return true;
  };
  return {
    on(event: string, listener: Listener): void {
      if (late(event, listener)) return;
      emitter.on(event, widen(listener));
      replay(event);
    },
    once(event: string, listener: Listener): void {
      if (late(event, listener)) return;
      emitter.once(event, widen(listener));
      replay(event);
    },
    off(event: string, listener: Listener): void {
      emitter.off(event, widen(listener));
    },
  };
}

/**
 * A process that fails at once, like a program that did not start: its streams end, and it emits
 * one `error` (the SDK turns that into "Failed to spawn Claude Code process: <reason>").
 */
/** The one failure of a process the runtime answers with, and whether a listener was told. */
interface FailureSlot {
  error: Error | undefined;
  told: boolean;
  /** The client's exit, once emitted: replayed to an `exit` listener that comes later. */
  exit?: { code: number | null; signal: NodeJS.Signals | null };
}

/** Emits `error` to the listeners there are, or keeps it for the first that comes. */
function failWith(events: EventEmitter, slot: FailureSlot, error: Error): void {
  slot.error = error;
  if (events.listenerCount('error') > 0) {
    slot.told = true;
    events.emit('error', error);
  }
}

function failedProcess(reason: string): ReturnType<VmSpawner> {
  const events = new EventEmitter();
  const slot: FailureSlot = { error: undefined, told: false };
  const stdin = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const stdout = new PassThrough();
  stdout.end();
  // Never emitted without a listener (it would throw); the SDK always listens.
  setImmediate(() => failWith(events, slot, new Error(reason)));
  return {
    stdin,
    stdout,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill: () => false,
    ...forwardEvents(events, slot),
  };
}

export function createVmAgentRuntime(deps: VmAgentRuntimeDeps): VmAgentRuntime {
  const { service, repo } = deps;
  const logger = deps.logger ?? silentLogger;
  const gateway =
    deps.gateway ??
    createVmGateway({
      lock: service,
      ...(deps.spawn !== undefined && { spawn: deps.spawn }),
      ...(deps.env !== undefined && { env: deps.env }),
      logger,
    });
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const newNonce = deps.nonce ?? (() => randomBytes(8).toString('hex'));
  const stopTimeoutMs = deps.timeoutMs ?? STOP_TIMEOUT_MS;
  const prepareTimeoutMs = deps.timeoutMs ?? PREPARE_TIMEOUT_MS;

  /** The latest spawn of each agent, so a late stop of an earlier turn cannot end a later one. */
  const latest = new Map<string, symbol>();
  /** The stop in progress for each agent turn, so a second request joins it. */
  const stopping = new Map<string, Promise<{ stopped: boolean }>>();
  /** The `sbx exec` clients still alive, by agent turn: the only trusted sign that it still runs. */
  const clients = new Map<string, Set<LiveClient>>();
  /**
   * How the last client of each agent turn ended, until its stop is confirmed: `status` is a
   * clean finish (it exited with a status of its own), `signal` a client that was killed.
   */
  const ended = new Map<string, 'status' | 'signal'>();
  /** The VM generation each turn was prepared in (`VmExecLock`): a launch in another is refused. */
  const generations = new Map<string, number>();
  /**
   * ADR-0043 §7: the policy each turn was prepared under (absent: the app has no enforcer). The
   * gateway checks it again under its launch lock, right before the spawn.
   */
  const policies = new Map<string, PolicyBinding>();
  /**
   * ADR-0043: the turns whose stop is not confirmed, for every caller (runs and the assistant
   * alike): no agent of their project is prepared until each is confirmed gone, and every retry
   * (`stop` again, `retryUnconfirmed`) is this runtime's, ending in `sbx stop` of the VM.
   */
  const unconfirmed = new Map<string, { vm: AgentVmSpec; projectId: string }>();
  /** Turns confirmed gone: a later `stop` of one answers at once. */
  const confirmed = new Set<string>();
  /**
   * The launches of each turn still waiting in the gateway (for the lock, or for the client to
   * start): a stop cancels them, and waits for each to be settled (refused, or attached), before
   * it says anything. Otherwise it could confirm the turn gone and the queued launch start next.
   */
  const pending = new Map<string, Set<{ cancel: AbortController; settled: Promise<void> }>>();

  /** Cancels the turn's queued launches; resolves once none of them can still start a client. */
  async function cancelLaunches(key: string): Promise<void> {
    const queued = [...(pending.get(key) ?? [])];
    for (const launch of queued) launch.cancel.abort();
    await Promise.all(queued.map((launch) => launch.settled));
  }

  const keyOf = (vm: AgentVmSpec): string => `${vm.vmName}\0${vm.agentRunId}`;
  /** Whether a client of the turn is alive. */
  const liveOf = (key: string): boolean =>
    [...(clients.get(key) ?? [])].some(
      (c) => c.child.exitCode === null && c.child.signalCode === null,
    );
  const recordOf = (vmName: string) => repo.list().find((r) => r.name === vmName);

  /** Sends a signal to the client and the helpers in its own group. */
  function killClient(child: ChildProcess, signal: Signal): boolean {
    try {
      if (posix && child.pid !== undefined && child.pid > 1) process.kill(-child.pid, signal);
    } catch {
      // The group is already gone.
    }
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }

  /** True when every client of the agent turn has exited, within `ms`. */
  async function clientsGone(key: string, ms: number): Promise<boolean> {
    const alive = clients.get(key);
    if (alive === undefined || alive.size === 0) return true;
    const gone = Promise.all([...alive].map((c) => c.exited)).then(() => true);
    return await Promise.race([gone, sleep(ms).then(() => false)]);
  }

  /** Ends the host side of the agent turn: only after the VM is known to be stopped. */
  function killClients(key: string): void {
    for (const client of clients.get(key) ?? []) killClient(client.child, 'SIGKILL');
  }

  type StopStep = 'gone' | 'nothing-alive' | 'sent' | 'failed' | 'unknown';

  /**
   * One stop script through the gateway. `gone`: the VM is not running (asked under the lock), so
   * neither is the agent, and nothing was started. `nothing-alive`: the TERM script found no
   * process of the agent. `failed`: refused for another reason, or the script did not succeed.
   */
  async function stopStep(
    projectId: string,
    vm: AgentVmSpec,
    signal: 'TERM' | 'KILL',
  ): Promise<StopStep> {
    let args: string[];
    try {
      args = sbxAgentStopArgv({ name: vm.vmName, agentRunId: vm.agentRunId, signal });
    } catch (error) {
      const argvError = error instanceof ProjectVmArgvError ? error.code : 'unknown';
      logger.log('warn', 'vm agent: stop refused', { argvError });
      return 'failed';
    }
    const result = await gateway.run(projectId, args, { timeoutMs: stopTimeoutMs });
    if (result.kind === 'refused') {
      if (result.why === 'not-running') {
        logger.log('info', 'vm agent: stop skipped, vm not running', { signal });
        return 'gone';
      }
      if (result.why === 'unknown') {
        logger.log('warn', 'vm agent: stop not started, vm state unknown', { signal });
        return 'unknown';
      }
      logger.log('warn', 'vm agent: stop not started', { signal, why: result.why });
      return 'failed';
    }
    if (result.code === 0) return 'sent';
    if (signal === 'TERM' && result.code === VM_AGENT_NOTHING_ALIVE) return 'nothing-alive';
    logger.log('warn', 'vm agent: stop failed', {
      signal,
      exitCode: result.code,
      failure: result.failure,
    });
    return 'failed';
  }

  /** Stops the project's VM (the only trusted end of an agent), up to `MAX_FORCED_STOPS` times. */
  async function forceStopVm(key: string, projectId: string): Promise<{ stopped: boolean }> {
    logger.log('warn', 'vm agent: not confirmed gone, stopping the vm');
    for (let attempt = 1; attempt <= MAX_FORCED_STOPS; attempt++) {
      if (attempt > 1) await sleep(graceMs);
      if (await service.forceStop(projectId)) {
        killClients(key);
        return { stopped: true };
      }
    }
    logger.log('error', 'vm agent: could not be stopped, vm not stopped');
    return { stopped: false };
  }

  async function stopNow(vm: AgentVmSpec, retry: boolean): Promise<{ stopped: boolean }> {
    const key = keyOf(vm);
    const live = liveOf(key);
    // A turn that never ran (its launch was refused) has nothing in the VM.
    if (!live && !ended.has(key)) return { stopped: true };
    const projectId = recordOf(vm.vmName)?.projectId;
    // No record: the VM is gone, and the agent with it.
    if (projectId === undefined) {
      killClients(key);
      return { stopped: true };
    }
    // A client that is alive is the agent. One that exited with a status of its own says the
    // session is over, but what the CLI started may still run; one killed by a signal says
    // nothing. Both of those need the script to confirm nothing of the agent is left.
    const term = await stopStep(projectId, vm, 'TERM');
    if (term === 'gone') {
      killClients(key);
      return { stopped: true };
    }
    // sbx cannot say whether the VM runs: nothing is proven, nothing is started; asked again later.
    if (term === 'unknown') return { stopped: false };
    if (term === 'nothing-alive' && !live && ended.get(key) === 'status') return { stopped: true };
    await sleep(graceMs);
    const kill = await stopStep(projectId, vm, 'KILL');
    if (kill === 'gone') {
      killClients(key);
      return { stopped: true };
    }
    if (kill === 'unknown') return { stopped: false };
    if (live) {
      // The group file is the agent's to delete or forge, so the commands above prove nothing.
      // The host's `sbx exec` client lives as long as the agent's session: if it is still there,
      // the agent is, and the only trusted way to end it is to stop the VM.
      if (await clientsGone(key, graceMs)) return { stopped: true };
      return forceStopVm(key, projectId);
    }
    // The client is gone; a clean exit or a killed client is confirmed only by the script saying
    // nothing is left after the KILL. A failed or not confirming script keeps the stop
    // unconfirmed: the caller keeps its hold, and the retry stops the VM.
    const probe = await stopStep(projectId, vm, 'TERM');
    if (probe === 'gone' || probe === 'nothing-alive') return { stopped: true };
    return retry ? forceStopVm(key, projectId) : { stopped: false };
  }

  async function stop(vm: AgentVmSpec): Promise<{ stopped: boolean }> {
    try {
      const key = keyOf(vm);
      if (confirmed.has(key)) return { stopped: true };
      const running = stopping.get(key);
      if (running !== undefined) {
        const joined = await running;
        // A launch queued after that stop cancelled the turn's launches: this stop covers it too.
        if (joined.stopped && (pending.has(key) || liveOf(key))) return await stop(vm);
        return joined;
      }
      const done = (async () => {
        // A launch still queued is cancelled first, so it never starts after this answer.
        await cancelLaunches(key);
        return stopNow(vm, unconfirmed.has(key));
      })().catch((error: unknown) => {
        logger.log('warn', 'vm agent: stop failed', errorFields(error));
        return { stopped: false };
      });
      stopping.set(key, done);
      try {
        const result = await done;
        if (result.stopped) {
          unconfirmed.delete(key);
          confirmed.add(key);
          ended.delete(key);
          generations.delete(key);
          policies.delete(key);
        } else {
          const projectId = recordOf(vm.vmName)?.projectId;
          if (projectId !== undefined) unconfirmed.set(key, { vm, projectId });
        }
        return result;
      } finally {
        if (stopping.get(key) === done) stopping.delete(key);
      }
    } catch (error) {
      logger.log('warn', 'vm agent: stop failed', errorFields(error));
      return { stopped: false };
    }
  }

  function stopUnconfirmed(projectId: string): boolean {
    for (const entry of unconfirmed.values()) if (entry.projectId === projectId) return true;
    return false;
  }

  function retryUnconfirmed(): void {
    for (const entry of [...unconfirmed.values()]) void stop(entry.vm);
  }

  /**
   * The names (and values) that pass into the VM: `CLAUDE_CONFIG_DIR`, always the agent's own, and
   * the SDK's own switches. A value that is a host path passes only inside the VM's workspace.
   */
  function passedEnv(
    request: Readonly<Record<string, string | undefined>>,
    workspace: string,
    configDir: string,
  ): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of Object.keys(request).sort()) {
      const value = request[key];
      if (value === undefined || key === 'CLAUDE_CONFIG_DIR') continue;
      if (key.length > MAX_ENV_NAME || !SDK_FLAG.test(key)) continue;
      if (isSecretName(key) || PROVIDER_SWITCH.test(key)) continue;
      if (value.length > MAX_ENV_VALUE || value.includes('\n') || value.includes('\0')) continue;
      if (value.startsWith('/') && !isPathInside(workspace, value)) continue;
      out[key] = value;
    }
    out.CLAUDE_CONFIG_DIR = configDir;
    return out;
  }

  /** What the spawn may run, or the app's sentence for why it may not. */
  function check(
    vm: AgentVmSpec,
    request: Parameters<VmSpawner>[1],
  ): { ok: true; workspace: string } | { ok: false; reason: string } {
    if (!VM_AGENT_RUN_ID.test(vm.agentRunId)) return { ok: false, reason: REASON.badRunId };
    // The turn's identity is the agent's own id plus a nonce; its config folder has only the id.
    const agentId = TURN_ID.exec(vm.agentRunId)?.[1];
    if (agentId === undefined) return { ok: false, reason: REASON.badRunId };
    const record = recordOf(vm.vmName);
    if (record === undefined) return { ok: false, reason: REASON.unknownVm };
    const workspace = record.workspace;
    // The folder `prepare` made, nowhere else: the same id, inside the project's own folder.
    if (vm.configDir !== join(workspace, 'claude', agentId)) {
      return { ok: false, reason: REASON.badConfigDir };
    }
    const requested = request.env.CLAUDE_CONFIG_DIR;
    if (requested !== undefined && requested !== vm.configDir) {
      return { ok: false, reason: REASON.wrongConfigDir };
    }
    if (request.cwd === undefined || !isPathInside(workspace, request.cwd)) {
      return { ok: false, reason: REASON.outsideWorkspace };
    }
    return { ok: true, workspace };
  }

  const vmSpawn: VmSpawner = (vm, request) => {
    const checked = check(vm, request);
    if (!checked.ok) {
      logger.log('warn', 'vm agent: spawn refused', { reason: checked.reason });
      return failedProcess(checked.reason);
    }
    const key = keyOf(vm);
    const generation = generations.get(key);
    const policy = policies.get(key);
    const projectId = recordOf(vm.vmName)?.projectId;
    if (generation === undefined || projectId === undefined) {
      logger.log('warn', 'vm agent: spawn refused', { reason: REASON.notPrepared });
      return failedProcess(REASON.notPrepared);
    }
    const env = passedEnv(request.env, checked.workspace, vm.configDir);
    let args: string[];
    try {
      args = sbxAgentExecArgv({
        name: vm.vmName,
        // `check` has seen it is defined and inside the workspace.
        cwd: request.cwd ?? checked.workspace,
        agentRunId: vm.agentRunId,
        envNames: Object.keys(env),
        // The CLI inside the VM is `claude`, never the host executable the SDK names.
        args: request.args,
      });
    } catch (error) {
      const argvError = error instanceof ProjectVmArgvError ? error.code : 'unknown';
      logger.log('warn', 'vm agent: spawn refused', { argvError });
      return failedProcess(REASON.badArgs);
    }

    // The SDK needs a process now; the client starts once the gateway lets it (the VM is
    // running, in the generation the turn was prepared in). Until then its streams buffer.
    const events = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let child: ChildProcess | undefined;
    let failed = false;
    let stopRequested = false;
    const mine = Symbol(key);

    const slot: FailureSlot = { error: undefined, told: false };
    const fail = (reason: string) => {
      failed = true;
      stdout.end();
      failWith(events, slot, new Error(reason));
    };

    /**
     * Ends the agent inside the VM (`stop`). The host client is not killed here: killing it
     * would end the stream while the agent may still run, and its exit is the sign that the agent
     * is gone. Not when the agent finished by itself, nor when a later turn has started.
     */
    const cancel = new AbortController();
    const end = (): boolean => {
      if (child === undefined) {
        stopRequested = true;
        // Still waiting in the gateway: it starts nothing now (or is attached, then stopped).
        cancel.abort();
        return !failed;
      }
      const finished = child.exitCode !== null && child.signalCode === null;
      const later = latest.get(key);
      if (!finished && !stopRequested && (later === undefined || later === mine)) {
        stopRequested = true;
        void stop(vm);
      }
      return !finished;
    };

    const attach = (launched: ChildProcess): void => {
      const { stdin: cin, stdout: cout, stderr: cerr } = launched;
      if (cin === null || cout === null || cerr === null) {
        killClient(launched, 'SIGKILL');
        fail(REASON.noStreams);
        return;
      }
      child = launched;
      // Drained and dropped: it can name paths, and the SDK's spawned-process type has no stderr.
      cerr.on('data', () => {});
      cerr.on('error', () => {});
      stdin.pipe(cin);
      cin.on('error', () => {});
      cout.pipe(stdout);
      latest.set(key, mine);
      // The client can end before this runs (while the gateway waited for it to start, or just
      // after): Node sets its exit status before it emits `exit`, so an exit already emitted is
      // read here and replayed. Otherwise the SDK, and `exited`, would wait for it forever.
      const already =
        launched.exitCode !== null || launched.signalCode !== null
          ? { code: launched.exitCode, signal: launched.signalCode }
          : null;
      const client: LiveClient = {
        child: launched,
        exited:
          already !== null
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                const done = () => resolve();
                launched.once('exit', done);
                launched.once('error', done);
              }),
      };
      ended.delete(key);
      confirmed.delete(key);
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        slot.exit = { code, signal };
        events.emit('exit', code, signal);
      };
      if (already !== null) {
        ended.set(key, already.signal === null ? 'status' : 'signal');
        setImmediate(() => onExit(already.code, already.signal));
      } else {
        launched.once('exit', (code, signal) => {
          ended.set(key, signal === null ? 'status' : 'signal');
          onExit(code, signal);
        });
      }
      launched.once('error', (error) => events.emit('error', error));
      const alive = clients.get(key) ?? new Set<LiveClient>();
      alive.add(client);
      clients.set(key, alive);
      void client.exited.then(() => {
        alive.delete(client);
        if (alive.size === 0 && clients.get(key) === alive) clients.delete(key);
        if (latest.get(key) === mine) latest.delete(key);
      });
      // Asked to stop while it was starting: it is stopped now that it runs.
      if (stopRequested || request.signal.aborted) {
        stopRequested = false;
        end();
      }
    };

    const settled = gateway
      .launch(projectId, args, {
        env,
        generation,
        ...(policy !== undefined && { policy }),
        signal: cancel.signal,
      })
      .then((launched) => {
        if (!launched.ok) {
          const reason =
            launched.why === 'spawn'
              ? REASON.spawn
              : launched.why === 'bad-argv'
                ? REASON.badArgs
                : launched.why === 'cancelled'
                  ? REASON.cancelled
                  : launched.why === 'policy'
                    ? REASON.policyChanged
                    : launched.why === 'policy-unverified'
                      ? REASON.policyUnverified
                      : REASON.vmChanged;
          logger.log('warn', 'vm agent: launch refused', { why: launched.why });
          fail(reason);
          return;
        }
        attach(launched.child);
      })
      .catch((error: unknown) => {
        logger.log('warn', 'vm agent: launch failed', errorFields(error));
        fail(REASON.spawn);
      });
    const queued = { cancel, settled };
    // A turn spawned again is no longer confirmed gone: its next stop cancels this launch.
    confirmed.delete(key);
    const waiting = pending.get(key) ?? new Set<typeof queued>();
    waiting.add(queued);
    pending.set(key, waiting);
    void settled.finally(() => {
      waiting.delete(queued);
      if (waiting.size === 0 && pending.get(key) === waiting) pending.delete(key);
    });

    // The SDK's forwarded signal fires after its graceful close (stdin end, then a short wait).
    request.signal.addEventListener('abort', () => void end(), { once: true });

    return {
      stdin,
      stdout,
      get killed() {
        return child?.killed ?? false;
      },
      get exitCode() {
        return child?.exitCode ?? null;
      },
      get signalCode() {
        return child?.signalCode ?? null;
      },
      kill: () => end(),
      ...forwardEvents(events, slot),
    };
  };

  async function prepare(input: {
    projectId: string;
    agentRunId: string;
  }): Promise<
    | { ok: true; vm: AgentVmSpec; release: () => void; policySha256: string | null }
    | { ok: false; reason: string }
  > {
    // The service's lease on the VM: handed to the caller on success, ended here on any failure.
    let release: (() => void) | undefined;
    let handedOver = false;
    try {
      // Room for the turn's nonce: the identity in the VM keeps `VM_AGENT_RUN_ID`'s limits.
      if (!VM_AGENT_RUN_ID.test(input.agentRunId) || input.agentRunId.length > 100 - TURN_SUFFIX) {
        return { ok: false, reason: REASON.badRunId };
      }
      // An earlier agent of the project (a run's or the assistant's) that is not confirmed gone
      // may still use the VM: nothing new is prepared, and its stop is asked again.
      if (stopUnconfirmed(input.projectId)) {
        retryUnconfirmed();
        return { ok: false, reason: STOP_UNCONFIRMED_REASON };
      }
      const ready = await service.ensureRunning(input.projectId, { applyPolicy: true });
      if (!ready.ok) return { ok: false, reason: ready.reason };
      release = ready.release;
      const record = repo.get(input.projectId);
      if (record === undefined || record.name !== ready.name) {
        return { ok: false, reason: REASON.unknownVm };
      }
      const configDir = join(record.workspace, 'claude', input.agentRunId);
      let args: string[];
      try {
        args = sbxAgentPrepareArgv({ name: record.name, configDir });
      } catch (error) {
        const argvError = error instanceof ProjectVmArgvError ? error.code : 'unknown';
        logger.log('warn', 'vm agent: prepare refused', { argvError });
        return { ok: false, reason: REASON.prepareArgs };
      }
      // The script refuses a planted link at `claude` or the agent's folder. That check is in the
      // VM and only advisory: the host never reads the folder (ADR-0043 §6), so where an agent's
      // config really is reaches nothing on the host.
      const result = await gateway.run(input.projectId, args, { timeoutMs: prepareTimeoutMs });
      if (result.kind === 'refused' || result.code !== 0) {
        logger.log('warn', 'vm agent: prepare failed', {
          ...(result.kind === 'refused'
            ? { why: result.why }
            : { exitCode: result.code, failure: result.failure }),
        });
        return { ok: false, reason: REASON.prepare };
      }
      const vm: AgentVmSpec = {
        vmName: record.name,
        // A fresh identity for this turn: its own group file, never reused by a later turn.
        agentRunId: `${input.agentRunId}-${newNonce()}`,
        configDir,
      };
      generations.set(keyOf(vm), result.generation);
      // Bound to what the policy was when it was applied (or found not to be enforced); an app
      // with no enforcer has none, and the launch is then refused only by the generation.
      if (ready.policyBinding !== undefined) policies.set(keyOf(vm), ready.policyBinding);
      handedOver = true;
      return { ok: true, vm, release, policySha256: ready.policySha256 ?? null };
    } catch (error) {
      logger.log('warn', 'vm agent: prepare failed', errorFields(error));
      return { ok: false, reason: REASON.prepare };
    } finally {
      if (!handedOver) release?.();
    }
  }

  return {
    prepare,
    spawn: vmSpawn,
    stop,
    stopUnconfirmed,
    retryUnconfirmed,
    // A VM being created counts: an agent that starts meanwhile is refused, not run on the host.
    usesVm: (projectId) => repo.get(projectId) !== undefined || service.creating(projectId),
    generationOf: (vm) => generations.get(keyOf(vm)),
  };
}
