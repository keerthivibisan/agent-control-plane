// ADR-0043 §6: host git reads an agent's VM tree only as a host-only copy the VM sends (a tar), and
// a merge made in that copy goes back into the tree through the VM. Throwaway repositories, the
// emulated VM (tests/workspace/vm-reach.ts) and temp folders only.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  VM_TREE_BEHIND,
  WorkspaceError,
  createWorkspaceManager,
  type WorkspaceErrorCode,
} from '../../src/workspace/index.js';
import { git, head, makeRepo, spyingGit, tempDir, write } from './helpers.js';
import { emulatedVm } from './vm-reach.js';

const GIT_TIMEOUT_MS = 30_000;
const RUN = '3f1c2a9e-0b4d-4c55-9b0e-5a7d2f1e8c01';
const AGENT = 'b7e4d2a1-6c3f-4e8a-9d10-2f5b7c9e0a12';
const A = 'proj-a';

function setup() {
  const dataDir = tempDir('acp-snap-data-');
  const folder = join(dataDir, 'projects', A);
  mkdirSync(folder, { recursive: true });
  const spy = spyingGit();
  const projectRootOf = (id: string) => (id === A ? folder : undefined);
  const vm = emulatedVm(projectRootOf);
  const manager = createWorkspaceManager({ dataDir, git: spy.git, projectRootOf, vmReach: vm });
  return { dataDir, folder, manager, vm, calls: spy.calls };
}

async function codeOf(promise: Promise<unknown>): Promise<WorkspaceErrorCode> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WorkspaceError) return error.code;
    throw error;
  }
  throw new Error('expected a WorkspaceError');
}

const treeOf = (repo: string, commit: string) =>
  git(repo, 'ls-tree', '-r', '--name-only', commit).trim().split('\n').sort();

