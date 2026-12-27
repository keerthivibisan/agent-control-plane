// ADR-0043 §6: a merge into a VM tree's branch is made in a host-only copy, then written into the
// VM. The intent ("the tree's files are at commit X") is on disk, outside the project's folder,
// before HEAD moves, so a crash at any step leaves the tree marked behind and a restart writes the
// merge in first. A resync never takes a file or a path from the agent's tree: a copy that holds
// `dir -> /host/folder` cannot make the host delete or read through it. Throwaway repositories,
// the emulated VM (tests/workspace/vm-reach.ts) and temp folders only.
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  VM_TREE_BEHIND,
  createWorkspaceManager,
  packTree,
  type GitRunner,
} from '../../src/workspace/index.js';
import { git, head, makeRepo, spyingGit, tempDir, write } from './helpers.js';
import { emulatedVm } from './vm-reach.js';

const GIT_TIMEOUT_MS = 30_000;
const RUN = '3f1c2a9e-0b4d-4c55-9b0e-5a7d2f1e8c01';
const AGENT = 'b7e4d2a1-6c3f-4e8a-9d10-2f5b7c9e0a12';
const A = 'proj-a';

/** The out-of-sync marks on disk (none when the folder was never made). */
const marks = (dataDir: string): string[] =>
  existsSync(join(dataDir, 'vm-out-of-sync')) ? readdirSync(join(dataDir, 'vm-out-of-sync')) : [];

/** The `merge` a test injects a crash around: before git runs it, or after it moved HEAD. */
type Crash = 'before-merge' | 'after-merge' | null;

function setup() {
  const dataDir = tempDir('acp-crash-data-');
  const folder = join(dataDir, 'projects', A);
  mkdirSync(folder, { recursive: true });
  const projectRootOf = (id: string) => (id === A ? folder : undefined);
  const vm = emulatedVm(projectRootOf);
  const real = spyingGit().git;
  const markers = () => marks(dataDir).length;
  const state: { crash: Crash; markedAtMerge: number | null } = {
    crash: null,
    markedAtMerge: null,
  };
  const crashing: GitRunner = async (args, options) => {
    if (!args.includes('merge') || args.includes('--abort')) return real(args, options);
    // What is on disk when git is about to move HEAD.
    state.markedAtMerge = markers();
    if (state.crash === 'before-merge') throw new Error('injected crash before the merge');
    const result = await real(args, options);
    if (state.crash === 'after-merge') throw new Error('injected crash after HEAD moved');
    return result;
  };
  const manager = createWorkspaceManager({ dataDir, git: crashing, projectRootOf, vmReach: vm });
  const restart = () =>
    createWorkspaceManager({ dataDir, git: spyingGit().git, projectRootOf, vmReach: vm });
  return { dataDir, folder, manager, restart, vm, state, markers };
}

/** A ticket branch that adds `other.txt` and removes `gone/file.txt`; returns its tip. */
function ticketWork(repo: string): string {
  git(repo, 'checkout', '--quiet', '-b', 'ticket');
  write(repo, 'other.txt', 'other\n');
  git(repo, 'rm', '--quiet', 'gone/file.txt');
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'ticket work');
  const tip = head(repo);
  git(repo, 'checkout', '--quiet', '-');
  return tip;
}

