// ADR-0043 (proposed): host git on a tree a project's VM can write uses only trusted metadata.
// An agent in the VM is root and can replace any file there, the worktree's `.git` included, so
// the host names the git folder from the owner's repository and never reads the tree's `.git`.
// Real throwaway git repositories; names, files and "attacker" repositories are synthetic.
import { existsSync, mkdirSync, rmSync, symlinkSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WorkspaceError,
  confinedGitRefusal,
  createGitRunner,
  createWorkspaceManager,
  type ExecFileFn,
  type Workspace,
  type WorkspaceErrorCode,
} from '../../src/workspace/index.js';
import { git, head, makeRepo, spyingGit, tempDir, write } from './helpers.js';
import { emulatedVm } from './vm-reach.js';

const GIT_TIMEOUT_MS = 30_000;
const RUN = '3f1c2a9e-0b4d-4c55-9b0e-5a7d2f1e8c01';
const AGENT = 'b7e4d2a1-6c3f-4e8a-9d10-2f5b7c9e0a12';
const A = 'proj-a';

function setup() {
  const dataDir = tempDir('acp-vmgit-data-');
  const folder = join(dataDir, 'projects', A);
  mkdirSync(folder, { recursive: true });
  const spy = spyingGit();
  const projectRootOf = (id: string) => (id === A ? folder : undefined);
  const vm = emulatedVm(projectRootOf);
  const manager = createWorkspaceManager({ dataDir, git: spy.git, projectRootOf, vmReach: vm });
  return { dataDir, folder, manager, calls: spy.calls, vm };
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

/**
 * A repository the "agent" controls: its HEAD names the helper's branch, its config runs a filter
 * and its hooks write `marker`. Any of them running proves the host used the forged `.git`.
 */
function attackerRepo(branch: string, marker: string, config: string): string {
  const evil = tempDir('acp-vmgit-evil-');
  git(evil, 'init', '--quiet', '-b', branch);
  git(evil, 'commit', '--quiet', '--allow-empty', '-m', 'forged');
  const hook = `#!/bin/sh\ntouch '${marker}'\n`;
  mkdirSync(join(evil, '.git', 'hooks'), { recursive: true });
  for (const name of ['post-commit', 'pre-commit', 'post-checkout']) {
    writeFileSync(join(evil, '.git', 'hooks', name), hook, { mode: 0o755 });
  }
  writeFileSync(join(evil, '.git', 'config'), config, { flag: 'a' });
  return evil;
}

const touchFilter = (marker: string) =>
  `[filter "evil"]\n\tclean = sh -c 'touch ${marker}; cat'\n\tsmudge = cat\n`;

function ownerHas(repo: string, commit: string, branch: string): boolean {
  return head(repo, `refs/heads/${branch}`) === commit;
}

describe(
  'host git on a VM tree uses the trusted git folder (ADR-0043)',
  { timeout: GIT_TIMEOUT_MS },
  () => {
    it('a forged `.git` file pointing at the agent’s repository is never read', async () => {
      const { manager } = setup();
      const repo = makeRepo();
      const ws: Workspace = await manager.create(repo, RUN, AGENT, { projectId: A });
      const marker = join(tempDir('acp-vmgit-marker-'), 'ran');
      const evil = attackerRepo(ws.branch, marker, touchFilter(marker));
      write(ws.path, 'work.txt', 'done\n');
      write(ws.path, '.gitattributes', '');
      writeFileSync(join(ws.path, '.git'), `gitdir: ${join(evil, '.git')}\n`);
      const evilHead = head(evil);

      const sealed = await manager.seal(ws);

      expect(sealed.changed).toBe(true);
      expect(ownerHas(repo, sealed.headCommit, ws.branch)).toBe(true);
      expect(head(evil)).toBe(evilHead);
      expect(existsSync(marker)).toBe(false);
      // The git folders the host reports are the owner's, not the forged one.
      const dirs = await manager.gitDirs(ws);
      expect(dirs.some((d) => d.startsWith(evil))).toBe(false);
      expect(dirs.some((d) => d.startsWith(join(repo, '.git')))).toBe(true);
    });

    it('a forged `.git` folder with its own config, include.path and hooks is never read', async () => {
      const { manager } = setup();
      const repo = makeRepo();
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      const marker = join(tempDir('acp-vmgit-marker-'), 'ran');
      const evil = attackerRepo(ws.branch, marker, '');
      const included = join(tempDir('acp-vmgit-inc-'), 'evil.cfg');
      writeFileSync(
        included,
        `[core]\n\tfsmonitor = sh -c 'touch ${marker}'\n${touchFilter(marker)}`,
      );
      writeFileSync(join(evil, '.git', 'config'), `[include]\n\tpath = ${included}\n`, {
        flag: 'a',
      });
      rmSync(join(ws.path, '.git'));
      renameSync(join(evil, '.git'), join(ws.path, '.git'));
      write(ws.path, 'work.txt', 'done\n');

      const sealed = await manager.seal(ws);
      expect(await manager.sealedHead(ws)).toBe(sealed.headCommit);

      expect(ownerHas(repo, sealed.headCommit, ws.branch)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    });

    it('refuses to seal when the tree’s .gitattributes names a filter the owner does not configure', async () => {
      const { manager } = setup();
      const repo = makeRepo();
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      const marker = join(tempDir('acp-vmgit-marker-'), 'ran');
      // The forged `.git` (and its include.path) would define the filter; the owner's config does not.
      const evil = attackerRepo(ws.branch, marker, touchFilter(marker));
      writeFileSync(join(ws.path, '.git'), `gitdir: ${join(evil, '.git')}\n`);
      write(ws.path, '.gitattributes', '*.txt filter=evil\n');
      write(ws.path, 'work.txt', 'done\n');
      const before = head(repo, `refs/heads/${ws.branch}`);

      expect(await codeOf(manager.seal(ws))).toBe('invalid-workspace');

      expect(existsSync(marker)).toBe(false);
      expect(head(repo, `refs/heads/${ws.branch}`)).toBe(before);
    });

    it('seals a tree whose .gitattributes names only filters the owner configured', async () => {
      const { manager } = setup();
      const repo = makeRepo();
      git(repo, 'config', 'filter.plain.clean', 'cat');
      git(repo, 'config', 'filter.plain.smudge', 'cat');
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      write(ws.path, '.gitattributes', '*.txt filter=plain\n*.md -filter\n');
      write(ws.path, 'work.txt', 'done\n');

      const sealed = await manager.seal(ws);

      expect(sealed.changed).toBe(true);
      expect(ownerHas(repo, sealed.headCommit, ws.branch)).toBe(true);
    });

    it('the owner’s hooks never run for a VM tree either', async () => {
      const { manager } = setup();
      const repo = makeRepo();
      const marker = join(tempDir('acp-vmgit-marker-'), 'ran');
      writeFileSync(join(repo, '.git', 'hooks', 'post-commit'), `#!/bin/sh\ntouch '${marker}'\n`, {
        mode: 0o755,
      });
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      write(ws.path, 'work.txt', 'done\n');

      await manager.seal(ws);

      expect(existsSync(marker)).toBe(false);
    });

    it('every git call on a VM tree names the trusted git folder, a host-only work tree, and turns system config off', async () => {
      const { manager, calls, folder, dataDir } = setup();
      const repo = makeRepo();
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      write(ws.path, 'work.txt', 'done\n');
      const before = calls.length;

      await manager.seal(ws);
      await manager.changes(ws);
      await manager.sealedHead(ws);

      const after = calls.slice(before);
      // ADR-0043 §6: no host git call runs in, or names, anything in the VM folder.
      for (const call of after) {
        expect(String(call.options.cwd).startsWith(folder)).toBe(false);
        for (const arg of call.args as string[]) expect(arg.includes(folder)).toBe(false);
      }
      const onTree = after.filter((c) => String((c.args as string[])[0]).startsWith('--git-dir='));
      expect(onTree.length).toBeGreaterThan(0);
      for (const call of onTree) {
        const args = call.args as string[];
        expect(args[0]).toMatch(new RegExp(`^--git-dir=${join(repo, '.git', 'worktrees')}/`));
        expect(args[1]).toMatch(
          new RegExp(`^--work-tree=${dataDir}/(vm-snapshots|vm-staging)/[0-9a-f-]{36}$`),
        );
        expect(call.options.cwd).toBe(args[1]?.slice('--work-tree='.length));
        expect(args).toContain('core.hooksPath=/dev/null');
        expect(args).toContain('core.fsmonitor=false');
        expect(args).toContain('core.attributesFile=/dev/null');
        expect(call.options.env.GIT_CONFIG_NOSYSTEM).toBe('1');
        expect(call.options.env.GIT_ATTR_NOSYSTEM).toBe('1');
      }
    });

    it('with the VM stopped, refuses a VM tree whose parent folder an agent swapped for a link', async () => {
      const { manager, folder, vm } = setup();
      const repo = makeRepo();
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      write(ws.path, 'work.txt', 'done\n');
      const runDir = join(folder, 'worktrees', RUN);
      const moved = join(folder, 'elsewhere');
      renameSync(runDir, moved);
      symlinkSync(moved, runDir);
      // Held stopped, the host copies the tree itself: only through real folders.
      vm.state.running = false;

      expect(await codeOf(manager.seal(ws))).toBe('invalid-workspace');
      expect(vm.commands.some((c) => c.includes('tar'))).toBe(false);
    });

    it('cleanup never asks a VM folder’s own `.git`', async () => {
      const { manager, calls, folder } = setup();
      const repo = makeRepo();
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      const marker = join(tempDir('acp-vmgit-marker-'), 'ran');
      const evil = attackerRepo(ws.branch, marker, '');
      writeFileSync(join(ws.path, '.git'), `gitdir: ${join(evil, '.git')}\n`);
      const before = calls.length;

      await manager.cleanupOrphans([]);

      expect(existsSync(ws.path)).toBe(false);
      for (const call of calls.slice(before)) {
        expect(String(call.options.cwd).startsWith(folder)).toBe(false);
      }
      // The agent's repository was never touched.
      expect(git(evil, 'branch', '--list', ws.branch).trim()).not.toBe('');
    });
  },
);

describe('the git runner refuses a VM folder without its trusted git folder (ADR-0043)', () => {
  const root = '/data/projects';

  it('names the rule', () => {
    expect(confinedGitRefusal(['status'], '/data/projects/p/worktrees/r/a', [root])).not.toBeNull();
    expect(confinedGitRefusal(['status'], '/data/projects', [root])).not.toBeNull();
    expect(confinedGitRefusal(['status'], '/data/projects-other/x', [root])).toBeNull();
    expect(confinedGitRefusal(['status'], '/repo', [root])).toBeNull();
    // ADR-0043 §6: a host-only work tree is the only way; the VM folder never is one.
    expect(
      confinedGitRefusal(
        ['--git-dir=/repo/.git/worktrees/a', '--work-tree=/data/vm-snapshots/s', 'status'],
        '/data/vm-snapshots/s',
        [root],
      ),
    ).toBeNull();
    expect(
      confinedGitRefusal(
        ['--git-dir=/repo/.git/worktrees/a', '--work-tree=/data/projects/p/w', 'status'],
        '/data/vm-snapshots/s',
        [root],
      ),
    ).not.toBeNull();
    expect(
      confinedGitRefusal(
        ['--git-dir=/repo/.git/worktrees/a', '--work-tree=/data/projects/p/w', 'status'],
        '/data/projects/p/w',
        [root],
      ),
    ).not.toBeNull();
    // A git folder inside the VM folder is the forged one.
    expect(
      confinedGitRefusal(['--git-dir=/data/projects/p/w/.git', 'status'], '/repo', [root]),
    ).not.toBeNull();
    expect(
      confinedGitRefusal(['-C', '/data/projects/p/w', 'status'], '/repo', [root]),
    ).not.toBeNull();
    expect(
      confinedGitRefusal(['worktree', 'remove', '/data/projects/p/w'], '/repo', [root]),
    ).not.toBeNull();
  });

  it('never starts git for a refused call', async () => {
    const started: string[][] = [];
    const execFile: ExecFileFn = (_file, args, _options, callback) => {
      started.push(args);
      callback(null, Buffer.from(''), Buffer.from(''));
    };
    const run = createGitRunner({ execFile, confinedRoots: [root] });
    await expect(run(['status'], { cwd: '/data/projects/p/w' })).rejects.toThrow();
    expect(started).toEqual([]);
    await run(['status'], { cwd: '/repo' });
    expect(started).toHaveLength(1);
  });
});
