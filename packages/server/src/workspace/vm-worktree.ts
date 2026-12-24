import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { WorkspaceError } from './errors.js';
import type { VmLayout } from './vm-layout.js';

/**
 * ADR-0043: git worktrees inside a project's VM folder. Agents in the VM are root and can swap
 * any folder there for a link at any moment, and git writes a checkout file by file. So git never
 * writes into the VM folder: the worktree is added in a host-only stage folder, copied into place
 * from inside the VM (`VmLayout.place`, ADR-0043 §6), and only then is the owner's registration
 * pointed at it. The git folder of such a worktree is found from the owner's repository, never from the
 * tree's own `.git` (which an agent can rewrite).
 */

/** Runs git with `cwd` (the owner's repository); rejects on failure. */
export type TrustedGit = (args: readonly string[], cwd: string) => Promise<{ stdout: string }>;

/**
 * `<commonDir>/worktrees/<name>` whose `gitdir` file names exactly `<path>/.git`, or null. Only
 * the owner's repository is read. Git names the folder after the tree's last segment, with a
 * number added on a clash, so that name is tried first.
 */
export async function registeredAdminDir(commonDir: string, path: string): Promise<string | null> {
  const want = join(path, '.git');
  const worktrees = join(commonDir, 'worktrees');
  const names = await readdir(worktrees).catch(() => [] as string[]);
  const own = basename(path);
  for (const name of [own, ...names.filter((n) => n !== own)]) {
    const dir = join(worktrees, name);
    const recorded = await readFile(join(dir, 'gitdir'), 'utf8').catch(() => null);
    if (recorded?.trim() === want) return dir;
  }
  return null;
}

/** The absolute common git folder of the owner's repository at `repoRoot`. */
export async function commonDirOf(git: TrustedGit, repoRoot: string): Promise<string> {
  const common = (
    await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], repoRoot)
  ).stdout.trim();
  if (!isAbsolute(common)) {
    throw new WorkspaceError('git-failed', 'Git did not say where its folder is');
  }
  return common;
}

/**
 * Adds a worktree with `git worktree add <add(path)…>` (run in `repoRoot`) and places it at
 * `<parent>/<name>` inside a VM folder. On a refusal the worktree's registration is removed (a
 * branch `add` made is the caller's to delete). Returns the placed path.
 */
export async function addVmWorktree(input: {
  vm: VmLayout;
  git: TrustedGit;
  repoRoot: string;
  parent: string;
  name: string;
  add: (path: string) => string[];
  /** Runs in the staged worktree (host-only) before it is placed, e.g. a resolver's merge. */
  prepare?: (staged: string) => Promise<void>;
}): Promise<string> {
  const { vm, git, repoRoot } = input;
  const stageDir = await vm.stage();
  const staged = join(stageDir, input.name);
  const drop = async () => {
    await git(['worktree', 'remove', '--force', '--force', staged], repoRoot).catch(
      () => undefined,
    );
    await rm(stageDir, { recursive: true, force: true });
    await git(['worktree', 'prune'], repoRoot).catch(() => undefined);
  };
  try {
    // An absolute `gitdir` in the tree's `.git`: it stays right after the move.
    await git(
      ['-c', 'worktree.useRelativePaths=false', 'worktree', 'add', ...input.add(staged)],
      repoRoot,
    );
  } catch (error) {
    await drop();
    throw error;
  }
  const admin = await registeredAdminDir(await commonDirOf(git, repoRoot), staged);
  if (admin === null) {
    await drop();
    throw new WorkspaceError('git-failed', 'Git did not register the new worktree');
  }
  if (input.prepare !== undefined) {
    try {
      await input.prepare(staged);
    } catch (error) {
      await drop();
      throw error;
    }
  }
  let placed: string;
  try {
    placed = await vm.place(staged, input.parent, input.name);
  } catch (error) {
    // Still staged: removed. Moved but refused: its registration names the stage folder, which
    // is gone, so `prune` removes it.
    await drop();
    throw error;
  }
  // The owner's repository, outside the VM folder: the registration now names the placed tree.
  await writeFile(join(admin, 'gitdir'), `${join(placed, '.git')}\n`);
  return placed;
}