describe('VM trees through host-only snapshots (ADR-0043 §6)', { timeout: GIT_TIMEOUT_MS }, () => {
  it('the seal of a snapshot is exactly the agent’s tree; the snapshot folder goes', async () => {
    const { dataDir, manager, vm } = setup();
    const repo = makeRepo();
    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    write(ws.path, 'src/new.ts', 'export const x = 1;\n');
    write(ws.path, 'README.md', 'changed\n');
    symlinkSync('src/new.ts', join(ws.path, 'alias.ts'));
    // Left out: an untracked heavy folder, nested `.git`s, the attachment copies.
    write(ws.path, 'node_modules/dep/index.js', 'x\n');
    write(ws.path, 'vendor/.git/HEAD', 'forged\n');
    write(ws.path, '.acp-attachments/u/a.txt', 'copy\n');

    const sealed = await manager.seal(ws);

    const files = treeOf(repo, sealed.headCommit);
    expect(files).toEqual(['README.md', 'alias.ts', 'src/new.ts'].sort());
    expect(git(repo, 'show', `${sealed.headCommit}:README.md`)).toBe('changed\n');
    expect(git(repo, 'cat-file', '-p', `${sealed.headCommit}:alias.ts`)).toBe('src/new.ts');
    const snapshot = vm.commands.find((c) => c.includes('tar') && c.includes('-c'));
    expect(snapshot).toContain('--exclude=node_modules');
    expect(snapshot).toContain('--exclude=.git');
    expect(snapshot).toContain('--exclude=.acp-attachments');
    expect(snapshot?.slice(-3)).toEqual(['-C', ws.path, '.']);
    expect(readdirSync(join(dataDir, 'vm-snapshots'))).toEqual([]);
    // Nothing pending afterwards: the next snapshot sees the same tree.
    expect(await manager.sealedHead(ws)).toBe(sealed.headCommit);
  });

  it('keeps a heavy folder the tree’s HEAD tracks, so a seal never deletes tracked files', async () => {
    const { manager, vm } = setup();
    const repo = makeRepo();
    write(repo, 'node_modules/kept/index.js', 'tracked\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'vendor');
    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    write(ws.path, 'x.txt', 'x\n');

    const sealed = await manager.seal(ws);

    expect(treeOf(repo, sealed.headCommit)).toContain('node_modules/kept/index.js');
    const snapshot = vm.commands.findLast((c) => c.includes('tar') && c.includes('-c'));
    expect(snapshot).not.toContain('--exclude=node_modules');
  });

  it('a hostile snapshot refuses the seal; the branch does not move and nothing is left', async () => {
    const { dataDir, manager, vm } = setup();
    const repo = makeRepo();
    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    const before = head(repo, `refs/heads/${ws.branch}`);
    const block = Buffer.alloc(512, 0);
    block.write('/etc/pwned', 0);
    vm.nextSnapshot = () => Readable.from([block, Buffer.alloc(1024)]);

    expect(await codeOf(manager.seal(ws))).toBe('invalid-workspace');
    expect(head(repo, `refs/heads/${ws.branch}`)).toBe(before);
    expect(readdirSync(join(dataDir, 'vm-snapshots'))).toEqual([]);
  });

  it('integrate merges in the snapshot and writes the merged files back through the VM', async () => {
    const { manager, vm } = setup();
    const repo = makeRepo();
    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    write(ws.path, 'helper.txt', 'helper\n');
    await manager.seal(ws);
    // The ticket branch moved on meanwhile (another helper's change on the base).
    git(repo, 'checkout', '--quiet', '-b', 'ticket');
    write(repo, 'other.txt', 'other\n');
    git(repo, 'rm', '--quiet', 'README.md');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'ticket work');
    const ticketTip = head(repo);
    git(repo, 'checkout', '--quiet', '-');

    const result = await manager.integrate(ws, ticketTip);

    expect(result.outcome).toBe('integrated');
    // The agent's tree has the merge result, written by the VM.
    expect(readFileSync(join(ws.path, 'other.txt'), 'utf8')).toBe('other\n');
    expect(existsSync(join(ws.path, 'README.md'))).toBe(false);
    expect(readFileSync(join(ws.path, 'helper.txt'), 'utf8')).toBe('helper\n');
    const overwrite = vm.commands.filter((c) => c.includes('acp-overwrite'));
    expect(overwrite.length).toBeGreaterThan(0);
    expect(overwrite.flat()).toContain('README.md');
    // And a later seal sees nothing pending.
    expect(await manager.sealedHead(ws)).toBe(result.commit);
  });

  it('a resolver’s merge is made in the stage, before the VM places the tree', async () => {
    const { manager, calls, folder } = setup();
    const repo = makeRepo();
    const base = head(repo);
    git(repo, 'checkout', '--quiet', '-b', 'target');
    write(repo, 'README.md', 'target\n');
    git(repo, 'commit', '--quiet', '-am', 'target');
    const target = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    write(repo, 'README.md', 'mine\n');
    git(repo, 'commit', '--quiet', '-am', 'mine');

    const ws = await manager.create(repo, RUN, AGENT, {
      projectId: A,
      mergeTarget: { commit: target },
    });

    expect(base).not.toBe(target);
    // The conflict stays for the resolver, in its tree in the VM folder.
    expect(readFileSync(join(ws.path, 'README.md'), 'utf8')).toContain('<<<<<<<');
    const merges = calls.filter((c) => (c.args as string[]).includes('merge'));
    expect(merges.length).toBeGreaterThan(0);
    for (const call of merges) expect(String(call.options.cwd).startsWith(folder)).toBe(false);
    // Resolved in the VM, then sealed: the merge commit concludes it.
    writeFileSync(join(ws.path, 'README.md'), 'resolved\n');
    const sealed = await manager.seal(ws);
    expect(
      git(repo, 'rev-list', '--parents', '-n', '1', sealed.headCommit).split(' '),
    ).toHaveLength(3);
  });

  it('with the VM stopped, the host copies the tree itself, never through a link', async () => {
    const { manager, vm } = setup();
    const repo = makeRepo();
    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    const outside = tempDir('acp-snap-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'host\n');
    symlinkSync(outside, join(ws.path, 'peek'));
    vm.state.running = false;
    const before = vm.commands.length;

    const sealed = await manager.seal(ws);

    // No VM command, and the link is sealed as a link: the host file is never read.
    expect(vm.commands.length).toBe(before);
    expect(git(repo, 'cat-file', '-p', `${sealed.headCommit}:peek`)).toBe(outside);
    expect(treeOf(repo, sealed.headCommit)).not.toContain('peek/secret.txt');
  });

  it('a failed write-back marks the tree behind: no seal until it is written again, across a restart', async () => {
    const { dataDir, folder, manager, vm } = setup();
    const repo = makeRepo();
    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    write(ws.path, 'helper.txt', 'helper\n');
    await manager.seal(ws);
    git(repo, 'checkout', '--quiet', '-b', 'ticket');
    write(repo, 'other.txt', 'other\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'ticket work');
    const ticketTip = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    // The VM refuses every write-back for now.
    vm.failWhen = (args) => args.includes('acp-overwrite');

    await expect(manager.integrate(ws, ticketTip)).rejects.toThrow(VM_TREE_BEHIND);
    const merged = head(repo, `refs/heads/${ws.branch}`);
    expect(existsSync(join(ws.path, 'other.txt'))).toBe(false);
    expect(readdirSync(join(dataDir, 'vm-out-of-sync'))).toHaveLength(1);

    // A seal now would record the merge's files as removed: it is refused, and the branch stays.
    await expect(manager.seal(ws)).rejects.toThrow(VM_TREE_BEHIND);
    await expect(manager.sealedHead(ws)).rejects.toThrow(VM_TREE_BEHIND);
    await expect(manager.syncVmTree(ws)).rejects.toThrow(VM_TREE_BEHIND);
    expect(head(repo, `refs/heads/${ws.branch}`)).toBe(merged);

    // A restart (a new manager) still knows: the mark is on disk, outside the VM folder.
    const projectRootOf = (id: string) => (id === A ? folder : undefined);
    const restarted = createWorkspaceManager({
      dataDir,
      git: spyingGit().git,
      projectRootOf,
      vmReach: vm,
    });
    await expect(restarted.seal(ws)).rejects.toThrow(VM_TREE_BEHIND);

    // The VM takes writes again: the next use writes the merge in first, then goes on.
    delete vm.failWhen;
    await restarted.syncVmTree(ws);
    expect(readFileSync(join(ws.path, 'other.txt'), 'utf8')).toBe('other\n');
    expect(readdirSync(join(dataDir, 'vm-out-of-sync'))).toEqual([]);
    const sealed = await restarted.seal(ws);
    // Nothing reverted: the seal adds no commit on top of the merge.
    expect(sealed.headCommit).toBe(merged);
    expect(await restarted.sealedHead(ws)).toBe(merged);
  });

  it('a seal on a behind tree writes the merge in first; a discard clears the mark', async () => {
    const { dataDir, manager, vm } = setup();
    const repo = makeRepo();
    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    write(ws.path, 'helper.txt', 'helper\n');
    await manager.seal(ws);
    git(repo, 'checkout', '--quiet', '-b', 'ticket');
    git(repo, 'rm', '--quiet', 'README.md');
    git(repo, 'commit', '--quiet', '-m', 'drop readme');
    const ticketTip = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    vm.failNext = false;
    vm.failWhen = (args) => args.includes('acp-overwrite');
    await expect(manager.integrate(ws, ticketTip)).rejects.toThrow(VM_TREE_BEHIND);
    delete vm.failWhen;
    const merged = head(repo, `refs/heads/${ws.branch}`);
    const sealed = await manager.seal(ws);
    expect(sealed.headCommit).toBe(merged);
    expect(existsSync(join(ws.path, 'README.md'))).toBe(false);

    vm.failWhen = (args) => args.includes('acp-overwrite');
    write(ws.path, 'more.txt', 'more\n');
    await manager.seal(ws);
    git(repo, 'checkout', '--quiet', 'ticket');
    write(repo, 'late.txt', 'late\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'late');
    const later = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    await expect(manager.integrate(ws, later)).rejects.toThrow(VM_TREE_BEHIND);
    expect(readdirSync(join(dataDir, 'vm-out-of-sync'))).toHaveLength(1);
    await manager.discard(ws);
    expect(readdirSync(join(dataDir, 'vm-out-of-sync'))).toEqual([]);
  });
});
