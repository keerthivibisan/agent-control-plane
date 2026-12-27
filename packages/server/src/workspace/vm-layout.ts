import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { VmRefusedError, WorkspaceError } from './errors.js';
import { isSafeId } from './ids.js';
import {
  extractTar,
  packTree,
  plainRelative,
  VM_SNAPSHOT_LIMITS,
  type TarLimits,
} from './vm-tar.js';

/**
 * Where a project with a VM keeps the folders its agents work in (ADR-0043 §1–2): the VM sees one
 * host folder, `<dataDir>/projects/<projectId>/`, so every agent folder of that project lives
 * inside it, at the same path on the host and in the VM. A project without a VM keeps the legacy
 * folders directly under the data dir; this module never touches those.
 *
 * Agents in the VM are root and can write anywhere inside the project folder, so nothing in it is
 * trusted: each level is checked with `lstat` (never followed as a link) before it is used, and
 * the folder's real path must be exactly `<real dataDir>/projects/<projectId>`.
 */

/**
 * ADR-0043: host-only folders (`<dataDir>/vm-staging/<uuid>`) where the app writes what it then
 * moves into a VM folder in one `rename`. Outside every project folder, so no agent can reach them.
 */
export const VM_STAGING_DIR = 'vm-staging';

/**
 * ADR-0043: host-only folder (`<dataDir>/vm-trash/<uuid>`) a VM folder's content is moved into, in
 * one checked `rename`, before it is removed: once there no agent can swap a folder of it for a
 * link mid-removal. Something whose move did not check out is left there, never removed.
 */
export const VM_TRASH_DIR = 'vm-trash';

/** What `trash` did: removed, nothing there, or left in the trash (or in place) unremoved. */
export type TrashOutcome = 'removed' | 'missing' | 'left';

/**
 * ADR-0043 §6: host-only folders (`<dataDir>/vm-snapshots/<uuid>`, mode 700) a VM tree is copied
 * into, as a tar from inside the VM, for host git to read. Removed after each use.
 */
export const VM_SNAPSHOTS_DIR = 'vm-snapshots';

/**
 * ADR-0043 §6: the commands that reach a project's VM folder from inside its VM (`sbx exec`, the
 * server's `vm/vm-exec.ts`). Inside the VM only the workspace is mounted, so a link an agent made
 * there never leads to a host path. `argv` arrays come from `@acp/core` (`sbxVm…Argv`).
 */
export interface VmExec {
  /** The VM's workspace as recorded (its real path, the same inside the VM), or undefined. */
  workspaceOf(projectId: string): string | undefined;
  /** The VM running (started when stopped, as an agent launch would) for a write: see the service. */
  ensureRunning(
    projectId: string,
  ): Promise<{ ok: true; name: string; release: () => void } | { ok: false; reason: string }>;
  /** `VmFolderAccess.useVm`: in the VM when it runs, on the host (lock held) when it is stopped. */
  useVm<T>(
    projectId: string,
    ops: { running: (name: string) => Promise<T>; stopped: () => Promise<T> },
  ): Promise<T>;
  /**
   * Runs one `sbx` command. `stdin` is streamed in and closed; `stdout`, when given, consumes the
   * output (otherwise it is dropped). Rejects (`WorkspaceError`, a fixed sentence) on a non-zero
   * exit, a time-out or a consumer that rejects. Never logs output.
   */
  run(
    projectId: string,
    args: readonly string[],
    io?: {
      stdin?: Readable;
      stdout?: (out: Readable) => Promise<unknown>;
      /** Refused (`VmRefusedError`, `stale`) unless the VM is still this generation. */
      generation?: number;
    },
  ): Promise<void>;
}

/** The argv builders `VmExec.run` is given; injected so this module stays free of `@acp/core`. */
export interface VmArgv {
  place(input: { name: string; workspace: string; parent: string; target: string }): string[];
  overwrite(input: {
    name: string;
    workspace: string;
    tree: string;
    remove: readonly string[];
  }): string[];
  remove(input: { name: string; workspace: string; path: string }): string[];
  snapshot(input: {
    name: string;
    workspace: string;
    tree: string;
    names: readonly string[];
    paths: readonly string[];
  }): string[];
  maxPaths: number;
}

