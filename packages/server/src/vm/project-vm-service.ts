import { lstat, mkdir, realpath, rm, statfs } from 'node:fs/promises';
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
import type {
  SbxAvailability,
  SbxClient,
  SbxFailure,
  SbxResult,
  ProjectVmService,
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
 * - at most one project VM runs at a time: create and start stop the others first (ADR-0043 §2);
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

const folderUnsafe = (message: string): HttpError =>
  new HttpError(409, 'vm_folder_unsafe', message);

export function createProjectVmService(deps: ProjectVmServiceDeps): ProjectVmService {
  const { repo, sbx, logger } = deps;
  const freeBytes = deps.freeBytes ?? defaultFreeBytes;
  const statusCacheMs = deps.statusCacheMs ?? DEFAULT_LIST_CACHE_MS;
  const projectsDir = join(deps.dataDir, 'projects');
  const busy = new Map<string, Action>();
  /** The settled (never rejecting) promise of the action in flight, so a removal can wait for it. */
  const inflight = new Map<string, Promise<void>>();
  /** Projects whose VM and folder are being removed with them: no new action starts. */
  const removing = new Set<string>();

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

  /**
   * Stops every other running project VM: those with a record, and those that are ACP-owned
   * without one (a leftover the reconcile has not removed yet). A failure stops the action.
   */
  async function stopOthers(projectId: string, sandboxes: readonly SbxSandbox[]): Promise<void> {
    const own = nameOf(projectId);
    const recorded = new Set(repo.list().map((r) => r.name));
    const root = await projectsRoot();
    for (const entry of sandboxes) {
      if (entry.status !== 'running' || entry.name === own) continue;
      if (!recorded.has(entry.name) && !(root.ok && (await isAcpOwned(entry, root.real)))) continue;
      const stopped = await sbx.stop(entry.name);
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
      const workspace = await ensureFolder(projectId);
      await stopOthers(projectId, sandboxes);
      let created: SbxResult<void>;
      try {
        created = await sbx.create({ name, memoryMiB, workspace });
      } catch (error) {
        if (!(error instanceof ProjectVmArgvError)) throw error;
        throw folderUnsafe('The data folder path cannot be used for a VM');
      }
      if (!created.ok) {
        logger.log('warn', 'project vm: create failed', { projectId, failure: created.failure });
        // A half-made VM would be an orphan: remove it on a best effort.
        await sbx.remove(name).catch(() => undefined);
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
        await sbx.remove(name).catch(() => undefined);
        throw error;
      }
      logger.log('info', 'project vm created', { projectId, memoryMiB });
    });
  }

  async function start(projectId: string): Promise<ProjectVmDto> {
    projectOrThrow(projectId);
    const name = nameOf(projectId);
    return guarded(projectId, 'start', async () => {
      if (repo.get(projectId) === undefined) throw absent();
      const sandboxes = await liveList();
      await stopOthers(projectId, sandboxes);
      const started = await sbx.start(name);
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
    });
  }

  async function stop(projectId: string): Promise<ProjectVmDto> {
    projectOrThrow(projectId);
    const name = nameOf(projectId);
    return guarded(projectId, 'stop', async () => {
      if (repo.get(projectId) === undefined) throw absent();
      const stopped = await sbx.stop(name);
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
      const removed = await sbx.remove(name);
      if (!removed.ok) {
        logger.log('warn', 'project vm: remove failed', { projectId, failure: removed.failure });
        repo.setLastError(
          projectId,
          `The VM could not be removed. ${FAILURE_TEXT[removed.failure]}`,
        );
        throw new HttpError(502, 'vm_remove_failed', 'The VM could not be removed');
      }
      repo.remove(projectId);
      logger.log('info', 'project vm removed', { projectId });
    });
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
    await rm(real, { recursive: true, force: true });
    return 'removed';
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
    const removed = await sbx.remove(name);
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
      let folder: 'removed' | 'missing' | 'refused' | 'failed';
      try {
        folder = await removeFolder(projectId, protect);
      } catch (error) {
        folder = 'failed';
        logger.log('warn', 'project vm: folder not removed', errorFields(error));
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
            return (await sbx.remove(entry.name)).ok ? 'removed' : 'failed';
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

  return { status, create, start, stop, remove, removeForProject, reconcile };
}
