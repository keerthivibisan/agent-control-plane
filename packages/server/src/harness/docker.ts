import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import {
  DEP_CACHE_KEEP,
  DockerImageRefSchema,
  depCacheInitArgv,
  depVolumeCreateArgv,
  depVolumeListArgv,
  depVolumeRemoveArgv,
  isDepVolumeOf,
  type DockerArgvError,
} from '@acp/core';
import { managedAgentEnv } from '../control/env.js';
import { errorFields, silentLogger, type Logger } from '../logger.js';
import type { CheckSpawnFn } from './runner.js';

/**
 * The `docker` commands the app runs besides `docker run` (ADR-0041 §5–7): is Docker there, is the
 * project's image present, stop and remove one check container, and sweep containers a crash left
 * behind. Each is an argument array for the `docker` executable, started with the check runner's
 * policy: no shell, its own process group, the filtered environment, a time limit. Nothing is ever
 * pulled, and Docker's own messages are never logged or stored (only counts and error codes).
 */

export type DockerAvailability = { ok: true; version: string } | { ok: false; reason: string };

export interface DockerClient {
  /** `docker version`: whether the CLI is installed and its daemon answers. */
  available(): Promise<DockerAvailability>;
  /** `docker image inspect`: whether the image is already on this computer (never pulls). */
  imageExists(image: string): Promise<'present' | 'missing' | 'unavailable'>;
  /**
   * `docker kill <name>`: stops a check container. True when it is stopped or already gone; false
   * (and a warning with the failure kind) when Docker could not be asked, so it may still run.
   */
  kill(name: string): Promise<boolean>;
  /** `docker rm -f <name>`: removes a check container. True when it is gone, as for `kill`. */
  remove(name: string): Promise<boolean>;
  /**
   * Removes every container labelled `acp.project` whose project is one of `projectIds`, so
   * containers another ACP data folder started are left alone (ADR-0041 §6).
   */
  sweep(projectIds: ReadonlySet<string>): Promise<{ removed: number }>;
  /**
   * ADR-0045: makes the project's cache volume ready for a setup step: creates it with the
   * `acp.project` and `acp.kind=deps` labels (an existing one is left as it is) and hands its root
   * folder to the user the step runs as. False when that did not work: the step then runs without
   * a cache (never on the host).
   */
  prepareDepVolume(input: DepVolumeInput): Promise<boolean>;
  /**
   * ADR-0045: removes the project's cache volumes beyond the newest `keep` (default 2) by
   * `lastUsed` (ISO time, or null for unknown, which counts as oldest). Only volumes that carry
   * both labels and whose name is exactly the project's own are ever listed or removed. Returns the
   * names it removed.
   */
  sweepDepVolumes(
    projectId: string,
    lastUsed: (volume: string) => string | null,
    keep?: number,
  ): Promise<{ removed: string[] }>;
  /** ADR-0045: removes every cache volume of the project (when the project is removed). */
  removeDepVolumes(projectId: string): Promise<{ removed: string[] }>;
}

export interface DepVolumeInput {
  projectId: string;
  volume: string;
  image: string;
  /** The ids the setup step runs as. */
  user: { uid: number; gid: number };
  /** The init container's name, `acp-check-<id>`. */
  name: string;
}

export interface DockerClientDeps {
  spawn?: CheckSpawnFn;
  /** Source environment before filtering; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Time limit for each command (default 15 s). */
  timeoutMs?: number;
  logger?: Logger;
}

export const DOCKER_NOT_INSTALLED = 'Docker is not installed (the docker command was not found).';
export const DOCKER_NOT_RUNNING = 'Docker is installed but not running.';
export const DOCKER_NO_ANSWER = 'Docker did not answer in time.';

/** The only container names the app creates and therefore the only ones it stops or removes. */
export const CHECK_CONTAINER_NAME = /^acp-check-[a-z0-9-]{1,64}$/;
// Full ids only (`--no-trunc`): Docker resolves a shorter id as a prefix, which could name a
// container the app never created.
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const MAX_STDOUT_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 4 * 1024;
const RM_BATCH = 50;
/** `docker ps` output is capped, so the sweep lists again while a listing was cut short. */
const MAX_SWEEP_ROUNDS = 20;
const DEFAULT_TIMEOUT_MS = 15_000;
/** A container start for the cache volume's ownership: more than a `docker version`. */
const DEP_INIT_TIMEOUT_MS = 60_000;
// What Docker says when the container is already stopped or removed; matched, never kept.
const ALREADY_GONE = /no such container|is not running/i;

interface DockerResult {
  code: number | null;
  stdout: string;
  /** Read only to tell "already gone" from a real failure; never logged or stored. */
  stderr: string;
  /** The stdout cap was reached, so the output is incomplete. */
  truncated: boolean;
  /** Why it did not finish normally: not found, could not start, or the time limit. */
  failure: 'not-found' | 'spawn' | 'timeout' | null;
}

