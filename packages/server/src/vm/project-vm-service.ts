import { lstat, mkdir, realpath, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PROJECT_VM_NAME,
  ProjectVmArgvError,
  ProjectVmSettingsSchema,
  isPathInside,
  projectVmName,
  projectVmStatusOf,
  type ProjectVmSettings,
  type SbxSandbox,
} from '@acp/core';
import type { ProjectVmDto } from '@acp/core/api';
import type { ProjectVmRepository } from '@acp/db';
import { HttpError, badRequest, notFound } from '../errors.js';
import { errorFields, type Logger } from '../logger.js';
import { createVmLayout } from '../workspace/index.js';
import {
  POLICY_FAILED_PREFIX,
  POLICY_INTERNAL,
  type PolicyBinding,
  type PolicyVerdict,
  type PolicyEnforcer,
  type PolicyOps,
  type PolicyOutcome,
} from './policy-enforcer.js';
import type {
  SbxAvailability,
  SbxClient,
  SbxFailure,
  SbxResult,
  ProjectVmService,
  VmExecLock,
  VmFolderAccess,
} from './types.js';

/**
 * The project VM service (ADR-0043, proposed): the owner's create, start, stop and remove of one
 * Docker Sandboxes VM per project, and the cleanup that goes with removing a project. It decides
 * when `sbx` runs (through the injected client); it never runs a shell, and it never logs or
 * stores `sbx`'s own output: only failure kinds, counts and the app's own sentences.
 *
 * Rules kept here:
 * - one action per project at a time (`vm_busy`), and while one project's VM is being created or
 *   started no other project's create or start runs (`vm_busy`), so two projects can never stop
 *   each other's VM in a loop;
 * - at most one project VM runs at a time: create and start stop the others first (ADR-0043 §2),
 *   but never one whose agents are running or starting (`inUse`, or a lease of `ensureRunning`):
 *   that is a 409 `vm_in_use`, and nothing is stopped. One machine-wide lock covers every switch
 *   (the others' stop and the start) and `ensureRunning`, so an agent never passes the "VM is
 *   running" check while another project's switch is about to stop that VM;
 * - a project whose agents run or start has its VM neither created nor removed (409
 *   `project_busy`), and while its VM is being created its agents are refused, not run on the host;
 * - a failed create leaves no record: the VM is removed on a best effort and the answer is a 502
 *   with a fixed sentence. The startup reconcile removes whatever that left behind;
 * - the project folder is the VM's one workspace; it is only made, or deleted, after `lstat`
 *   shows a real directory (no symlink), and a delete also needs its real path strictly inside
 *   `<dataDir>/projects`.
 */

/** ADR-0043 §4: a new VM needs room for its disk image and the agents' work. */
export const MIN_FREE_BYTES = 10 * 1024 ** 3;
/** How long `sbx version` is trusted. */
const AVAILABLE_CACHE_MS = 30_000;
const DEFAULT_LIST_CACHE_MS = 2_000;
/** A start's lease on a VM that nobody released (a bug in the caller) stops counting after this. */
const LEASE_MAX_MS = 2 * 60_000;

export interface ProjectVmServiceDeps {
  repo: ProjectVmRepository;
  projects: { getById(id: string): { id: string } | undefined };
  sbx: SbxClient;
  dataDir: string;
  logger: Logger;
  now: () => Date;
  /** Free bytes of the disk that holds `path`. Default: `statfs` (`bavail * bsize`). */
  freeBytes?: (path: string) => Promise<number>;
  /** How long the list of VMs is reused by `status`. Default 2 s; every action drops it. */
  statusCacheMs?: number;
  /**
   * ADR-0043 phase 2b: whether a project has agents running (or starting) in its VM. Another
   * project's create or start never stops such a VM. Omitted: no project is ever in use. A throw
   * counts as in use (fail closed).
   */
  inUse?: (projectId: string) => boolean;
  /**
   * ADR-0043 §7: holds the VM to the project's saved policy. Applied under the machine-wide lock
   * after a create and after every start, before an agent starts (`ensureRunning` with
   * `applyPolicy`), and on `applyPolicy`. Omitted: no policy is applied.
   */
  policy?: PolicyEnforcer;
}

type Action = 'create' | 'start' | 'stop' | 'remove';

const FAILURE_TEXT: Record<SbxFailure, string> = {
  'not-installed': 'Docker Sandboxes (sbx) is not installed.',
  spawn: 'Docker Sandboxes (sbx) could not be started.',
  timeout: 'Docker Sandboxes (sbx) did not answer in time.',
  exit: 'Docker Sandboxes (sbx) reported an error.',
  'bad-output': 'Docker Sandboxes (sbx) answered in a format this app does not know.',
};

/** Ids are UUIDs; anything else is never used as a folder name or a VM name. */
const FOLDER_ID = /^[a-z0-9][a-z0-9-]{0,56}$/;
const VM_NAME_PREFIX = 'acp-p-';

async function defaultFreeBytes(path: string): Promise<number> {
  const stats = await statfs(path);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null;
    throw error;
  }
}

/** Proof that the machine-wide lock is held: `held` turns false when it is let go. */
interface LockToken {
  held: boolean;
}

const folderUnsafe = (message: string): HttpError =>
  new HttpError(409, 'vm_folder_unsafe', message);

