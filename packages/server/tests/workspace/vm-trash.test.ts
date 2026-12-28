// ADR-0043 (proposed): a folder in a project's VM folder is never removed in place, where an agent
// (root in the VM) could swap a folder of it for a link mid-removal. It is moved, in one checked
// rename, into the host-only `<dataDir>/vm-trash/`, and removed only there. The races are
// simulated: an injected `rename` swaps folders for links to a host temp folder, as an agent
// could. Temp folders and throwaway repositories only.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createReviewCheckouts } from '../../src/control/review-checkouts.js';
import { removeInsideDataDir } from '../../src/projects/safe-remove.js';
import { createVmLayout, createWorkspaceManager } from '../../src/workspace/index.js';
import { emulatedVm } from './vm-reach.js';
import { git, head, makeRepo, spyingGit, tempDir } from './helpers.js';

const GIT_TIMEOUT_MS = 30_000;
const RUN = '3f1c2a9e-0b4d-4c55-9b0e-5a7d2f1e8c01';
const AGENT = 'b7e4d2a1-6c3f-4e8a-9d10-2f5b7c9e0a12';
const A = 'proj-a';

/** A host folder an agent would like removed: its files must survive every test. */
function hostFolder(): string {
  const host = tempDir('acp-trash-host-');
  mkdirSync(join(host, 'sub'), { recursive: true });
  writeFileSync(join(host, 'keep.txt'), 'keep\n');
  writeFileSync(join(host, 'sub', 'keep.txt'), 'keep\n');
  return host;
}

function survived(host: string): boolean {
  return (
    readFileSync(join(host, 'keep.txt'), 'utf8') === 'keep\n' &&
    readFileSync(join(host, 'sub', 'keep.txt'), 'utf8') === 'keep\n'
  );
}

function vmData() {
  const dataDir = tempDir('acp-trash-data-');
  const folder = join(dataDir, 'projects', A);
  const tree = join(folder, 'runs', RUN, 'tree');
  mkdirSync(join(tree, 'sub', 'deeper'), { recursive: true });
  writeFileSync(join(tree, 'sub', 'deeper', 'f.txt'), 'x\n');
  return { dataDir, folder, tree };
}

const trashOf = (dataDir: string) => {
  const bin = join(dataDir, 'vm-trash');
  return existsSync(bin) ? readdirSync(bin) : [];
};

describe('VmLayout.trash (ADR-0043)', () => {
  it('moves the folder into the trash and removes it there', async () => {
    const { dataDir, tree } = vmData();
    const layout = createVmLayout({ dataDir });
    expect(await layout.trash(tree)).toBe('removed');
    expect(existsSync(tree)).toBe(false);
    expect(trashOf(dataDir)).toEqual([]);
    expect(await layout.trash(tree)).toBe('missing');
  });

  it('a subfolder swapped for a link mid-removal: the link goes, the host folder stays', async () => {
    const { dataDir, tree } = vmData();
    const host = hostFolder();
    const layout = createVmLayout({
      dataDir,
      rename: async (from, to) => {
        renameSync(join(tree, 'sub'), join(tree, 'sub-old'));
        symlinkSync(host, join(tree, 'sub'));
        await rename(from, to);
      },
    });
    expect(await layout.trash(tree)).toBe('removed');
    expect(survived(host)).toBe(true);
  });

  it('a parent swapped for a link to a host folder: nothing is removed', async () => {
    const { dataDir, tree } = vmData();
    const host = hostFolder();
    mkdirSync(join(host, 'tree'));
    writeFileSync(join(host, 'tree', 'keep.txt'), 'keep\n');
    const runDir = join(tree, '..');
    const layout = createVmLayout({
      dataDir,
      rename: async (from, to) => {
        renameSync(runDir, `${runDir}-old`);
        symlinkSync(host, runDir);
        await rename(from, to);
      },
    });
    expect(await layout.trash(tree)).toBe('left');
    expect(survived(host)).toBe(true);
    // What the rename moved (the host's `tree`) is kept in the trash, never removed.
    const [kept] = trashOf(dataDir);
    expect(readFileSync(join(dataDir, 'vm-trash', kept ?? '', 'keep.txt'), 'utf8')).toBe('keep\n');
  });

  it('a level above swapped for another real folder (dev:ino) is not removed either', async () => {
    const { dataDir, folder, tree } = vmData();
    const runs = join(folder, 'runs');
    const layout = createVmLayout({
      dataDir,
      rename: async (from, to) => {
        renameSync(runs, `${runs}-old`);
        mkdirSync(join(runs, RUN, 'tree'), { recursive: true });
        await rename(from, to);
      },
    });
    expect(await layout.trash(tree)).toBe('left');
    expect(trashOf(dataDir)).toHaveLength(1);
  });

  it('a level above that already is a link: left in place, not moved', async () => {
    const { dataDir, folder, tree } = vmData();
    const host = hostFolder();
    mkdirSync(join(host, RUN, 'tree'), { recursive: true });
    renameSync(join(folder, 'runs'), join(folder, 'runs-old'));
    symlinkSync(host, join(folder, 'runs'));
    expect(await createVmLayout({ dataDir }).trash(tree)).toBe('left');
    expect(existsSync(join(host, RUN, 'tree'))).toBe(true);
    expect(survived(host)).toBe(true);
  });

  it('a link planted at the path is removed itself, its target stays', async () => {
    const { dataDir, folder } = vmData();
    const host = hostFolder();
    const link = join(folder, 'runs', 'planted');
    symlinkSync(host, link);
    expect(await createVmLayout({ dataDir }).trash(link)).toBe('removed');
    expect(survived(host)).toBe(true);
  });

  it('refuses a path outside the projects folder', async () => {
    const { dataDir } = vmData();
    await expect(createVmLayout({ dataDir }).trash(tempDir())).rejects.toThrow();
    await expect(createVmLayout({ dataDir }).trash(join(dataDir, 'projects'))).rejects.toThrow();
  });
});