const defaultSpawn: CheckSpawnFn = (file, args, options) => nodeSpawn(file, args, options);

export function createDockerClient(deps: DockerClientDeps = {}): DockerClient {
  const spawn = deps.spawn ?? defaultSpawn;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const logger = deps.logger ?? silentLogger;
  const posix = process.platform !== 'win32';

  function runDocker(args: readonly string[], limitMs = timeoutMs): Promise<DockerResult> {
    let child: ChildProcess;
    try {
      child = spawn('docker', [...args], {
        cwd: process.cwd(),
        env: managedAgentEnv(deps.env ?? process.env),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: posix,
        windowsHide: true,
      });
    } catch (error) {
      logger.log('warn', 'docker.spawn_failed', errorFields(error));
      return Promise.resolve({
        code: null,
        stdout: '',
        stderr: '',
        truncated: false,
        failure: 'spawn',
      });
    }
    return new Promise<DockerResult>((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let failure: DockerResult['failure'] = null;
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({
          code,
          stdout: Buffer.concat(chunks).toString('utf8'),
          stderr,
          truncated,
          failure: timedOut ? 'timeout' : failure,
        });
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          // The whole process group, like a check (detached above).
          if (posix && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
        finish(null);
      }, limitMs);
      child.stdout?.on('data', (chunk: Buffer) => {
        if (size >= MAX_STDOUT_BYTES) {
          truncated = true;
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      // Docker's messages can name paths and images: kept in memory to classify, never logged.
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8');
      });
      child.on('error', (error: Error & { code?: unknown }) => {
        if (child.pid !== undefined) return;
        failure = error.code === 'ENOENT' ? 'not-found' : 'spawn';
        finish(null);
      });
      child.on('close', (code) => finish(code));
    });
  }

  async function available(): Promise<DockerAvailability> {
    const result = await runDocker(['version', '--format', '{{.Server.Version}}']);
    if (result.failure === 'not-found') return { ok: false, reason: DOCKER_NOT_INSTALLED };
    if (result.failure === 'timeout') return { ok: false, reason: DOCKER_NO_ANSWER };
    const version = result.stdout.trim();
    if (result.code !== 0 || version === '' || result.failure !== null) {
      return { ok: false, reason: DOCKER_NOT_RUNNING };
    }
    return { ok: true, version };
  }

  /** True when the container is stopped or removed now; a failure is logged by kind only. */
  async function gone(verb: 'kill' | 'rm', name: string): Promise<boolean> {
    if (!CHECK_CONTAINER_NAME.test(name)) return false;
    const result = await runDocker(
      verb === 'kill' ? ['kill', '--', name] : ['rm', '-f', '--', name],
    );
    if (result.failure === null && (result.code === 0 || ALREADY_GONE.test(result.stderr))) {
      return true;
    }
    logger.log('warn', `docker.${verb}_failed`, {
      failure: result.failure ?? 'exit',
      exitCode: result.code,
    });
    return false;
  }

  /** One listing and removal; `more` when the listing was cut short and removed something. */
  async function sweepRound(
    projectIds: ReadonlySet<string>,
  ): Promise<{ found: number; removed: number; more: boolean } | null> {
    const listed = await runDocker([
      'ps',
      '--all',
      '--no-trunc',
      '--filter',
      'label=acp.project',
      '--format',
      '{{.ID}}\t{{.Label "acp.project"}}',
    ]);
    if (listed.code !== 0 || listed.failure !== null) {
      logger.log('warn', 'docker.sweep_list_failed', { failure: listed.failure ?? 'exit' });
      return null;
    }
    const lines = listed.stdout.split('\n');
    // A cut-short listing ends in a partial line: never act on it.
    if (listed.truncated) lines.pop();
    const ids: string[] = [];
    for (const line of lines) {
      const [id, project, extra] = line.trim().split('\t');
      if (extra !== undefined || id === undefined || project === undefined) continue;
      if (CONTAINER_ID.test(id) && projectIds.has(project)) ids.push(id);
    }
    let removed = 0;
    for (let i = 0; i < ids.length; i += RM_BATCH) {
      const batch = ids.slice(i, i + RM_BATCH);
      // `docker rm` prints each id it removed and exits non-zero if any one was already gone.
      const result = await runDocker(['rm', '-f', '--', ...batch]);
      const printed = new Set(result.stdout.split('\n').map((l) => l.trim()));
      removed += batch.filter((id) => printed.has(id)).length;
    }
    return { found: ids.length, removed, more: listed.truncated && removed > 0 };
  }

  /** ADR-0045: the project's cache volumes; the labels filter the list, the name check decides. */
  async function listDepVolumes(projectId: string): Promise<string[] | null> {
    let args: string[];
    try {
      args = depVolumeListArgv(projectId);
    } catch (error) {
      logger.log('warn', 'docker.volume_list_refused', {
        code: (error as DockerArgvError).code ?? 'unknown',
      });
      return null;
    }
    const listed = await runDocker(args);
    if (listed.code !== 0 || listed.failure !== null) {
      logger.log('warn', 'docker.volume_list_failed', { failure: listed.failure ?? 'exit' });
      return null;
    }
    const lines = listed.stdout.split('\n');
    // A cut-short listing ends in a partial line: never act on it.
    if (listed.truncated) lines.pop();
    const names: string[] = [];
    for (const line of lines) {
      const [name, project, kind, extra] = line.trim().split('\t');
      if (extra !== undefined || name === undefined) continue;
      if (project !== projectId || kind !== 'deps') continue;
      if (isDepVolumeOf(projectId, name)) names.push(name);
    }
    return names;
  }

  async function removeVolumes(projectId: string, names: readonly string[]): Promise<string[]> {
    const removed: string[] = [];
    for (let i = 0; i < names.length; i += RM_BATCH) {
      const batch = names.slice(i, i + RM_BATCH);
      // `docker volume rm` prints each name it removed and exits non-zero if any one could not be
      // (for example one a container still uses); only the printed names count.
      const result = await runDocker(depVolumeRemoveArgv(projectId, batch));
      const printed = new Set(result.stdout.split('\n').map((l) => l.trim()));
      removed.push(...batch.filter((name) => printed.has(name)));
    }
    return removed;
  }

  return {
    available,

    async imageExists(image) {
      if (!DockerImageRefSchema.safeParse(image).success) return 'missing';
      const result = await runDocker(['image', 'inspect', '--format', '{{.Id}}', '--', image]);
      if (result.failure !== null) return 'unavailable';
      if (result.code === 0 && result.stdout.trim() !== '') return 'present';
      // `image inspect` exits 1 both for a missing image and a stopped daemon: tell them apart.
      return (await available()).ok ? 'missing' : 'unavailable';
    },

    kill: (name) => gone('kill', name),

    remove: (name) => gone('rm', name),

    async prepareDepVolume(input) {
      let create: string[];
      let init: string[];
      try {
        create = depVolumeCreateArgv(input.projectId, input.volume);
        init = depCacheInitArgv(input);
      } catch (error) {
        logger.log('warn', 'docker.dep_volume_refused', {
          code: (error as DockerArgvError).code ?? 'unknown',
        });
        return false;
      }
      const created = await runDocker(create);
      if (created.code !== 0 || created.failure !== null) {
        logger.log('warn', 'docker.dep_volume_create_failed', {
          failure: created.failure ?? 'exit',
          exitCode: created.code,
        });
        return false;
      }
      // Always handed over, not only for a new volume: it is one quick container, and a volume a
      // crash left half-made then still works.
      const handed = await runDocker(init, DEP_INIT_TIMEOUT_MS);
      if (handed.code === 0 && handed.failure === null) return true;
      logger.log('warn', 'docker.dep_volume_init_failed', {
        failure: handed.failure ?? 'exit',
        exitCode: handed.code,
      });
      // A timed-out client leaves its container running: stop it by name.
      if (handed.failure === 'timeout') await gone('rm', input.name);
      return false;
    },

    async sweepDepVolumes(projectId, lastUsed, keep = DEP_CACHE_KEEP) {
      const names = await listDepVolumes(projectId);
      if (names === null) return { removed: [] };
      // Newest use first; a volume with no recorded use is the oldest, ties by name.
      const ranked = names
        .map((name) => ({ name, at: lastUsed(name) ?? '' }))
        .sort((a, b) => (a.at === b.at ? a.name.localeCompare(b.name) : a.at < b.at ? 1 : -1));
      const doomed = ranked.slice(Math.max(0, keep)).map((v) => v.name);
      if (doomed.length === 0) return { removed: [] };
      const removed = await removeVolumes(projectId, doomed);
      logger.log('info', 'docker.dep_volumes_swept', {
        found: names.length,
        removed: removed.length,
      });
      return { removed };
    },

    async removeDepVolumes(projectId) {
      const names = await listDepVolumes(projectId);
      if (names === null || names.length === 0) return { removed: [] };
      const removed = await removeVolumes(projectId, names);
      logger.log('info', 'docker.dep_volumes_removed', {
        found: names.length,
        removed: removed.length,
      });
      return { removed };
    },

    async sweep(projectIds) {
      let found = 0;
      let removed = 0;
      for (let round = 0; round < MAX_SWEEP_ROUNDS; round++) {
        const result = await sweepRound(projectIds);
        if (result === null) break;
        found += result.found;
        removed += result.removed;
        if (!result.more) break;
      }
      logger.log('info', 'docker.swept', { found, removed });
      return { removed };
    },
  };
}