/** The app's own content going into a VM (a stage, a merge result) is not capped. */
const UNCAPPED: TarLimits = {
  maxBytes: Number.POSITIVE_INFINITY,
  maxEntries: Number.POSITIVE_INFINITY,
};

/** ADR-0043 §6: how a VM folder is reached (`VmExec` and the argv builders it runs). */
export interface VmFolderReach {
  exec: VmExec;
  argv: VmArgv;
}

/** What a snapshot leaves out: `names` at any level (besides `.git`), `paths` from the top. */
export interface SnapshotExcludes {
  names: readonly string[];
  paths: readonly string[];
}

/** The agent folders a VM project's folder holds (its own subfolders). */
export type VmFolderKind = 'worktrees' | 'ticket-checkouts' | 'review-checkouts' | 'read' | 'runs';

export interface VmLayoutDeps {
  dataDir: string;
  /** The VM workspace the database records for a project, or undefined when it has no VM. */
  projectRootOf?: ((projectId: string) => string | undefined) | undefined;
  /**
   * Start-up sweeps only enter a project folder this says is safe (its VM was stopped first, so
   * no agent can change the folder while it is removed). Absent: every project folder.
   */
  sweepable?: ((projectId: string) => boolean) | undefined;
  /** `fs.rename`; tests inject one that races (an agent swapping a folder mid-move). */
  rename?: (from: string, to: string) => Promise<void>;
  /**
   * ADR-0043 §6: how the VM folder is reached while its VM may run. Absent: every `place`,
   * `remove`, `snapshot` and `overwrite` refuses (the host has no safe way in).
   */
  exec?: VmExec | undefined;
  argv?: VmArgv | undefined;
  /** Caps of a snapshot (default `VM_SNAPSHOT_LIMITS`). */
  snapshotLimits?: TarLimits;
}