describe(
  'removals of VM trees go through the trash (ADR-0043)',
  { timeout: GIT_TIMEOUT_MS },
  () => {
    function setup(vmRename?: (from: string, to: string) => Promise<void>) {
      const dataDir = tempDir('acp-trash-data-');
      const folder = join(dataDir, 'projects', A);
      mkdirSync(folder, { recursive: true });
      const spy = spyingGit();
      const projectRootOf = (id: string) => (id === A ? folder : undefined);
      const vm = emulatedVm(projectRootOf);
      const manager = createWorkspaceManager({
        dataDir,
        git: spy.git,
        projectRootOf,
        vmReach: vm,
        ...(vmRename !== undefined && { vmRename }),
      });
      const reviews = createReviewCheckouts({ dataDir, git: spy.git, projectRootOf, vmReach: vm });
      return { dataDir, folder, manager, reviews, calls: spy.calls, vm };
    }

    const noRemoveInPlace = (calls: { args: unknown }[], folder: string) =>
      calls.every((c) => {
        const args = c.args as string[];
        return !(args.includes('remove') && args.some((a) => a.startsWith(folder)));
      });

    // ADR-0043 §6: in the VM while it runs (`rm -rf` there), through the host trash only while
    // it is held stopped.
    it.each([
      ['running', true],
      ['stopped', false],
    ] as const)(
      'discard, read checkouts, ticket and review checkouts and run folders (VM %s)',
      async (_, running) => {
        const { dataDir, folder, manager, reviews, calls, vm } = setup();
        const repo = makeRepo();
        const commit = head(repo);
        const host = hostFolder();
        const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
        const co = await manager.checkoutCommit(repo, RUN, commit, { projectId: A });
        const read = await manager.readCheckout({
          projectId: A,
          projectRoot: repo,
          runId: RUN,
          commit,
        });
        const review = await reviews.create(repo, RUN, AGENT, commit, A);
        mkdirSync(join(folder, 'runs', RUN, 'attachments'), { recursive: true });
        // Links an agent planted in every tree: none is followed.
        for (const path of [ws.path, co.path, read.path, review.path, join(folder, 'runs', RUN)]) {
          symlinkSync(host, join(path, 'planted'));
        }
        vm.state.running = running;
        const before = vm.commands.length;

        await manager.discard(ws);
        await manager.removeCheckout(co);
        await manager.dropReadCheckout({ projectId: A, projectRoot: repo, runId: RUN });
        await reviews.remove(review);
        await manager.removeVmRunFolder(A, RUN);

        for (const path of [ws.path, co.path, read.path, review.path, join(folder, 'runs', RUN)]) {
          expect(existsSync(path)).toBe(false);
        }
        expect(survived(host)).toBe(true);
        expect(trashOf(dataDir)).toEqual([]);
        expect(noRemoveInPlace(calls, folder)).toBe(true);
        const removedInVm = vm.commands
          .slice(before)
          .filter((c) => c.includes('acp-remove'))
          .map((c) => c.at(-1));
        expect(removedInVm).toEqual(
          running ? [ws.path, co.path, read.path, review.path, join(folder, 'runs', RUN)] : [],
        );
        // Registrations were pruned through the owner's repository; the helper's branch went.
        expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
        expect(git(repo, 'branch', '--list', 'acp/*').trim()).toBe('');
      },
    );

    it('a discard whose move did not check out leaves everything and removes nothing', async () => {
      const host = hostFolder();
      let runDir = '';
      const { dataDir, manager, folder, vm } = setup(async (from, to) => {
        // Only the trash move races here (worktree placement uses the same seam).
        if (to.includes('vm-trash')) {
          renameSync(runDir, `${runDir}-old`);
          symlinkSync(host, runDir);
        }
        await rename(from, to);
      });
      const repo = makeRepo();
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      runDir = join(folder, 'worktrees', RUN);
      mkdirSync(join(host, AGENT));
      writeFileSync(join(host, AGENT, 'keep.txt'), 'keep\n');
      vm.state.running = false;

      await manager.discard(ws);

      expect(survived(host)).toBe(true);
      expect(trashOf(dataDir)).toHaveLength(1);
    });

    it('start-up sweeps of VM folders use the trash too (the VMs are stopped first)', async () => {
      const { dataDir, folder, manager, reviews, vm } = setup();
      const repo = makeRepo();
      const host = hostFolder();
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      await reviews.create(repo, RUN, AGENT, head(repo), A);
      symlinkSync(host, join(ws.path, 'planted'));
      vm.state.running = false;

      await manager.cleanupOrphans([]);
      await reviews.cleanupOrphans();
      await manager.cleanupVmRunFolders();

      expect(existsSync(ws.path)).toBe(false);
      expect(existsSync(join(folder, 'review-checkouts', RUN, AGENT))).toBe(false);
      expect(survived(host)).toBe(true);
      expect(trashOf(dataDir)).toEqual([]);
    });

    it('project removal: a VM-folder path goes through the trash', async () => {
      const { dataDir, folder } = setup();
      const host = hostFolder();
      const tree = join(folder, 'worktrees', RUN);
      mkdirSync(tree, { recursive: true });
      symlinkSync(host, join(tree, 'planted'));
      expect(await removeInsideDataDir(dataDir, tree)).toBe('removed');
      expect(existsSync(tree)).toBe(false);
      expect(survived(host)).toBe(true);
      expect(trashOf(dataDir)).toEqual([]);
    });
  },
);
