import { mkdir, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { errorFields, silentLogger, type Logger } from '../logger.js';
import {
  GitCommandError,
  SAFE_GIT_CONFIG,
  WorkspaceError,
  addVmWorktree,
  createGitRunner,
  createVmLayout,
  isSafeId,
  vmConfinedRoots,
  isInsideRoot,
  type GitRunner,
  type VmFolderReach,
} from '../workspace/index.js';

/**
 * The reviewer's temporary checkout (ADR-0019; the "Run checks now" mechanism of ADR-0017 §3):
 * the project's committed HEAD (its main branch, where helpers' changes were merged) checked out
 * into a **detached** worktree under `<dataDir>/review-checkouts/<runId>/<agentRunId>`. The
 * reviewer reads it, read-only; it is removed when the reviewer ends, and on start for any a crash
 * left behind. ADR-0021: a change reviewer's checkout is of the helper's sealed commit, and the
 * final reviewer's of the ticket branch tip, both given as `commit`. The owner's working tree is never used. Git calls use the workspace module's runner
 * and safety config (argv only, no hooks, no fsmonitor, no submodules).
 *
 * ADR-0043 (proposed): for a project with a VM the checkout is made at
 * `<dataDir>/projects/<projectId>/review-checkouts/<runId>/<agentRunId>` instead, the one host
 * folder its VM sees. Other projects keep the folder above.
 */

export interface ReviewCheckout {
  runId: string;
  agentRunId: string;
  /** Top of the project's repository; the checkout is registered there. */
  repoRoot: string;
  /** The checkout itself. */
  path: string;
  /** Where the reviewer works: the checkout plus the project's subfolder inside its repository. */
  cwd: string;
  /** The commit checked out. */
  commit: string;
}

export interface ReviewCheckouts {
  /**
   * `commit` (ADR-0021): a change reviewer's checkout of one sealed change, or the final reviewer's
   * of the ticket branch tip; absent, the project's HEAD (ADR-0019, before the review loop).
   * `projectId` (ADR-0043): for a project with a VM, the checkout goes inside its VM folder.
   */
  create(
    projectRoot: string,
    runId: string,
    agentRunId: string,
    commit?: string,
    projectId?: string,
  ): Promise<ReviewCheckout>;
  remove(checkout: ReviewCheckout): Promise<void>;
  /**
   * On start: removes every checkout under the folder, and under every project's VM folder (no
   * reviewer survives a restart). One of a run `runExists` says is gone (ADR-0036) is deleted with
   * the file system only, no git command.
   */
  cleanupOrphans(runExists?: (runId: string) => boolean): Promise<number>;
  /** The folder all checkouts live in (managed paths are never offered as new projects). */
  readonly dir: string;
}

export interface ReviewCheckoutsDeps {
  dataDir: string;
  git?: GitRunner;
  logger?: Logger;
  /** ADR-0043: the VM workspace recorded for a project, or undefined when it has no VM. */
  projectRootOf?: (projectId: string) => string | undefined;
  /** ADR-0043: the project's registered folder; cleanup of a VM folder asks only its repository. */
  ownerRootOf?: (projectId: string) => string | undefined;
  /** ADR-0043: which project folders the start-up cleanup may enter (its VM was stopped). */
  sweepable?: (projectId: string) => boolean;
  /** ADR-0043 §6: how a VM folder is reached; without it a VM project's checkout is refused. */
  vmReach?: VmFolderReach | undefined;
}

const DIR_NAME = 'review-checkouts';
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export function createReviewCheckouts(deps: ReviewCheckoutsDeps): ReviewCheckouts {
  if (!isAbsolute(deps.dataDir)) {
    throw new WorkspaceError('invalid-workspace', 'dataDir must be an absolute path');
  }
  const confined = vmConfinedRoots(deps.dataDir);
  const git = deps.git ?? createGitRunner({ confinedRoots: confined });
  const logger = deps.logger ?? silentLogger;
  const dir = join(deps.dataDir, DIR_NAME);
  const vm = createVmLayout({
    dataDir: deps.dataDir,
    projectRootOf: deps.projectRootOf,
    sweepable: deps.sweepable,
    exec: deps.vmReach?.exec,
    argv: deps.vmReach?.argv,
  });

  const run = (args: readonly string[], cwd: string) => git([...SAFE_GIT_CONFIG, ...args], { cwd });
  async function probe(args: readonly string[], cwd: string): Promise<string | null> {
    try {
      return (await run(args, cwd)).stdout.trim();
    } catch (error) {
      if (error instanceof GitCommandError) return null;
      throw error;
    }
  }

  async function root(): Promise<string> {
    await mkdir(dir, { recursive: true });
    return realpath(dir);
  }

  /**
   * Only ever a path two levels under `<dataDir>/review-checkouts`, or under a project's
   * `review-checkouts` folder (built or enumerated here).
   */
  async function removePath(repoRoot: string | null, path: string): Promise<void> {
    if (confined.some((r) => isInsideRoot(path, r))) {
      // ADR-0043 §6: a VM folder's checkout is removed in the VM while it runs, or through the
      // host trash while it is held stopped; then its registration is pruned.
      if ((await vm.remove(path)) === 'left') {
        logger.log('warn', 'review checkout left unremoved', {});
      }
      if (repoRoot !== null) await probe(['worktree', 'prune'], repoRoot);
      return;
    }
    if (repoRoot !== null) {
      try {
        await run(['worktree', 'remove', '--force', '--force', path], repoRoot);
      } catch (error) {
        logger.log('warn', 'review checkout remove failed', errorFields(error));
      }
    }
    await rm(path, { recursive: true, force: true });
    if (repoRoot !== null) await probe(['worktree', 'prune'], repoRoot);
  }

  async function removeRunDirIfEmpty(runDir: string): Promise<void> {
    // ADR-0043 §6: nothing in a VM folder is removed from the host (an empty folder stays).
    if (confined.some((r) => isInsideRoot(runDir, r))) return;
    try {
      await rmdir(runDir);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
    }
  }

  return {
    dir,

    async create(projectRoot, runId, agentRunId, wanted, projectId) {
      if (wanted !== undefined && !COMMIT.test(wanted)) {
        throw new WorkspaceError('invalid-workspace', 'Not a full commit id for a review checkout');
      }
      if (!isSafeId(runId) || !isSafeId(agentRunId)) {
        throw new WorkspaceError('invalid-id', 'Unsafe run or agent id for a review checkout');
      }
      let project: string;
      try {
        project = await realpath(projectRoot);
      } catch {
        throw new WorkspaceError('not-a-git-repo', 'The project folder does not exist');
      }
      const top = await probe(['rev-parse', '--show-toplevel'], project);
      if (top === null || top === '') {
        throw new WorkspaceError('not-a-git-repo', 'The project is not inside a git repository');
      }
      const repoRoot = await realpath(top);
      const commit = await probe(
        ['rev-parse', '--verify', '--quiet', `${wanted ?? 'HEAD'}^{commit}`],
        repoRoot,
      );
      if (commit === null || !COMMIT.test(commit) || (wanted !== undefined && commit !== wanted)) {
        throw new WorkspaceError(
          'no-commits',
          wanted === undefined ? 'The project has no commits yet' : 'The commit to review is gone',
        );
      }
      // ADR-0043: a project with a VM keeps it in its VM folder, made with `lstat` checks because
      // the project's agents can write there.
      const vmRoot = projectId === undefined ? undefined : await vm.rootOf(projectId);
      let runDir: string;
      if (vmRoot === undefined) {
        runDir = join(await root(), runId);
        await mkdir(runDir, { recursive: true });
      } else {
        runDir = await vm.childDir(await vm.kindDir(vmRoot, DIR_NAME), runId);
      }
      const path = join(runDir, agentRunId);
      try {
        if (vmRoot === undefined) {
          await run(['worktree', 'add', '--quiet', '--detach', path, commit], repoRoot);
        } else {
          // ADR-0043: git writes only in a host-only stage folder; the result is moved and checked.
          await addVmWorktree({
            vm,
            git: run,
            repoRoot,
            parent: runDir,
            name: agentRunId,
            add: (staged) => ['--quiet', '--detach', staged, commit],
          });
        }
      } catch (error) {
        if (vmRoot !== undefined) {
          // A failed placement may have left part of it in the VM: removed on a best effort.
          await removePath(repoRoot, path).catch(() => undefined);
          if (error instanceof WorkspaceError) throw error;
        } else {
          await removePath(repoRoot, path);
        }
        throw new WorkspaceError(
          'git-failed',
          `Could not prepare the reviewer's checkout (${errorFields(error).errorName})`,
        );
      }
      const subdir = relative(repoRoot, project);
      return {
        runId,
        agentRunId,
        repoRoot,
        path,
        cwd: subdir === '' ? path : join(path, subdir),
        commit,
      };
    },

    async remove(checkout) {
      await removePath(checkout.repoRoot, checkout.path);
      // `<review-checkouts folder>/<run>/<agent>`, in either layout.
      const runDir = dirname(checkout.path);
      if (basename(runDir) === checkout.runId) await removeRunDirIfEmpty(runDir);
    },

    async cleanupOrphans(runExists) {
      let removed = await sweep(await root(), runExists);
      // ADR-0043: every project's VM folder that has review checkouts. Never made, never followed.
      let folders: string[] = [];
      try {
        folders = await vm.projectFolders();
      } catch (error) {
        logger.log('warn', 'review checkout cleanup failed', errorFields(error));
      }
      for (const folder of folders) {
        try {
          const base = await vm.existingKindDir(folder, DIR_NAME);
          if (base !== null) {
            removed += await sweep(base, runExists, await ownerRepo(basename(folder)));
          }
        } catch (error) {
          logger.log('warn', 'review checkout cleanup failed', errorFields(error));
        }
      }
      return removed;
    },
  };

  /** ADR-0043: the top of the owner's repository for a VM project folder, or null. */
  async function ownerRepo(projectId: string): Promise<string | null> {
    const owner = deps.ownerRootOf?.(projectId);
    if (owner === undefined || !isAbsolute(owner)) return null;
    const top = await probe(['rev-parse', '--show-toplevel'], owner);
    return top === null || top === '' ? null : await realpath(top).catch(() => null);
  }

  /** Removes every `<base>/<run>/<agent>` checkout (links are never entered). */
  async function sweep(
    base: string,
    runExists?: (runId: string) => boolean,
    /**
     * ADR-0043, for a VM folder: its agents can forge a checkout's `.git`, so git is never asked
     * there. The owner's repository (or, when unknown, null: the file system only) removes it.
     */
    vmRepo?: string | null,
  ): Promise<number> {
    let removed = 0;
    for (const runEntry of await readdir(base, { withFileTypes: true })) {
      if (!runEntry.isDirectory() || !isSafeId(runEntry.name)) continue;
      const runDir = join(base, runEntry.name);
      for (const entry of await readdir(runDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isSafeId(entry.name)) continue;
        const path = join(runDir, entry.name);
        if (vmRepo !== undefined || (runExists !== undefined && !runExists(runEntry.name))) {
          const gone = runExists !== undefined && !runExists(runEntry.name);
          try {
            await removePath(gone ? null : (vmRepo ?? null), path);
            removed++;
          } catch (error) {
            logger.log('warn', 'review checkout cleanup failed', errorFields(error));
          }
          continue;
        }
        // Ask git only when the folder is the top of a worktree; otherwise git would search
        // parent folders and could answer for an unrelated repository.
        const top = await probe(['rev-parse', '--show-toplevel'], path);
        const isCheckout =
          top !== null && top !== '' && (await realpath(top).catch(() => null)) === path;
        // Git commands run in the repository's own git folder, which the checkout names.
        const common = isCheckout
          ? await probe(['rev-parse', '--path-format=absolute', '--git-common-dir'], path)
          : null;
        const repoRoot =
          common !== null && common !== '' ? await realpath(common).catch(() => null) : null;
        try {
          await removePath(repoRoot, path);
          removed++;
        } catch (error) {
          logger.log('warn', 'review checkout cleanup failed', errorFields(error));
        }
      }
      await removeRunDirIfEmpty(runDir);
    }
    return removed;
  }
}