export function createProjectVmService(
  deps: ProjectVmServiceDeps,
): ProjectVmService & VmFolderAccess & VmExecLock {
  const { repo, logger } = deps;
  /**
   * ADR-0043 §6: the generation of each VM, by name: bumped before every start, stop, create and
   * removal the app asks for. An agent prepared in one generation is not launched in another (its
   * VM was stopped, or stopped and started, since).
   */
  const generations = new Map<string, number>();
  const bump = (name: string): void => {
    generations.set(name, (generations.get(name) ?? 0) + 1);
  };
  /** What only reads: no lock needed. */
  const sbx: Pick<SbxClient, 'available' | 'list'> = {
    available: () => deps.sbx.available(),
    list: () => deps.sbx.list(),
  };
  /**
   * ADR-0043 §6: every start, stop, create and removal of a VM, only with the machine-wide lock
   * held (`token` from `exclusive`): it is serialised with every `sbx exec` of the gateway, so a
   * VM is never stopped while a launch waits for its start line, and never started behind a host
   * operation. Each bumps the VM's generation.
   */
  function life(token: LockToken): Pick<SbxClient, 'create' | 'start' | 'stop' | 'remove'> {
    const held = (name: string) => {
      if (!token.held) throw new Error('A VM was changed without the machine-wide lock');
      bump(name);
    };
    return {
      create: (input) => {
        held(input.name);
        return deps.sbx.create(input);
      },
      start: (name) => {
        held(name);
        return deps.sbx.start(name);
      },
      stop: (name) => {
        held(name);
        return deps.sbx.stop(name);
      },
      remove: (name) => {
        held(name);
        return deps.sbx.remove(name);
      },
    };
  }
  /**
   * ADR-0043 §7: the `sbx policy` calls of one apply, usable only while `token`'s lock is held:
   * a rule is never added or removed behind a VM create, start or stop, or a launch.
   */
  function policyOps(token: LockToken): PolicyOps {
    const held = (): void => {
      if (!token.held) throw new Error('A VM policy was changed without the machine-wide lock');
    };
    return {
      rules: (name) => {
        held();
        return deps.sbx.policyRules(name);
      },
      allow: (name, host) => {
        held();
        return deps.sbx.policyAllow(name, host);
      },
      remove: (name, ruleId) => {
        held();
        return deps.sbx.policyRemove(name, ruleId);
      },
    };
  }
  /**
   * Applies the project's policy with the lock held. Never throws; the outcome is also stored.
   * Null only for an app with no enforcer. Anything unexpected (an exception) is a failed
   * outcome, which refuses an agent: only a positively found `unenforced` lets one start.
   */
  async function applyUnder(projectId: string, token: LockToken): Promise<PolicyOutcome | null> {
    if (deps.policy === undefined) return null;
    try {
      return await deps.policy.apply(projectId, policyOps(token));
    } catch (error) {
      logger.log('warn', 'project vm: policy apply failed', { projectId, ...errorFields(error) });
      return { kind: 'failed', sentence: POLICY_INTERNAL };
    }
  }
  const freeBytes = deps.freeBytes ?? defaultFreeBytes;
  const statusCacheMs = deps.statusCacheMs ?? DEFAULT_LIST_CACHE_MS;
  const projectsDir = join(deps.dataDir, 'projects');
  const busy = new Map<string, Action>();
  /** The settled (never rejecting) promise of the action in flight, so a removal can wait for it. */
  const inflight = new Map<string, Promise<void>>();
  /** Projects whose VM and folder are being removed with them: no new action starts. */
  const removing = new Set<string>();
  /** The machine-wide lock of VM switching and `ensureRunning` (a queue of waiters). */
  let switchTail: Promise<void> = Promise.resolve();
  /** The leases of agent starts, by project: when each was taken. */
  const leases = new Map<string, Set<{ at: number }>>();

  // ---- sbx answers, reused briefly. A cached promise also joins concurrent callers. ----
  let availableCache: { at: number; value: Promise<SbxAvailability> } | undefined;
  let listCache: { at: number; value: Promise<SbxResult<SbxSandbox[]>> } | undefined;

  function available(): Promise<SbxAvailability> {
    const at = deps.now().getTime();
    if (availableCache !== undefined && at - availableCache.at < AVAILABLE_CACHE_MS) {
      return availableCache.value;
    }
    const value = sbx.available();
    availableCache = { at, value };
    return value;
  }

  function list(): Promise<SbxResult<SbxSandbox[]>> {
    const at = deps.now().getTime();
    if (listCache !== undefined && at - listCache.at < statusCacheMs) return listCache.value;
    const value = sbx.list();
    listCache = { at, value };
    return value;
  }

  const dropListCache = (): void => {
    listCache = undefined;
  };

  /**
   * Runs `run` alone on this machine: no other switch of VMs, `ensureRunning`, exec of the gateway
   * or lifecycle change (`life`) runs at the same time. Not re-entrant: `run` must not call it
   * again; it gets the token that proves it holds the lock.
   */
  async function exclusive<T>(run: (token: LockToken) => Promise<T>): Promise<T> {
    const before = switchTail;
    let release: () => void = () => undefined;
    switchTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await before;
    const token = { held: true };
    try {
      return await run(token);
    } finally {
      token.held = false;
      release();
    }
  }

  // Re-entry is explicit: code already inside the lock (a switch's `stopOthers`, `ensureRunning`'s
  // start, `create`) passes its `token` to `life` and never takes the lock again; `life` refuses
  // a token that is no longer held.

  /** An agent start holds its project's VM until `release` (idempotent). */
  function takeLease(projectId: string): () => void {
    const lease = { at: deps.now().getTime() };
    const held = leases.get(projectId) ?? new Set<{ at: number }>();
    held.add(lease);
    leases.set(projectId, held);
    return () => {
      const current = leases.get(projectId);
      current?.delete(lease);
      if (current?.size === 0) leases.delete(projectId);
    };
  }

  function hasLease(projectId: string): boolean {
    const held = leases.get(projectId);
    if (held === undefined) return false;
    const now = deps.now().getTime();
    for (const lease of [...held]) {
      if (now - lease.at >= LEASE_MAX_MS) {
        held.delete(lease);
        logger.log('warn', 'project vm: a lease was never released', { projectId });
      }
    }
    if (held.size === 0) leases.delete(projectId);
    return held.size > 0;
  }

  // ---- helpers ----
  function projectOrThrow(projectId: string): void {
    if (deps.projects.getById(projectId) === undefined) {
      throw notFound(`Project ${projectId} not found`);
    }
  }

  function nameOf(projectId: string): string {
    try {
      if (!FOLDER_ID.test(projectId)) throw new ProjectVmArgvError('invalid-name', 'bad id');
      return projectVmName(projectId);
    } catch (error) {
      if (error instanceof ProjectVmArgvError) {
        throw new HttpError(409, 'vm_name_invalid', 'This project id cannot name a VM.');
      }
      throw error;
    }
  }

  const absent = (): HttpError => new HttpError(404, 'vm_absent', 'This project has no VM');

  /** The project's VM, asked of sbx: 503 `sbx_unavailable` when sbx cannot answer. */
  async function liveList(): Promise<SbxSandbox[]> {
    const avail = await available();
    if (!avail.ok) throw new HttpError(503, 'sbx_unavailable', avail.reason.slice(0, 500));
    // An action decides from the VMs as they are now, not from a list `status` fetched seconds ago.
    dropListCache();
    const listed = await list();
    if (!listed.ok) {
      throw new HttpError(503, 'sbx_unavailable', FAILURE_TEXT[listed.failure]);
    }
    return listed.value;
  }

  /** Takes the project's action slot, or answers 409 `vm_busy`. Create and start also switch. */
  function begin(projectId: string, action: Action): void {
    if (busy.has(projectId) || removing.has(projectId)) {
      throw new HttpError(409, 'vm_busy', "Another action on this project's VM is still running");
    }
    if (action === 'create' || action === 'start') {
      for (const [other, otherAction] of busy) {
        if (other !== projectId && (otherAction === 'create' || otherAction === 'start')) {
          throw new HttpError(
            409,
            'vm_busy',
            "Another project's VM is being created or started; only one VM runs at a time",
          );
        }
      }
    }
    busy.set(projectId, action);
  }

  /** Runs `run` holding the project's action slot; a removal of the project waits for it. */
  async function locked<T>(projectId: string, action: Action, run: () => Promise<T>): Promise<T> {
    begin(projectId, action);
    const running = run();
    inflight.set(
      projectId,
      running.then(
        () => undefined,
        () => undefined,
      ),
    );
    try {
      return await running;
    } finally {
      busy.delete(projectId);
      inflight.delete(projectId);
      dropListCache();
    }
  }

  async function guarded(
    projectId: string,
    action: Action,
    run: () => Promise<void>,
  ): Promise<ProjectVmDto> {
    await locked(projectId, action, run);
    return status(projectId);
  }

  // ---- what is ACP's ----
  type ProjectsRoot =
    | { ok: true; real: string }
    | { ok: false; reason: 'missing' | 'not-a-real-folder' | 'outside-data-folder' };

  /**
   * `<dataDir>/projects` as a real path, only when it is a real directory (no symlink) whose real
   * path is strictly inside the data directory's real path. Anything else is never trusted: a
   * symlinked `projects/` could lead into another data folder or any other place.
   */
  async function projectsRoot(): Promise<ProjectsRoot> {
    const entry = await lstatOrNull(projectsDir);
    if (entry === null) return { ok: false, reason: 'missing' };
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      return { ok: false, reason: 'not-a-real-folder' };
    }
    const realData = await realpath(deps.dataDir);
    const real = await realpath(projectsDir);
    if (real === realData || !isPathInside(realData, real)) {
      return { ok: false, reason: 'outside-data-folder' };
    }
    return { ok: true, real };
  }

  /**
   * A sandbox is ACP-owned only when all hold: its name is a project VM name, it has exactly one
   * workspace, and that workspace is the real path of this data folder's `projects/<id>` (the id
   * is the name without `acp-p-`). The name alone proves nothing: another data folder, or the
   * owner's own `sbx create`, can use the same kind of name.
   */
  async function isAcpOwned(entry: SbxSandbox, realProjects: string): Promise<boolean> {
    if (!PROJECT_VM_NAME.test(entry.name)) return false;
    if (entry.workspaces.length !== 1) return false;
    const expected = join(realProjects, entry.name.slice(VM_NAME_PREFIX.length));
    if (entry.workspaces[0] !== expected) return false;
    // A folder that is now a symlink resolves elsewhere: then the recorded path is not its real path.
    let real = expected;
    try {
      real = await realpath(expected);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'ENOENT') throw error;
    }
    return real === expected;
  }

  /** Create and remove never run under agents that start or run in the project (409). */
  function refuseWhileInUse(projectId: string): void {
    if (isInUse(projectId)) {
      throw new HttpError(
        409,
        'project_busy',
        'This project has agents running or starting, or a run still open for your review. Stop its runs first, then try again.',
      );
    }
  }

  /** Whether the project has agents in its VM; a failing check counts as yes (fail closed). */
  function isInUse(projectId: string): boolean {
    if (hasLease(projectId)) return true;
    if (deps.inUse === undefined) return false;
    try {
      return deps.inUse(projectId);
    } catch (error) {
      logger.log('warn', 'project vm: in-use check failed', errorFields(error));
      return true;
    }
  }

  /**
   * Stops every other running project VM: those with a record, and those that are ACP-owned
   * without one (a leftover the reconcile has not removed yet). A failure stops the action.
   * Phase 2b: a VM whose agents are running is never stopped; the action is refused (409
   * `vm_in_use`) before any VM is stopped.
   */
  async function stopOthers(
    projectId: string,
    sandboxes: readonly SbxSandbox[],
    token: LockToken,
  ): Promise<void> {
    const own = nameOf(projectId);
    const records = repo.list();
    const recorded = new Set(records.map((r) => r.name));
    const root = await projectsRoot();
    const others: SbxSandbox[] = [];
    for (const entry of sandboxes) {
      if (entry.status !== 'running' || entry.name === own) continue;
      if (!recorded.has(entry.name) && !(root.ok && (await isAcpOwned(entry, root.real)))) continue;
      others.push(entry);
    }
    // Only a VM with a record can hold agents: an agent starts through the record.
    for (const entry of others) {
      const owner = records.find((r) => r.name === entry.name);
      if (owner !== undefined && isInUse(owner.projectId)) {
        throw new HttpError(
          409,
          'vm_in_use',
          "Another project's VM is running agents. Wait until they finish, or stop that project's runs, then try again; only one VM runs at a time.",
        );
      }
    }
    for (const entry of others) {
      const stopped = await life(token).stop(entry.name);
      if (!stopped.ok) {
        logger.log('warn', 'project vm: other vm not stopped', {
          projectId,
          failure: stopped.failure,
        });
        throw new HttpError(
          502,
          'vm_stop_failed',
          "Another project's VM is running and could not be stopped first; only one VM runs at a time",
        );
      }
    }
  }

  // ---- status ----
  async function status(projectId: string): Promise<ProjectVmDto> {
    projectOrThrow(projectId);
    const name = nameOf(projectId);
    const record = repo.get(projectId);
    const action = busy.get(projectId);
    const avail = await available();
    let sbxInfo: ProjectVmDto['sbx'];
    let state: ProjectVmDto['status'];
    if (!avail.ok) {
      sbxInfo = { available: false, version: null, problem: avail.reason.slice(0, 500) };
      state = 'unavailable';
    } else {
      const listed = await list();
      if (!listed.ok) {
        sbxInfo = {
          available: false,
          version: avail.version,
          problem: FAILURE_TEXT[listed.failure],
        };
        state = 'unavailable';
      } else {
        sbxInfo = { available: true, version: avail.version, problem: null };
        state = projectVmStatusOf(listed.value.find((s) => s.name === name));
      }
    }
    // A create in progress shows as such whatever sbx says about the half-made VM.
    if (action === 'create') state = 'creating';
    return {
      projectId,
      name,
      status: state,
      memoryMiB: record?.memoryMiB ?? null,
      createdAt: record?.createdAt ?? null,
      lastError: record?.lastError ?? null,
      busy: action !== undefined || removing.has(projectId),
      sbx: sbxInfo,
    };
  }

  // ---- the project folder ----
  /** `<dataDir>/projects/<id>`, made 0700, refusing symlinks. Returns its real path. */
  async function ensureFolder(projectId: string): Promise<string> {
    const parent = await lstatOrNull(projectsDir);
    if (parent?.isSymbolicLink() === true) {
      throw folderUnsafe('The projects folder in the data folder is a symbolic link');
    }
    await mkdir(projectsDir, { recursive: true, mode: 0o700 });
    const afterParent = await lstat(projectsDir);
    if (afterParent.isSymbolicLink() || !afterParent.isDirectory()) {
      throw folderUnsafe('The projects folder in the data folder is not a real folder');
    }
    const folder = join(projectsDir, projectId);
    const existing = await lstatOrNull(folder);
    if (existing === null) {
      await mkdir(folder, { mode: 0o700 });
    } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw folderUnsafe("This project's VM folder is a symbolic link or not a folder");
    }
    const after = await lstat(folder);
    if (after.isSymbolicLink() || !after.isDirectory()) {
      throw folderUnsafe("This project's VM folder is a symbolic link or not a folder");
    }
    const real = await realpath(folder);
    const realProjects = await realpath(projectsDir);
    if (real === realProjects || !isPathInside(realProjects, real)) {
      throw folderUnsafe("This project's VM folder is outside the projects folder");
    }
    return real;
  }

  // ---- actions ----
  async function create(
    projectId: string,
    settings: Partial<ProjectVmSettings>,
  ): Promise<ProjectVmDto> {
    projectOrThrow(projectId);
    const name = nameOf(projectId);
    const parsed = ProjectVmSettingsSchema.safeParse(settings);
    if (!parsed.success) {
      throw badRequest(
        parsed.error.issues
          .map((i) => `${i.path.join('.') || 'settings'}: ${i.message}`)
          .join('; '),
        'invalid_request',
      );
    }
    const { memoryMiB } = parsed.data;
    return guarded(projectId, 'create', async () => {
      const sandboxes = await liveList();
      if (repo.get(projectId) !== undefined || sandboxes.some((s) => s.name === name)) {
        throw new HttpError(409, 'vm_exists', 'This project already has a VM');
      }
      let free: number;
      try {
        free = await freeBytes(deps.dataDir);
      } catch (error) {
        // Fail closed: a VM that cannot be checked for room is not made.
        logger.log('warn', 'project vm: free disk not read', errorFields(error));
        throw new HttpError(409, 'vm_disk_low', 'The free disk space could not be checked');
      }
      if (free < MIN_FREE_BYTES) {
        throw new HttpError(
          409,
          'vm_disk_low',
          'Less than 10 GiB of disk is free where the app keeps its data',
        );
      }
      // Agents that started before this slot was taken are seen here; those that start later find
      // `creating` and are refused, so none runs on the host while the VM comes up.
      refuseWhileInUse(projectId);
      const workspace = await ensureFolder(projectId);
      // The others are listed again inside the lock: one may have been started meanwhile. The
      // whole create is under it (ADR-0043 §6): no exec or other switch runs while the VM comes up.
      await exclusive(async (token) => {
        await stopOthers(projectId, await liveList(), token);
        let created: SbxResult<void>;
        try {
          created = await life(token).create({ name, memoryMiB, workspace });
        } catch (error) {
          if (!(error instanceof ProjectVmArgvError)) throw error;
          throw folderUnsafe('The data folder path cannot be used for a VM');
        }
        if (!created.ok) {
          logger.log('warn', 'project vm: create failed', { projectId, failure: created.failure });
          // A half-made VM would be an orphan: remove it on a best effort.
          await life(token)
            .remove(name)
            .catch(() => undefined);
          throw new HttpError(
            502,
            'vm_create_failed',
            `The VM could not be created. ${FAILURE_TEXT[created.failure]}`,
          );
        }
        try {
          repo.insert({ projectId, name, memoryMiB, workspace });
        } catch (error) {
          // E.g. the project was removed while the VM was being made: leave no VM without a record.
          await life(token)
            .remove(name)
            .catch(() => undefined);
          throw error;
        }
        // ADR-0043 §7: the saved policy goes on before any agent can start in this VM. A failed
        // apply does not fail the create: the VM is as tight as the global policy, and the next
        // agent start applies it again and is refused if it still fails.
        deps.policy?.forget(projectId);
        await applyUnder(projectId, token);
      });
      logger.log('info', 'project vm created', { projectId, memoryMiB });
    });
  }

  async function start(projectId: string): Promise<ProjectVmDto> {
    projectOrThrow(projectId);
    const name = nameOf(projectId);
    return guarded(projectId, 'start', () =>
      exclusive(async (token) => {
        if (repo.get(projectId) === undefined) throw absent();
        const sandboxes = await liveList();
        await stopOthers(projectId, sandboxes, token);
        const started = await life(token).start(name);
        if (!started.ok) {
          logger.log('warn', 'project vm: start failed', { projectId, failure: started.failure });
          repo.setLastError(
            projectId,
            `The VM could not be started. ${FAILURE_TEXT[started.failure]}`,
          );
          throw new HttpError(502, 'vm_start_failed', 'The VM could not be started');
        }
        repo.setLastError(projectId, null);
        logger.log('info', 'project vm started', { projectId });
        // ADR-0043 §7: every start applies the saved policy again (a failure is stored, and the
        // next agent start is refused while enforced).
        await applyUnder(projectId, token);
      }),
    );
  }

  async function stop(projectId: string): Promise<ProjectVmDto> {
    projectOrThrow(projectId);
    const name = nameOf(projectId);
    return guarded(projectId, 'stop', async () => {
      if (repo.get(projectId) === undefined) throw absent();
      const stopped = await exclusive((token) => life(token).stop(name));
      if (!stopped.ok) {
        logger.log('warn', 'project vm: stop failed', { projectId, failure: stopped.failure });
        repo.setLastError(
          projectId,
          `The VM could not be stopped. ${FAILURE_TEXT[stopped.failure]}`,
        );
        throw new HttpError(502, 'vm_stop_failed', 'The VM could not be stopped');
      }
      logger.log('info', 'project vm stopped', { projectId });
    });
  }

  async function remove(projectId: string): Promise<ProjectVmDto> {
    projectOrThrow(projectId);
    const name = nameOf(projectId);
    return guarded(projectId, 'remove', async () => {
      if (repo.get(projectId) === undefined) throw absent();
      refuseWhileInUse(projectId);
      const removed = await exclusive((token) => life(token).remove(name));
      if (!removed.ok) {
        logger.log('warn', 'project vm: remove failed', { projectId, failure: removed.failure });
        repo.setLastError(
          projectId,
          `The VM could not be removed. ${FAILURE_TEXT[removed.failure]}`,
        );
        throw new HttpError(502, 'vm_remove_failed', 'The VM could not be removed');
      }
      repo.remove(projectId);
      // The VM's rules went with it: forget what was applied to it and the rules this added.
      deps.policy?.forget(projectId);
      logger.log('info', 'project vm removed', { projectId });
    });
  }

  // ---- before an agent starts (phase 2b) ----
  const BUSY_REASON = "Another action on this project's VM is still running.";
  const UNKNOWN_REASON = "The project's VM could not be checked.";

  const sentence = (text: string): string => (text.endsWith('.') ? text : `${text}.`);

  /** The app's own sentence for a refused or failed action; never `sbx`'s words. */
  function reasonOf(projectId: string, error: unknown): string {
    if (error instanceof HttpError) {
      // `start` keeps the cause (the app's sentence) in the record; the 502 text is the short form.
      if (error.code === 'vm_start_failed') {
        return repo.get(projectId)?.lastError ?? sentence(error.message);
      }
      return sentence(error.message);
    }
    logger.log('warn', 'project vm: ensure running failed', errorFields(error));
    return UNKNOWN_REASON;
  }

  /**
   * ADR-0043 §7: the saved policy applied under the lock, for an agent that is about to start.
   * Null: let the agent start (no enforcer, or the policy is not enforced: its hash is not
   * recorded). A string: the sentence that refuses it (the global policy is deny-all and the
   * VM's rules could not be made to match). `sha256` is the applied policy's hash, else null.
   */
  async function policyForAgent(
    projectId: string,
    token: LockToken,
  ): Promise<{ refusal: string } | { sha256: string | null; binding: PolicyBinding | undefined }> {
    const outcome = await applyUnder(projectId, token);
    // No enforcer in this app: nothing is applied, nothing is bound.
    if (outcome === null) return { sha256: null, binding: undefined };
    if (outcome.kind === 'applied') {
      return { sha256: outcome.sha256, binding: { kind: 'applied', sha256: outcome.sha256 } };
    }
    if (outcome.kind === 'unenforced')
      return { sha256: null, binding: { kind: 'unenforced', sha256: outcome.sha256 } };
    // Fail closed: a failed apply, and a project the enforcer finds no VM for, refuse the agent.
    return {
      refusal:
        outcome.kind === 'failed'
          ? outcome.sentence
          : `${POLICY_FAILED_PREFIX}The project has no VM.`,
    };
  }

  async function ensureRunning(
    projectId: string,
    options: { applyPolicy?: boolean } = {},
  ): Promise<
    | {
        ok: true;
        name: string;
        release: () => void;
        policySha256?: string | null;
        policyBinding?: PolicyBinding;
      }
    | { ok: false; reason: string }
  > {
    try {
      if (removing.has(projectId)) {
        return { ok: false, reason: 'This project is being removed.' };
      }
      if (repo.get(projectId) === undefined) {
        return { ok: false, reason: 'This project has no VM; create one first.' };
      }
      const name = nameOf(projectId);
      // The owner's start of this VM in flight: wait for it, then look at the VM as it is.
      if (busy.get(projectId) === 'start') await inflight.get(projectId);
      if (busy.has(projectId) || removing.has(projectId)) return { ok: false, reason: BUSY_REASON };

      // Alone on the machine from the first look at the VM until the lease is taken: another
      // project's switch cannot stop this VM in between, and several agents of this project start
      // one after another (the first starts the VM, the others find it running).
      return await exclusive(async (token) => {
        if (removing.has(projectId) || repo.get(projectId) === undefined) {
          return { ok: false as const, reason: 'This project has no VM; create one first.' };
        }
        const running = (sandboxes: readonly SbxSandbox[]): boolean =>
          sandboxes.find((s) => s.name === name)?.status === 'running';

        // A running VM needs no slot: agents of one project must not block each other.
        const first = await liveList();
        if (running(first) && !busy.has(projectId)) {
          if (options.applyPolicy !== true) {
            return { ok: true as const, name, release: takeLease(projectId) };
          }
          // Applied again on every agent start: a policy changed since, or an apply that failed
          // earlier, is caught here and never lets an agent start on stale rules.
          const policy = await policyForAgent(projectId, token);
          if ('refusal' in policy) return { ok: false as const, reason: policy.refusal };
          return {
            ok: true as const,
            name,
            release: takeLease(projectId),
            policySha256: policy.sha256,
            ...(policy.binding !== undefined && { policyBinding: policy.binding }),
          };
        }

        await locked(projectId, 'start', async () => {
          // Everything is read again under the slot: the VM may have changed while this waited.
          if (repo.get(projectId) === undefined) throw absent();
          const sandboxes = await liveList();
          if (running(sandboxes)) return;
          if (!sandboxes.some((s) => s.name === name)) {
            throw new HttpError(
              409,
              'vm_gone',
              "This project's VM no longer exists in Docker Sandboxes; remove it and create a new one.",
            );
          }
          await stopOthers(projectId, sandboxes, token);
          const started = await life(token).start(name);
          if (!started.ok) {
            logger.log('warn', 'project vm: start failed', {
              projectId,
              failure: started.failure,
            });
            repo.setLastError(
              projectId,
              `The VM could not be started. ${FAILURE_TEXT[started.failure]}`,
            );
            throw new HttpError(502, 'vm_start_failed', 'The VM could not be started');
          }
          repo.setLastError(projectId, null);
          logger.log('info', 'project vm started', { projectId });
        });
        if (options.applyPolicy !== true) {
          return { ok: true as const, name, release: takeLease(projectId) };
        }
        const policy = await policyForAgent(projectId, token);
        if ('refusal' in policy) return { ok: false as const, reason: policy.refusal };
        return {
          ok: true as const,
          name,
          release: takeLease(projectId),
          policySha256: policy.sha256,
          ...(policy.binding !== undefined && { policyBinding: policy.binding }),
        };
      });
    } catch (error) {
      try {
        return { ok: false, reason: reasonOf(projectId, error) };
      } catch {
        return { ok: false, reason: UNKNOWN_REASON };
      }
    }
  }

  const FORCED_STOP_NOTE =
    'An agent did not stop when asked, so the VM was stopped. Its work is not trusted.';

  async function forceStop(projectId: string): Promise<boolean> {
    try {
      const name = nameOf(projectId);
      // An action in flight (a start, say) finishes first; the slot is then ours.
      for (let i = 0; i < 3 && busy.has(projectId); i++) await inflight.get(projectId);
      if (repo.get(projectId) === undefined) return true;
      const stopped = await locked(projectId, 'stop', async () => {
        // Under the machine-wide lock: never while a launch waits for its start line, and never
        // between the gateway's check of the VM and its exec.
        const result = await exclusive((token) => life(token).stop(name));
        if (!result.ok) {
          logger.log('warn', 'project vm: forced stop failed', {
            projectId,
            failure: result.failure,
          });
          repo.setLastError(
            projectId,
            `An agent did not stop and the VM could not be stopped. ${FAILURE_TEXT[result.failure]}`,
          );
          return false;
        }
        repo.setLastError(projectId, FORCED_STOP_NOTE);
        logger.log('warn', 'project vm stopped because an agent did not stop', { projectId });
        return true;
      });
      return stopped;
    } catch (error) {
      logger.log('warn', 'project vm: forced stop failed', errorFields(error));
      return false;
    }
  }

  /**
   * Runs `run` under the machine-wide lock, the one launch authorization holds from its policy check
   * to the spawn. A policy save made through it cannot land in the middle of an authorization.
   */
  function underLock<T>(run: () => T): Promise<T> {
    return exclusive(() => Promise.resolve(run()));
  }

  async function applyPolicy(projectId: string): Promise<void> {
    if (deps.policy === undefined) return;
    try {
      await exclusive(async (token) => {
        if (removing.has(projectId) || repo.get(projectId) === undefined) return;
        await applyUnder(projectId, token);
      });
    } catch (error) {
      logger.log('warn', 'project vm: policy apply failed', { projectId, ...errorFields(error) });
    }
  }

  function creating(projectId: string): boolean {
    return busy.get(projectId) === 'create';
  }

  /**
   * ADR-0043 §6: the exec gateway's lock. `run` gets the VM's state as sbx reports it now (never
   * cached) and its generation, while the machine-wide lock of VM switching is held, so nothing
   * the app does can stop or start a VM until `run` is done. Not re-entrant.
   */
  async function withExecLock<T>(
    projectId: string,
    run: (vm: {
      name: string;
      state: 'running' | 'down' | 'unknown';
      generation: number;
      policyHolds: (binding: PolicyBinding) => Promise<PolicyVerdict>;
    }) => Promise<T>,
  ): Promise<T> {
    const name = nameOf(projectId);
    return exclusive(async () => {
      dropListCache();
      const listed = await list().catch(() => null);
      let state: 'running' | 'down' | 'unknown' = 'unknown';
      if (listed !== null && listed.ok) {
        const status = listed.value.find((v) => v.name === name)?.status;
        state =
          status === 'running'
            ? 'running'
            : status === undefined || status === 'stopped'
              ? 'down'
              : 'unknown';
      }
      return run({
        name,
        state,
        generation: generations.get(name) ?? 0,
        // False on any doubt, and for a binding in an app with no enforcer (it never has one).
        policyHolds: (binding) =>
          deps.policy?.verify(projectId, binding) ?? Promise.resolve('changed' as const),
      });
    });
  }

  /**
   * ADR-0043 §6: one access to the project's VM folder. Under the machine-wide lock the VM's state
   * is read from sbx (never from a cache): running, `running` gets a lease (no switch stops the VM
   * meanwhile) and runs after the lock is let go; stopped or gone, `stopped` runs while the lock
   * is held, so no start (the owner's, an agent's, a switch) can run until the host is done.
   */
  async function useVm<T>(
    projectId: string,
    ops: { running: (name: string) => Promise<T>; stopped: () => Promise<T> },
  ): Promise<T> {
    const name = nameOf(projectId);
    let lease: (() => void) | undefined;
    const held = await exclusive(async () => {
      dropListCache();
      const listed = await list();
      if (!listed.ok) throw new HttpError(503, 'sbx_unavailable', FAILURE_TEXT[listed.failure]);
      const status = listed.value.find((s) => s.name === name)?.status;
      if (status === 'running') {
        lease = takeLease(projectId);
        return { inVm: true as const };
      }
      if (status === undefined || status === 'stopped') {
        return { inVm: false as const, value: await ops.stopped() };
      }
      // `starting`, `stopping` or a state this app does not know: neither is safe.
      throw new HttpError(
        409,
        'vm_state_unknown',
        "The project's VM is neither running nor stopped; try again in a moment",
      );
    });
    if (!held.inVm) return held.value;
    try {
      return await ops.running(name);
    } finally {
      lease?.();
    }
  }

  // ---- removing a project, and the startup reconcile ----
  /**
   * Deletes `<projectsDir>/<id>` only when it is a real folder whose real path is strictly inside
   * the real projects folder, and neither is, contains nor lies inside a protected path (project
   * removal protects the project's own repository folder).
   */
  async function removeFolder(
    projectId: string,
    protect: readonly string[],
  ): Promise<'removed' | 'missing' | 'refused'> {
    if (!FOLDER_ID.test(projectId)) return 'refused';
    const root = await projectsRoot();
    if (!root.ok) return root.reason === 'missing' ? 'missing' : 'refused';
    const folder = join(projectsDir, projectId);
    const entry = await lstatOrNull(folder);
    if (entry === null) return 'missing';
    // A symlink is left alone: it is not followed and not ours to judge.
    if (entry.isSymbolicLink() || !entry.isDirectory()) return 'refused';
    const real = await realpath(folder);
    if (real === root.real || !isPathInside(root.real, real)) return 'refused';
    for (const path of protect) {
      const resolved = await realpath(path).catch(() => path);
      for (const protectedPath of new Set([path, resolved])) {
        if (isPathInside(protectedPath, real) || isPathInside(real, protectedPath))
          return 'refused';
      }
    }
    // ADR-0043: moved out of the agents' reach first (a VM may still run), then removed.
    const outcome = await createVmLayout({ dataDir: deps.dataDir }).trash(folder);
    if (outcome === 'left') {
      logger.log('warn', 'project vm: folder left unremoved', { projectId });
      return 'refused';
    }
    return outcome === 'missing' ? 'missing' : 'removed';
  }

  /**
   * The project's sandbox: removed when the project has a record of it, or when it is ACP-owned.
   * A sandbox with the name that is neither is another tool's: left alone.
   */
  async function removeProjectSandbox(
    projectId: string,
  ): Promise<'removed' | 'failed' | 'skipped' | 'missing'> {
    const name = nameOf(projectId);
    if (repo.get(projectId)?.name !== name) {
      const listed = await sbx.list();
      if (!listed.ok) {
        logger.log('warn', 'project vm: not removed with its project', {
          projectId,
          failure: listed.failure,
        });
        return 'failed';
      }
      const entry = listed.value.find((s) => s.name === name);
      if (entry === undefined) return 'missing';
      const root = await projectsRoot();
      if (!root.ok || !(await isAcpOwned(entry, root.real))) {
        logger.log('warn', 'project vm: a sandbox with this name is not ours, left alone', {
          projectId,
        });
        return 'skipped';
      }
    }
    const removed = await exclusive((token) => life(token).remove(name));
    if (removed.ok) return 'removed';
    logger.log('warn', 'project vm: not removed with its project', {
      projectId,
      failure: removed.failure,
    });
    return 'failed';
  }

  async function removeForProject(projectId: string, protect: readonly string[]): Promise<void> {
    if (removing.has(projectId)) return;
    // Marked before anything awaits: new actions answer 409, the one in flight is waited for, so
    // it cannot make the folder or the VM again behind the cleanup.
    removing.add(projectId);
    try {
      await inflight.get(projectId);
      let vm: 'removed' | 'failed' | 'skipped' | 'missing' = 'failed';
      try {
        vm = await removeProjectSandbox(projectId);
      } catch (error) {
        logger.log('warn', 'project vm: not removed with its project', errorFields(error));
      }
      try {
        repo.remove(projectId);
      } catch (error) {
        logger.log('warn', 'project vm: record not removed', errorFields(error));
      }
      let folder: 'removed' | 'missing' | 'refused' | 'failed' | 'kept';
      if (vm !== 'removed' && vm !== 'missing') {
        // ADR-0043 §6: a sandbox that may still run (or one this app does not own, which may
        // mount it) keeps the folder: the host removes in it only once no VM can.
        folder = 'kept';
      } else {
        try {
          folder = await removeFolder(projectId, protect);
        } catch (error) {
          folder = 'failed';
          logger.log('warn', 'project vm: folder not removed', errorFields(error));
        }
      }
      logger.log('info', 'project vm removed with its project', { projectId, vm, folder });
    } catch (error) {
      // Nothing here may block removing the project.
      logger.log('warn', 'project vm: cleanup failed', errorFields(error));
    } finally {
      removing.delete(projectId);
      dropListCache();
    }
  }

  async function reconcile(): Promise<{ removed: number }> {
    let removed = 0;
    let failed = 0;
    let skipped = 0;
    try {
      const listed = await sbx.list();
      if (!listed.ok) {
        // No sbx on this machine is the usual case, not a problem.
        logger.log(
          listed.failure === 'not-installed' ? 'info' : 'warn',
          'project vm: reconcile could not list',
          { failure: listed.failure },
        );
        return { removed };
      }
      const root = await projectsRoot();
      if (!root.ok) {
        // A projects folder that is a symlink may lead into another data folder: trust nothing.
        logger.log(root.reason === 'missing' ? 'info' : 'warn', 'project vm: reconcile skipped', {
          reason: root.reason,
          sandboxes: listed.value.length,
        });
        return { removed };
      }
      for (const entry of listed.value) {
        if (!PROJECT_VM_NAME.test(entry.name)) continue;
        if (!(await isAcpOwned(entry, root.real))) continue;
        const id = entry.name.slice(VM_NAME_PREFIX.length);
        try {
          // The project's action slot: a create in progress (no record yet) or a removal keeps it,
          // and the record is read again under it, not taken from a snapshot made before.
          const result = await locked<'kept' | 'removed' | 'failed'>(id, 'remove', async () => {
            if (repo.get(id) !== undefined) return 'kept';
            return (await exclusive((token) => life(token).remove(entry.name))).ok
              ? 'removed'
              : 'failed';
          });
          if (result === 'removed') removed++;
          else if (result === 'failed') failed++;
        } catch (error) {
          if (!(error instanceof HttpError && error.code === 'vm_busy')) throw error;
          skipped++;
        }
      }
    } catch (error) {
      logger.log('warn', 'project vm: reconcile failed', errorFields(error));
    }
    dropListCache();
    logger.log('info', 'project vm reconcile', { removed, failed, skipped });
    return { removed };
  }

  return {
    status,
    create,
    start,
    stop,
    remove,
    removeForProject,
    reconcile,
    ensureRunning,
    applyPolicy,
    underLock,
    forceStop,
    creating,
    useVm,
    withExecLock,
  };
}