describe(
  'a merge into a VM tree survives a crash at each step (ADR-0043 §6)',
  {
    timeout: GIT_TIMEOUT_MS,
  },
  () => {
    it('the mark is on disk before git moves HEAD', async () => {
      const { manager, state, markers } = setup();
      const repo = makeRepo({ 'README.md': 'hello\n', 'gone/file.txt': 'old\n' });
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      write(ws.path, 'helper.txt', 'helper\n');
      await manager.seal(ws);
      const tip = ticketWork(repo);

      await manager.integrate(ws, tip);

      expect(state.markedAtMerge).toBe(1);
      // Written into the VM: the mark is gone.
      expect(markers()).toBe(0);
      expect(readFileSync(join(ws.path, 'other.txt'), 'utf8')).toBe('other\n');
    });

    it('a crash after HEAD moved: a restart writes the merge in before anything else', async () => {
      const { dataDir, manager, restart, vm, state } = setup();
      const repo = makeRepo({ 'README.md': 'hello\n', 'gone/file.txt': 'old\n' });
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      write(ws.path, 'helper.txt', 'helper\n');
      await manager.seal(ws);
      const tip = ticketWork(repo);
      state.crash = 'after-merge';

      await expect(manager.integrate(ws, tip)).rejects.toThrow();
      const merged = head(repo, `refs/heads/${ws.branch}`);
      expect(merged).not.toBe(head(repo, 'main'));
      // The VM never got the files, and the mark says so.
      expect(existsSync(join(ws.path, 'other.txt'))).toBe(false);
      expect(marks(dataDir)).toHaveLength(1);

      // After a restart, while the VM cannot take the files, the tree is out of sync: no seal.
      const after = restart();
      vm.failWhen = (args) => args.includes('acp-overwrite');
      await expect(after.seal(ws)).rejects.toThrow(VM_TREE_BEHIND);
      expect(head(repo, `refs/heads/${ws.branch}`)).toBe(merged);

      delete vm.failWhen;
      await after.syncVmTree(ws);
      expect(readFileSync(join(ws.path, 'other.txt'), 'utf8')).toBe('other\n');
      expect(existsSync(join(ws.path, 'gone', 'file.txt'))).toBe(false);
      expect(marks(dataDir)).toEqual([]);
      // Nothing reverted: the seal adds no commit on top of the merge.
      expect((await after.seal(ws)).headCommit).toBe(merged);
    });

    it('a crash while the files go into the VM: a restart writes them in again', async () => {
      const { dataDir, manager, restart, vm } = setup();
      const repo = makeRepo({ 'README.md': 'hello\n', 'gone/file.txt': 'old\n' });
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      write(ws.path, 'helper.txt', 'helper\n');
      await manager.seal(ws);
      const tip = ticketWork(repo);
      vm.failWhen = (args) => args.includes('acp-overwrite');

      await expect(manager.integrate(ws, tip)).rejects.toThrow(VM_TREE_BEHIND);
      const merged = head(repo, `refs/heads/${ws.branch}`);
      expect(marks(dataDir)).toHaveLength(1);

      delete vm.failWhen;
      const after = restart();
      expect((await after.seal(ws)).headCommit).toBe(merged);
      expect(readFileSync(join(ws.path, 'other.txt'), 'utf8')).toBe('other\n');
      expect(marks(dataDir)).toEqual([]);
    });

    it('a crash before the merge moved HEAD: no mark is left, the tree is in sync', async () => {
      const { dataDir, manager, restart, state } = setup();
      const repo = makeRepo({ 'README.md': 'hello\n', 'gone/file.txt': 'old\n' });
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      write(ws.path, 'helper.txt', 'helper\n');
      await manager.seal(ws);
      const before = head(repo, `refs/heads/${ws.branch}`);
      const tip = ticketWork(repo);
      state.crash = 'before-merge';

      await expect(manager.integrate(ws, tip)).rejects.toThrow();
      expect(head(repo, `refs/heads/${ws.branch}`)).toBe(before);
      expect(marks(dataDir)).toEqual([]);
      expect((await restart().seal(ws)).headCommit).toBe(before);
    });

    it('a resync never follows a link in the copy of the tree: the host folder it names stays', async () => {
      const { dataDir, manager, vm } = setup();
      const repo = makeRepo({ 'README.md': 'hello\n', 'gone/file.txt': 'old\n' });
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      write(ws.path, 'helper.txt', 'helper\n');
      await manager.seal(ws);
      const tip = ticketWork(repo);
      vm.failWhen = (args) => args.includes('acp-overwrite');
      await expect(manager.integrate(ws, tip)).rejects.toThrow(VM_TREE_BEHIND);
      delete vm.failWhen;

      // The VM's next copy holds `gone -> <a host folder>` (forged by an agent in the VM): the range
      // to write in removes `gone/file.txt` and the merged files are written under it.
      const host = tempDir('acp-crash-host-');
      write(host, 'file.txt', 'host data\n');
      const forged = tempDir('acp-crash-forged-');
      write(forged, 'README.md', 'hello\n');
      symlinkSync(host, join(forged, 'gone'));
      vm.nextSnapshot = () => Readable.from(packTree(forged));

      await manager.syncVmTree(ws);

      expect(readFileSync(join(host, 'file.txt'), 'utf8')).toBe('host data\n');
      expect(readdirSync(host)).toEqual(['file.txt']);
      // The VM did the work in its own tree.
      expect(existsSync(join(ws.path, 'gone', 'file.txt'))).toBe(false);
      expect(readFileSync(join(ws.path, 'other.txt'), 'utf8')).toBe('other\n');
      expect(marks(dataDir)).toEqual([]);
    });
  },
);
