// ADR-0043 §6: while a project's VM may run, the host never follows a path into its folder: no
// write, rename, removal or file read there. Every call of the `node:fs/promises` module the app's
// code uses is recorded (the emulated VM's own work, done with `node:fs`, is told apart), and a
// whole life cycle of an agent's folders runs with the VM running. Temp folders only.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const recorded = vi.hoisted(() => ({
  calls: [] as { fn: string; paths: string[] }[],
  emulating: (): boolean => false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const wrapped: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    if (typeof value !== 'function' || name === 'constants') {
      wrapped[name] = value;
      continue;
    }
    wrapped[name] = (...args: unknown[]) => {
      if (!recorded.emulating()) {
        // The path arguments only (a file's content may name a path, e.g. a `gitdir` file).
        const two = ['rename', 'copyFile', 'cp', 'link', 'symlink'].includes(name);
        const paths = (two ? args.slice(0, 2) : args.slice(0, 1)).filter(
          (a): a is string => typeof a === 'string',
        );
        recorded.calls.push({ fn: name, paths });
      }
      return (value as (...a: unknown[]) => unknown)(...args);
    };
  }
  return { ...wrapped, default: wrapped };
});

const { createReviewCheckouts } = await import('../../src/control/review-checkouts.js');
const { createWorkspaceManager } = await import('../../src/workspace/index.js');
const { git, head, makeRepo, spyingGit, tempDir, write } = await import('./helpers.js');
const { emulatedVm, vmIsEmulating } = await import('./vm-reach.js');

const RUN = '3f1c2a9e-0b4d-4c55-9b0e-5a7d2f1e8c01';
const AGENT = 'b7e4d2a1-6c3f-4e8a-9d10-2f5b7c9e0a12';
const A = 'proj-a';

describe('no host file-system call inside a running VM’s folder (ADR-0043 §6)', () => {
  it('worktree, checkouts, run folder: create, place, seal, changes, integrate, remove', async () => {
    recorded.emulating = vmIsEmulating;
    const dataDir = tempDir('acp-nofs-data-');
    const folder = join(dataDir, 'projects', A);
    mkdirSync(folder, { recursive: true });
    const projectRootOf = (id: string) => (id === A ? folder : undefined);
    const vm = emulatedVm(projectRootOf);
    const spy = spyingGit();
    const manager = createWorkspaceManager({ dataDir, git: spy.git, projectRootOf, vmReach: vm });
    const reviews = createReviewCheckouts({ dataDir, git: spy.git, projectRootOf, vmReach: vm });
    const repo = makeRepo();
    const commit = head(repo);
    recorded.calls.length = 0;

    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    const co = await manager.checkoutCommit(repo, RUN, commit, { projectId: A });
    const read = await manager.readCheckout({
      projectId: A,
      projectRoot: repo,
      runId: RUN,
      commit,
    });
    const review = await reviews.create(repo, RUN, AGENT, commit, A);
    const runFolder = await manager.vmRunFolder(A, RUN, ['attachments', AGENT]);
    const staged = join((await runFolder?.stage()) ?? '', 'copies');
    mkdirSync(staged);
    writeFileSync(join(staged, 'a.txt'), 'a');
    await runFolder?.place(staged, runFolder.path, 'u');
    // The agent works in the VM (the test writes as the agent would).
    write(ws.path, 'work.txt', 'done\n');
    await manager.seal(ws);
    await manager.changes(ws);
    await manager.sealedHead(ws);
    await manager.changeDiff(ws, commit);
    await manager.gitDirs(ws);
    git(repo, 'checkout', '--quiet', '-b', 'ticket');
    write(repo, 'ticket.txt', 't\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 't');
    const tip = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    await manager.integrate(ws, tip);
    await manager.discard(ws);
    await manager.removeCheckout(co);
    await manager.dropReadCheckout({ projectId: A, projectRoot: repo, runId: read.name });
    await reviews.remove(review);
    await manager.removeVmRunFolder(A, RUN);

    // The project folder itself is the VM's mount point (the agent cannot swap it): `rootOf`
    // may look at it. Nothing below it is ever touched by the host.
    const inside = recorded.calls.filter((c) => c.paths.some((p) => p.startsWith(folder + sep)));
    expect(inside).toEqual([]);
    expect(recorded.calls.length).toBeGreaterThan(0);
    expect(vm.commands.length).toBeGreaterThan(0);
  });
});