export interface VmLayout {
  /**
   * The real folder of the project's VM (`<dataDir>/projects/<id>`), or undefined when the project
   * has no VM. Refuses (`invalid-workspace`) a recorded folder that is not exactly that real
   * path, a symlink, or, unless `missing` is `'undefined'`, one that does not exist.
   */
  rootOf(
    projectId: string,
    options?: { missing?: 'throw' | 'undefined' },
  ): Promise<string | undefined>;
  /**
   * `<vmRoot>/<kind>`, as a path only: nothing is made or looked at on the host (ADR-0043 §6). A
   * folder is made inside the VM when something is placed in it.
   */
  kindDir(vmRoot: string, kind: VmFolderKind): Promise<string>;
  /** `<parent>/<name>` for a plain name, as a path only (see `kindDir`). */
  childDir(parent: string, name: string): Promise<string>;
  /** `<vmRoot>/<kind>` when it exists as a real folder; null otherwise (never made, never followed). */
  existingKindDir(vmRoot: string, kind: VmFolderKind): Promise<string | null>;
  /**
   * Every real project folder under `<dataDir>/projects` (links and files are left out) that
   * start-up sweeps may enter (`sweepable`).
   */
  projectFolders(): Promise<string[]>;
  /**
   * The project and its folder when `path` lies in `<dataDir>/projects/<id>/…` (a prefix test on
   * real paths: it proves where the path is, not that the project has a VM).
   */
  locate(path: string): Promise<{ projectId: string; folder: string } | undefined>;
  /**
   * Every folder from `<real dataDir>/projects` down to `path` (included), as `dev:ino`, checked
   * with `lstat`: each must be a real folder, never a link. Refuses (`invalid-workspace`) a path
   * outside `<real dataDir>/projects` or any level that is not a real folder. Comparing two
   * answers proves no level was swapped in between.
   */
  realChain(path: string): Promise<string[]>;
  /** `realChain` without the answer: refuses when a level is a link or not a folder. */
  assertRealChain(path: string): Promise<void>;
  /**
   * A fresh, empty host-only folder (`<real dataDir>/vm-staging/<uuid>`, mode 700) to build what
   * `place` moves into a VM folder. Never inside a project folder.
   */
  stage(): Promise<string>;
  /**
   * ADR-0043 §6: puts the content of `staged` (a folder inside a `stage()` folder) at the new
   * folder `<parent>/<name>` of a VM folder, from inside the VM: the VM is made to run (as an
   * agent launch would), the content goes in as one tar stream and is extracted by the VM's own
   * `tar` into a folder `mkdir` makes there, which refuses anything already at that path. The
   * host never writes into the VM folder itself. The stage folder is removed. Returns the path.
   */
  place(staged: string, parent: string, name: string): Promise<string>;
  /**
   * ADR-0043 §6: removes `path` (strictly inside a project's VM folder). VM running: `rm -rf`
   * inside the VM. VM stopped (confirmed by sbx, and held stopped meanwhile): the host `trash`.
   */
  remove(path: string): Promise<TrashOutcome>;
  /**
   * ADR-0043 §6: a host-only copy of the tree at `tree` (inside a VM folder) in a new folder under
   * `<dataDir>/vm-snapshots/`, without `.git` and the `exclude`d entries. VM running: a tar made
   * by the VM's `tar` and read by the strict extractor (`vm-tar.ts`). VM stopped (held so): the
   * host packs the tree itself, never through a link, after `realChain` proved its levels. The
   * caller removes it with `dropSnapshot`. With `running` (a read that must never act on a
   * stopped VM's folder): a stopped or absent VM refuses (`VmRefusedError`, `not-running`) and
   * `running.generation`, when given, must still be the VM's (`stale`).
   */
  snapshot(
    tree: string,
    exclude: SnapshotExcludes,
    running?: { generation?: number },
  ): Promise<string>;
  dropSnapshot(snapshot: string): Promise<void>;
  /**
   * ADR-0043 §6: writes the files and links `write` (relative paths, read from the host-only
   * `source` folder) into `tree` inside the VM, after removing `remove` and `write` there. Used to
   * bring the result of a host merge (done in a snapshot) back into the agent's tree.
   */
  overwrite(
    tree: string,
    source: string,
    write: readonly string[],
    remove: readonly string[],
  ): Promise<void>;
  /**
   * Host only, for a VM that is stopped or gone (start-up sweeps, project removal, `remove` with
   * the VM held stopped). Removes `path` (inside `<dataDir>/projects`, raw or real) without ever removing
   * through a folder an agent can change: it is first moved, in one `rename`, to a new folder in
   * `<real dataDir>/vm-trash/` (outside every project folder), with every level from
   * `<dataDir>/projects` down to its parent a real folder with the same `dev:ino` before and after
   * and the moved entry the one `lstat` saw. Only then is it removed, inside the trash. On any
   * mismatch nothing is removed (`left`): what moved stays in the trash for the owner to look at.
   * A link at `path` is moved and removed itself, never followed.
   */
  trash(path: string): Promise<TrashOutcome>;
}

export function createVmLayout(deps: VmLayoutDeps): VmLayout {
  const refuse = (message: string): WorkspaceError =>
    new WorkspaceError('invalid-workspace', message);

  /** `<real dataDir>/projects` when it is a real folder there; null when it does not exist. */
  async function projectsDir(): Promise<string | null> {
    let realData: string;
    try {
      realData = await realpath(deps.dataDir);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return null;
      throw error;
    }
    const dir = join(realData, 'projects');
    let stats;
    try {
      stats = await lstat(dir);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return null;
      throw error;
    }
    // `projects` itself a link would put every project folder outside the data dir.
    if (!stats.isDirectory()) throw refuse('The projects folder is not a real folder');
    return dir;
  }

  /** `<parent>/<name>` for a plain name; nothing on the host is made or looked at. */
  function pathOf(parent: string, name: string): Promise<string> {
    if (name === '' || name === '.' || name === '..' || name.includes(sep) || name.includes('\0')) {
      return Promise.reject(refuse('Not a plain folder name'));
    }
    return Promise.resolve(join(parent, name));
  }

  /**
   * The project, its recorded VM workspace and the executor for `path` strictly inside that
   * workspace (a test on text only: nothing on the host is followed). Refuses otherwise.
   */
  async function vmOf(
    path: string,
  ): Promise<{ projectId: string; workspace: string; exec: VmExec; argv: VmArgv }> {
    const exec = deps.exec;
    const argv = deps.argv;
    if (exec === undefined || argv === undefined) {
      throw refuse("The app has no safe way into this project's VM folder");
    }
    const projects = await projectsDir();
    const place = projects === null ? undefined : locateIn(projects, path);
    if (place === undefined || path === place.folder || path.split(sep).includes('..')) {
      throw refuse("The path is not inside a project's VM folder");
    }
    const workspace = exec.workspaceOf(place.projectId);
    if (workspace !== place.folder) {
      throw refuse("The project's VM folder is not the VM's workspace");
    }
    return { projectId: place.projectId, workspace, exec, argv };
  }

  function locateIn(
    projects: string,
    path: string,
  ): { projectId: string; folder: string } | undefined {
    if (!path.startsWith(projects + sep)) return undefined;
    const id = path.slice(projects.length + 1).split(sep)[0];
    return id !== undefined && isSafeId(id)
      ? { projectId: id, folder: join(projects, id) }
      : undefined;
  }

  /** Runs `write(name)` with the project's VM running and held so (a lease) until it is done. */
  async function withRunning<T>(
    projectId: string,
    exec: VmExec,
    write: (name: string) => Promise<T>,
  ): Promise<T> {
    const ready = await exec.ensureRunning(projectId);
    if (!ready.ok) throw refuse(ready.reason);
    try {
      return await write(ready.name);
    } finally {
      ready.release();
    }
  }

  async function realChain(path: string): Promise<string[]> {
    const projects = await projectsDir();
    if (projects === null || !(path === projects || path.startsWith(projects + sep))) {
      throw refuse('The folder is not inside the projects folder');
    }
    const parts = path === projects ? [] : path.slice(projects.length + 1).split(sep);
    const chain: string[] = [];
    let current = projects;
    for (const part of ['', ...parts]) {
      if (part === '.' || part === '..') throw refuse('The folder path is not plain');
      if (part !== '') current = join(current, part);
      const stats = await lstat(current).catch(() => null);
      if (stats === null || !stats.isDirectory()) {
        throw refuse("A level of a project's VM folder is missing, a link or not a folder");
      }
      chain.push(`${stats.dev}:${stats.ino}`);
    }
    return chain;
  }

  async function stagingRoot(): Promise<string> {
    const realData = await realpath(deps.dataDir);
    const root = join(realData, VM_STAGING_DIR);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const stats = await lstat(root);
    if (!stats.isDirectory()) throw refuse('The staging folder is not a real folder');
    return root;
  }

  async function stage(): Promise<string> {
    const path = join(await stagingRoot(), randomUUID());
    await mkdir(path, { mode: 0o700 });
    return path;
  }

  async function place(staged: string, parent: string, name: string): Promise<string> {
    const root = await stagingRoot();
    const stageDir = dirname(staged);
    try {
      if (dirname(stageDir) !== root || (await pathOf(parent, name).catch(() => null)) === null) {
        throw refuse('Not a staged folder or not a plain name');
      }
      const target = join(parent, name);
      const { projectId, workspace, exec, argv } = await vmOf(target);
      const own = await lstat(staged);
      if (!own.isDirectory()) throw refuse('The staged content is not a folder');
      await withRunning(projectId, exec, async (vmName) => {
        const args = argv.place({ name: vmName, workspace, parent, target });
        await exec.run(projectId, args, { stdin: packTree(staged, { limits: UNCAPPED }) });
      });
      return target;
    } finally {
      await rm(stageDir, { recursive: true, force: true });
    }
  }

  async function snapshotsRoot(): Promise<string> {
    const root = join(await realpath(deps.dataDir), VM_SNAPSHOTS_DIR);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await lstat(root)).isDirectory())
      throw refuse('The snapshots folder is not a real folder');
    return root;
  }

  async function snapshot(
    tree: string,
    exclude: SnapshotExcludes,
    running?: { generation?: number },
  ): Promise<string> {
    const { projectId, workspace, exec, argv } = await vmOf(tree);
    const into = join(await snapshotsRoot(), randomUUID());
    await mkdir(into, { mode: 0o700 });
    const limits = deps.snapshotLimits ?? VM_SNAPSHOT_LIMITS;
    const names = new Set(['.git', ...exclude.names]);
    const paths = new Set(exclude.paths);
    for (const p of paths) if (!plainRelative(p)) throw refuse('Not a plain path to leave out');
    try {
      await exec.useVm(projectId, {
        running: async (vmName) => {
          const args = argv.snapshot({
            name: vmName,
            workspace,
            tree,
            names: [...names],
            paths: [...paths],
          });
          await exec.run(projectId, args, {
            stdout: (out) => extractTar(out, into, limits),
            ...(running?.generation === undefined ? {} : { generation: running.generation }),
          });
        },
        stopped: async () => {
          if (running !== undefined) {
            throw new VmRefusedError('not-running', "The project's VM is not running");
          }
          // Held stopped: nothing changes the folder now. Every level must still be a real folder
          // (a link planted earlier would lead the copy to a host folder).
          const before = await realChain(tree);
          const packed = packTree(tree, {
            limits,
            exclude: (rel, base) => names.has(base) || paths.has(rel),
          });
          await extractTar(packed, into, limits);
          if ((await realChain(tree)).join('/') !== before.join('/')) {
            throw refuse("A level of the project's VM folder changed while the app copied it");
          }
        },
      });
      return into;
    } catch (error) {
      await rm(into, { recursive: true, force: true });
      throw error;
    }
  }

  async function dropSnapshot(path: string): Promise<void> {
    const root = await snapshotsRoot();
    if (dirname(path) !== root) throw refuse('Not a snapshot folder');
    // `rm` removes links as links; nothing under a snapshot is followed.
    await rm(path, { recursive: true, force: true });
  }

  async function overwrite(
    tree: string,
    source: string,
    write: readonly string[],
    remove: readonly string[],
  ): Promise<void> {
    const { projectId, workspace, exec, argv } = await vmOf(tree);
    for (const p of [...write, ...remove]) {
      if (!plainRelative(p) || p.split('/')[0] === '.git')
        throw refuse('Not a plain path in the tree');
    }
    const removeAll = [...new Set([...remove, ...write])];
    await withRunning(projectId, exec, async (vmName) => {
      for (let i = 0; i < removeAll.length; i += argv.maxPaths) {
        const batch = removeAll.slice(i, i + argv.maxPaths);
        await exec.run(
          projectId,
          argv.overwrite({ name: vmName, workspace, tree, remove: batch }),
          {
            stdin: packTree(source, { only: [] }),
          },
        );
      }
      if (write.length > 0) {
        await exec.run(projectId, argv.overwrite({ name: vmName, workspace, tree, remove: [] }), {
          stdin: packTree(source, { only: write, limits: UNCAPPED }),
        });
      }
    });
  }

  async function removeVm(path: string): Promise<TrashOutcome> {
    const { projectId, workspace, exec, argv } = await vmOf(path);
    return exec.useVm(projectId, {
      running: async (vmName) => {
        await exec.run(projectId, argv.remove({ name: vmName, workspace, path }));
        return 'removed' as const;
      },
      // Held stopped: the host trash (moved out of the folder, checked, then removed).
      stopped: () => trash(path),
    });
  }

  /** `path` with a raw `<dataDir>/projects` prefix rebased onto the real projects folder. */
  function onRealProjects(path: string, projects: string): string | null {
    if (path === projects || path.startsWith(projects + sep)) return path;
    const raw = join(deps.dataDir, 'projects');
    if (path === raw || path.startsWith(raw + sep)) return projects + path.slice(raw.length);
    return null;
  }

  async function trash(path: string): Promise<TrashOutcome> {
    const projects = await projectsDir();
    if (projects === null) return 'missing';
    const target = onRealProjects(path, projects);
    if (target === null || target === projects) {
      throw refuse('Not a folder inside the projects folder');
    }
    const parent = dirname(target);
    const before = await realChain(parent).catch(() => null);
    const seen = await lstat(target).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 'ENOENT') return null;
      throw error;
    });
    if (seen === null) return 'missing';
    // A level above is a link or gone: moving would go through it. Left in place.
    if (before === null) return 'left';
    const bin = join(await realpath(deps.dataDir), VM_TRASH_DIR);
    await mkdir(bin, { recursive: true, mode: 0o700 });
    if (!(await lstat(bin)).isDirectory()) throw refuse('The trash folder is not a real folder');
    const moved = join(bin, randomUUID());
    try {
      await (deps.rename ?? rename)(target, moved);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return 'missing';
      return 'left';
    }
    const after = await realChain(parent).catch(() => null);
    const there = await lstat(moved).catch(() => null);
    const same =
      after !== null &&
      after.join('/') === before.join('/') &&
      there !== null &&
      there.dev === seen.dev &&
      there.ino === seen.ino;
    if (!same) return 'left';
    await rm(moved, { recursive: true, force: true });
    return 'removed';
  }

  return {
    realChain,
    stage,
    place,
    trash,
    remove: removeVm,
    snapshot,
    dropSnapshot,
    overwrite,
    async assertRealChain(path) {
      await realChain(path);
    },

    async rootOf(projectId, options = {}) {
      const recorded = deps.projectRootOf?.(projectId);
      if (recorded === undefined) return undefined;
      if (!isSafeId(projectId)) throw new WorkspaceError('invalid-id', 'Unsafe project id');
      const projects = await projectsDir();
      const expected = projects === null ? null : join(projects, projectId);
      let stats = null;
      if (expected !== null) {
        stats = await lstat(expected).catch((error: unknown) => {
          if ((error as { code?: unknown }).code === 'ENOENT') return null;
          throw error;
        });
      }
      if (expected === null || stats === null) {
        if (options.missing === 'undefined') return undefined;
        throw refuse("The project's VM folder does not exist");
      }
      if (!stats.isDirectory()) throw refuse("The project's VM folder is not a real folder");
      if (!isAbsolute(recorded)) throw refuse("The project's VM folder is not an absolute path");
      let real: string;
      try {
        real = await realpath(recorded);
      } catch {
        throw refuse("The project's recorded VM folder does not exist");
      }
      if (real !== expected) {
        throw refuse("The project's VM folder is not its folder under the data folder");
      }
      return expected;
    },

    kindDir: (vmRoot, kind) => pathOf(vmRoot, kind),
    childDir: (parent, name) => pathOf(parent, name),

    async existingKindDir(vmRoot, kind) {
      const path = join(vmRoot, kind);
      try {
        return (await lstat(path)).isDirectory() ? path : null;
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return null;
        throw error;
      }
    },

    async projectFolders() {
      const projects = await projectsDir();
      if (projects === null) return [];
      const found: string[] = [];
      for (const entry of await readdir(projects, { withFileTypes: true })) {
        // A Dirent is not resolved through links: a link here is neither a directory nor kept.
        if (!entry.isDirectory() || !isSafeId(entry.name)) continue;
        // ADR-0043: a project whose VM could not be stopped first keeps its folders this time.
        if (deps.sweepable !== undefined && !deps.sweepable(entry.name)) continue;
        found.push(join(projects, entry.name));
      }
      return found;
    },

    async locate(path) {
      const projects = await projectsDir();
      return projects === null ? undefined : locateIn(projects, path);
    },
  };
}
