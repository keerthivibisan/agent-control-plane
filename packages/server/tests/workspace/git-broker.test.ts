// ADR-0043: the git broker, read-only answers for an agent in a project's VM. The tree is read
// through a host-only copy and a temporary index, so nothing in the owner's repository changes.
// Throwaway repositories, the emulated VM (tests/workspace/vm-reach.ts) and temp folders only.
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { VM_OVERWRITE_SCRIPT } from '@acp/core';
import { describe, expect, it } from 'vitest';
import {
  GIT_BROKER_DIR,
  GitBrokerError,
  createGitBroker,
  createWorkspaceManager,
  type GitBrokerAccess,
  type GitBrokerView,
  type Workspace,
} from '../../src/workspace/index.js';
import type { LogFields, Logger } from '../../src/logger.js';
import { git, head, makeRepo, spyingGit, tempDir, write } from './helpers.js';
import { emulatedVm } from './vm-reach.js';

const GIT_TIMEOUT_MS = 60_000;
const RUN = '3f1c2a9e-0b4d-4c55-9b0e-5a7d2f1e8c01';
const AGENT = 'b7e4d2a1-6c3f-4e8a-9d10-2f5b7c9e0a12';
const A = 'proj-a';
const VIEW = 'view-1';
const CALLER = 'agent-run-1';
const FIXED_NOW = new Date('2026-12-24T10:00:00.000Z');

interface LogLine {
  level: string;
  message: string;
  fields: LogFields;
}

function setup() {
  const dataDir = tempDir('acp-broker-data-');
  const folder = join(dataDir, 'projects', A);
  mkdirSync(folder, { recursive: true });
  const spy = spyingGit();
  const projectRootOf = (id: string) => (id === A ? folder : undefined);
  const vm = emulatedVm(projectRootOf);
  const manager = createWorkspaceManager({ dataDir, git: spy.git, projectRootOf, vmReach: vm });
  const views = new Map<string, GitBrokerView>();
  const requests: unknown[] = [];
  const logs: LogLine[] = [];
  const logger: Logger = {
    log: (level, message, fields = {}) => logs.push({ level, message, fields }),
  };
  const broker = createGitBroker({
    dataDir,
    git: spy.git,
    manager,
    views: {
      resolve: (request) => {
        requests.push(request);
        return views.get(request.viewId);
      },
    },
    logger,
    now: () => FIXED_NOW,
  });
  const access = (over: Partial<GitBrokerAccess> = {}): GitBrokerAccess => ({
    projectId: A,
    runId: RUN,
    callerAgentRunId: CALLER,
    viewId: VIEW,
    ...over,
  });
  const record = (repo: string, ws: Workspace | undefined, over: Partial<GitBrokerView> = {}) => {
    const view: GitBrokerView = {
      id: VIEW,
      projectId: A,
      runId: RUN,
      repoRoot: repo,
      ...(ws === undefined ? {} : { workspace: ws }),
      start: ws?.baseCommit ?? null,
      ticketTip: null,
      target: null,
      ...over,
    };
    views.set(view.id, view);
    return view;
  };
  return {
    dataDir,
    folder,
    manager,
    vm,
    broker,
    access,
    record,
    views,
    requests,
    logs,
    calls: spy.calls,
  };
}

type Setup = ReturnType<typeof setup>;

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GitBrokerError) return error.code;
    throw error;
  }
  throw new Error('expected a GitBrokerError');
}

/** A digest of every file under a folder: path, mode and content. */
function digest(dir: string): string {
  const hash = createHash('sha256');
  const walk = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      const stat = statSync(full);
      hash.update(`${full}\0${stat.mode}\0`);
      if (stat.isDirectory()) walk(full);
      else hash.update(readFileSync(full));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

const leftovers = (dataDir: string, name: string): string[] =>
  existsSync(join(dataDir, name)) ? readdirSync(join(dataDir, name)) : [];

/** The VM tree's worktree: the helper's workspace, with the broker's view recorded. */
async function vmTree(t: Setup, files?: Record<string, string>) {
  const repo = makeRepo(files);
  const ws = await t.manager.create(repo, RUN, AGENT, { projectId: A });
  t.record(repo, ws);
  return { repo, ws };
}

/** The VM commands run, and VM starts, after this call: arranging a tree already ran some. */
function sinceNow(t: Setup): { commands: () => string[][]; starts: () => number } {
  const from = t.vm.commands.length;
  const starts = t.vm.starts;
  return { commands: () => t.vm.commands.slice(from), starts: () => t.vm.starts - starts };
}

/** The owner's repository as the broker must leave it: every file of its `.git`. */
const repoDigest = (repo: string) => digest(join(repo, '.git'));

describe('git broker: tree reads (ADR-0043)', { timeout: GIT_TIMEOUT_MS }, () => {
  it('lists modified, deleted, renamed, untracked and binary files, whatever their names', async () => {
    const t = setup();
    const { ws } = await vmTree(t, {
      'README.md': 'hello\n',
      'gone.txt': 'bye\n',
      'old name.txt': 'one\ntwo\nthree\nfour\nfive\nsix\n',
      'img.bin': 'x',
    });
    write(ws.path, 'README.md', 'hello\nmore\n');
    const { rmSync, renameSync } = await import('node:fs');
    rmSync(join(ws.path, 'gone.txt'));
    renameSync(join(ws.path, 'old name.txt'), join(ws.path, 'new name.txt'));
    write(ws.path, 'ünï cödé.txt', 'unicode\n');
    write(ws.path, '-dash.txt', 'dash\n');
    write(ws.path, 'tab\tname.txt', 'tab\n');
    write(ws.path, 'sub dir/file.txt', 'nested\n');
    write(ws.path, 'img.bin', Buffer.from([0, 1, 2, 3, 0, 255]));

    const status = await t.broker.status(t.access(), { viewId: VIEW });

    const byPath = new Map(status.files.map((f) => [f.path, f]));
    expect(byPath.get('README.md')).toMatchObject({
      status: 'modified',
      additions: 1,
      deletions: 0,
    });
    expect(byPath.get('gone.txt')).toMatchObject({ status: 'deleted', additions: 0, deletions: 1 });
    expect(byPath.get('new name.txt')).toMatchObject({
      status: 'renamed',
      oldPath: 'old name.txt',
      additions: 0,
      deletions: 0,
    });
    expect(byPath.get('ünï cödé.txt')?.status).toBe('untracked');
    expect(byPath.get('-dash.txt')?.status).toBe('untracked');
    expect(byPath.get('tab\tname.txt')?.status).toBe('untracked');
    expect(byPath.get('sub dir/file.txt')?.status).toBe('untracked');
    // Binary: no line counts (null, never 0).
    expect(byPath.get('img.bin')).toMatchObject({
      status: 'modified',
      binary: true,
      additions: null,
      deletions: null,
    });
    expect(status.total).toBe(status.files.length);
    expect(status.nextCursor).toBeNull();
    expect(status.base).toBe(ws.baseCommit);
    expect(status.resolved).toEqual({
      start: ws.baseCommit,
      head: ws.baseCommit,
      ticketTip: null,
      target: null,
    });
    expect(status.capturedAt).toBe(FIXED_NOW.toISOString());
  });

  it('starts from the branch head: a tracked file the tree’s .gitignore matches is not reported deleted', async () => {
    const t = setup();
    const repo = makeRepo({ 'README.md': 'hello\n', '.gitignore': '*.log\n' });
    write(repo, 'kept.log', 'tracked although ignored\n');
    git(repo, 'add', '--force', 'kept.log');
    git(repo, 'commit', '--quiet', '-m', 'track an ignored file');
    const ws = await t.manager.create(repo, RUN, AGENT, { projectId: A });
    t.record(repo, ws);
    write(ws.path, 'new.log', 'ignored and untracked\n');
    write(ws.path, 'new.txt', 'new\n');

    const status = await t.broker.status(t.access(), { viewId: VIEW });

    // Seeded from the head, `kept.log` stays tracked; the untracked ignored file stays out.
    expect(status.files.map((f) => [f.path, f.status])).toEqual([['new.txt', 'untracked']]);
  });

  it('says what the copy left out, and reports a clean tree as clean', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'node_modules/dep/index.js', 'x\n');
    write(ws.path, '.acp-attachments/u/a.txt', 'copy\n');

    const status = await t.broker.status(t.access(), { viewId: VIEW });

    expect(status.files).toEqual([]);
    expect(status.total).toBe(0);
    expect(status.exclusions).toContain('node_modules');
    expect(status.exclusions).toContain('.acp-attachments');
  });

  it('pages a long status with a cursor, in order, without losing or repeating a file', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    for (let i = 0; i < 250; i++)
      write(ws.path, `many/f${String(i).padStart(3, '0')}.txt`, `${i}\n`);

    const first = await t.broker.status(t.access(), { viewId: VIEW });
    expect(first.files).toHaveLength(200);
    expect(first.total).toBe(250);
    expect(first.nextCursor).toBe('200');
    const second = await t.broker.status(t.access(), { viewId: VIEW, cursor: '200' });
    expect(second.files).toHaveLength(50);
    expect(second.nextCursor).toBeNull();
    const all = [...first.files, ...second.files].map((f) => f.path);
    expect(new Set(all).size).toBe(250);
    expect(all).toEqual([...all].sort());
    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW, cursor: 'a/b' }))).toBe(
      'invalid_input',
    );
    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW, cursor: 'x1' }))).toBe(
      'bad_cursor',
    );
  });

  it('diffs the tree against its head and against its start, untracked files included', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'sealed.txt', 'sealed work\n');
    const sealed = await t.manager.seal(ws);
    write(ws.path, 'README.md', 'hello\nafter the seal\n');
    write(ws.path, 'fresh.txt', 'brand new\n');

    const vsHead = await t.broker.diff(t.access(), {
      viewId: VIEW,
      comparison: 'workspace-vs-head',
    });
    expect(vsHead.from).toBe(sealed.headCommit);
    expect(vsHead.to).toBeNull();
    expect(vsHead.files.map((f) => f.path).sort()).toEqual(['README.md', 'fresh.txt']);
    expect(vsHead.patch).toContain('+after the seal');
    expect(vsHead.patch).toContain('+brand new');
    expect(vsHead.patch).not.toContain('sealed work');
    expect(vsHead.truncated).toBe(false);

    const vsStart = await t.broker.diff(t.access(), {
      viewId: VIEW,
      comparison: 'workspace-vs-start',
    });
    expect(vsStart.from).toBe(ws.baseCommit);
    expect(vsStart.files.map((f) => f.path).sort()).toEqual([
      'README.md',
      'fresh.txt',
      'sealed.txt',
    ]);
    expect(vsStart.patch).toContain('+sealed work');
    expect(vsStart.resolved.head).toBe(sealed.headCommit);
    expect(vsStart.vmGeneration).toBeNull(); // no generation was pinned by the caller
  });

  it('takes paths literally: a glob, a leading dash and a pathspec lookalike select only themselves', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, '*.ts', 'star file\n');
    write(ws.path, 'a.ts', 'plain a\n');
    write(ws.path, '--stat', 'dash file\n');
    write(ws.path, 'src/x.ts', 'in src\n');

    const star = await t.broker.diff(t.access(), {
      viewId: VIEW,
      comparison: 'workspace-vs-head',
      paths: ['*.ts'],
    });
    expect(star.files.map((f) => f.path)).toEqual(['*.ts']);
    expect(star.patch).toContain('star file');
    expect(star.patch).not.toContain('plain a');

    const dash = await t.broker.diff(t.access(), {
      viewId: VIEW,
      comparison: 'workspace-vs-head',
      paths: ['--stat'],
    });
    expect(dash.files.map((f) => f.path)).toEqual(['--stat']);

    const folder = await t.broker.diff(t.access(), {
      viewId: VIEW,
      comparison: 'workspace-vs-head',
      paths: ['src'],
    });
    expect(folder.files.map((f) => f.path)).toEqual(['src/x.ts']);
  });

  it('refuses a path with pathspec magic or traversal before git sees it', async () => {
    const t = setup();
    await vmTree(t);
    const since = sinceNow(t);
    for (const path of [
      ':(top)README.md',
      ':!README.md',
      '../x',
      '/etc/passwd',
      'a\0b',
      '.git/config',
    ]) {
      expect(
        await codeOf(
          t.broker.diff(t.access(), {
            viewId: VIEW,
            comparison: 'workspace-vs-head',
            paths: [path],
          }),
        ),
      ).toBe('invalid_input');
    }
    expect(since.commands()).toEqual([]);
  });

  it('cuts a long patch at 32 KiB and says so; a file list over 200 says so too', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'big.txt', `${'a line of text that is long enough\n'.repeat(4000)}`);

    const diff = await t.broker.diff(t.access(), { viewId: VIEW, comparison: 'workspace-vs-head' });

    expect(diff.truncated).toBe(true);
    expect(Buffer.byteLength(diff.patch)).toBeLessThanOrEqual(32 * 1024);
    expect(diff.patch.endsWith('\n')).toBe(true);
    expect(diff.files.map((f) => f.path)).toEqual(['big.txt']);

    for (let i = 0; i < 205; i++) write(ws.path, `many/f${String(i).padStart(3, '0')}.txt`, 'x\n');
    const many = await t.broker.diff(t.access(), {
      viewId: VIEW,
      comparison: 'workspace-vs-head',
      paths: ['many'],
    });
    expect(many.files).toHaveLength(200);
    expect(many.totalFiles).toBe(205);
    expect(many.truncated).toBe(true);
  });

  it('changes nothing in the owner’s repository: not the index, the refs, the objects or the config', async () => {
    const t = setup();
    const { repo, ws } = await vmTree(t);
    write(ws.path, 'README.md', 'changed\n');
    write(ws.path, 'untracked.txt', 'new\n');
    const before = repoDigest(repo);

    await t.broker.status(t.access(), { viewId: VIEW });
    expect(repoDigest(repo)).toBe(before);
    await t.broker.diff(t.access(), { viewId: VIEW, comparison: 'workspace-vs-head' });
    expect(repoDigest(repo)).toBe(before);
    await t.broker.diff(t.access(), { viewId: VIEW, comparison: 'workspace-vs-start' });
    expect(repoDigest(repo)).toBe(before);
    expect(git(repo, 'count-objects', '-v')).toContain('count: ');
    // The index of the worktree (in the owner's `.git/worktrees/…`) is part of that digest; no
    // blob of the new file reached the repository either.
    const blob = git(repo, 'hash-object', join(ws.path, 'untracked.txt')).trim();
    expect(() => git(repo, 'cat-file', '-e', blob)).toThrow();
  });

  it('leaves no copy and no temporary index behind, after an answer or after a failure', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'a.txt', 'a\n');
    await t.broker.status(t.access(), { viewId: VIEW });
    expect(leftovers(t.dataDir, 'vm-snapshots')).toEqual([]);
    expect(leftovers(t.dataDir, GIT_BROKER_DIR)).toEqual([]);

    // A failure inside the temporary index step: a filter the repository configures.
    git(t.views.get(VIEW)?.repoRoot ?? '', 'config', 'filter.x.clean', 'cat');
    write(ws.path, '.gitattributes', '*.txt filter=x\n');
    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('filter_unsupported');
    expect(leftovers(t.dataDir, 'vm-snapshots')).toEqual([]);
    expect(leftovers(t.dataDir, GIT_BROKER_DIR)).toEqual([]);
  });

  it('sweep removes what a crash left under its folder', async () => {
    const t = setup();
    mkdirSync(join(t.dataDir, GIT_BROKER_DIR, 'i-crashed'), { recursive: true });
    writeFileSync(join(t.dataDir, GIT_BROKER_DIR, 'i-crashed', 'index'), 'x');
    await t.broker.sweep();
    expect(leftovers(t.dataDir, GIT_BROKER_DIR)).toEqual([]);
  });

  it('works in a project without a VM: the worktree itself, no VM command', async () => {
    const t = setup();
    const repo = makeRepo();
    const ws = await t.manager.create(repo, RUN, AGENT);
    t.record(repo, ws);
    write(ws.path, 'README.md', 'edited\n');
    write(ws.path, 'new.txt', 'new\n');
    const before = repoDigest(repo);

    const status = await t.broker.status(t.access(), { viewId: VIEW });

    expect(status.files.map((f) => [f.path, f.status]).sort()).toEqual([
      ['README.md', 'modified'],
      ['new.txt', 'untracked'],
    ]);
    expect(status.exclusions).toEqual([]);
    expect(t.vm.commands).toEqual([]);
    expect(repoDigest(repo)).toBe(before);
  });
});

describe(
  'git broker: what the agent’s folder can plant (ADR-0043 §6)',
  { timeout: GIT_TIMEOUT_MS },
  () => {
    it('ignores a planted .git, at the top and deeper, and runs nothing it names', async () => {
      const t = setup();
      const { ws } = await vmTree(t);
      const marker = join(tempDir('acp-marker-'), 'ran');
      // A forged git folder: a config that would run a program, a hook, a head pointing elsewhere.
      write(
        ws.path,
        'vendor/.git/config',
        `[core]\n\tfsmonitor = touch ${marker}\n\thooksPath = /x\n`,
      );
      write(ws.path, 'vendor/.git/HEAD', 'ref: refs/heads/evil\n');
      write(ws.path, 'vendor/.git/hooks/post-index-change', `#!/bin/sh\ntouch ${marker}\n`);
      chmodSync(join(ws.path, 'vendor/.git/hooks/post-index-change'), 0o755);
      write(ws.path, 'vendor/real.txt', 'real\n');

      const status = await t.broker.status(t.access(), { viewId: VIEW });

      expect(status.files.map((f) => f.path)).toEqual(['vendor/real.txt']);
      expect(existsSync(marker)).toBe(false);
    });

    it('never reads through a link: a link to a host file or folder is only its target text', async () => {
      const t = setup();
      const { ws } = await vmTree(t);
      const hostDir = tempDir('acp-host-secret-');
      writeFileSync(join(hostDir, 'secret.txt'), 'HOST-SECRET-CONTENT\n');
      symlinkSync(join(hostDir, 'secret.txt'), join(ws.path, 'leak.txt'));
      symlinkSync(hostDir, join(ws.path, 'leakdir'));

      const status = await t.broker.status(t.access(), { viewId: VIEW });
      const diff = await t.broker.diff(t.access(), {
        viewId: VIEW,
        comparison: 'workspace-vs-head',
      });

      expect(status.files.map((f) => f.path).sort()).toEqual(['leak.txt', 'leakdir']);
      expect(diff.patch).not.toContain('HOST-SECRET-CONTENT');
      expect(diff.patch).toContain('new file mode 120000');
    });

    it('runs no filter, textconv, external diff or fsmonitor the repository configures', async () => {
      const t = setup();
      const { repo, ws } = await vmTree(t);
      const marker = join(tempDir('acp-marker-'), 'ran');
      const script = join(tempDir('acp-script-'), 'touch.sh');
      writeFileSync(script, `#!/bin/sh\ntouch ${marker}\ncat\n`);
      chmodSync(script, 0o755);
      git(repo, 'config', 'diff.up.textconv', script);
      git(repo, 'config', 'diff.external', script);
      git(repo, 'config', 'core.fsmonitor', script);
      git(repo, 'config', 'core.hooksPath', join(repo, 'hooks'));
      write(ws.path, '.gitattributes', '*.txt diff=up\n');
      write(ws.path, 'note.txt', 'plain text\n');

      const diff = await t.broker.diff(t.access(), {
        viewId: VIEW,
        comparison: 'workspace-vs-head',
      });

      expect(diff.patch).toContain('+plain text');
      expect(existsSync(marker)).toBe(false);
    });

    it('refuses a tree whose attributes name a filter the repository configures, and runs nothing', async () => {
      const t = setup();
      const { repo, ws } = await vmTree(t);
      const marker = join(tempDir('acp-marker-'), 'ran');
      git(repo, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
      write(ws.path, '.gitattributes', '* filter=evil\n');
      write(ws.path, 'a.txt', 'a\n');

      expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe(
        'filter_unsupported',
      );
      expect(
        await codeOf(t.broker.diff(t.access(), { viewId: VIEW, comparison: 'workspace-vs-head' })),
      ).toBe('filter_unsupported');
      expect(existsSync(marker)).toBe(false);
    });

    it('refuses a tree whose attributes name any filter, configured or not', async () => {
      const t = setup();
      const { ws } = await vmTree(t);
      write(ws.path, '.gitattributes', '*.txt filter=nobody\n');
      write(ws.path, 'a.txt', 'a\n');

      expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe(
        'filter_unsupported',
      );
    });

    it('does not read the words set, unset and unspecified as "no filter" when a driver has that name', async () => {
      for (const name of ['set', 'unset', 'unspecified']) {
        const t = setup();
        const { repo, ws } = await vmTree(t);
        const marker = join(tempDir('acp-marker-'), 'ran');
        git(repo, 'config', `filter.${name}.clean`, `touch ${marker}; cat`);
        write(ws.path, '.gitattributes', `* filter=${name}\n`);
        write(ws.path, 'a.txt', 'a\n');

        expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe(
          'filter_unsupported',
        );
        expect(existsSync(marker)).toBe(false);
      }
    });

    it('lets a tree that names no filter through when drivers are configured', async () => {
      const t = setup();
      const { repo, ws } = await vmTree(t);
      git(repo, 'config', 'filter.set.clean', 'false');
      write(ws.path, '.gitattributes', '*.md -text\n');
      write(ws.path, 'a.txt', 'a\n');

      const status = await t.broker.status(t.access(), { viewId: VIEW });

      expect(status.files.map((f) => f.path).sort()).toEqual(['.gitattributes', 'a.txt']);
    });

    it('refuses a hostile snapshot, reads nothing and leaves nothing behind', async () => {
      const t = setup();
      const { repo } = await vmTree(t);
      const before = repoDigest(repo);
      const block = Buffer.alloc(512, 0);
      block.write('/etc/pwned', 0);
      t.vm.nextSnapshot = () => Readable.from([block, Buffer.alloc(1024)]);

      expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('unavailable');

      expect(leftovers(t.dataDir, 'vm-snapshots')).toEqual([]);
      expect(leftovers(t.dataDir, GIT_BROKER_DIR)).toEqual([]);
      expect(repoDigest(repo)).toBe(before);
    });

    it('refuses a snapshot with a path that climbs out', async () => {
      const t = setup();
      await vmTree(t);
      const block = Buffer.alloc(512, 0);
      block.write('../escape.txt', 0);
      block.write('0000644\0', 100, 'ascii');
      t.vm.nextSnapshot = () => Readable.from([block, Buffer.alloc(1024)]);

      expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('unavailable');
      expect(existsSync(join(t.dataDir, 'escape.txt'))).toBe(false);
    });
  },
);

describe('git broker: the VM and the tree’s state', { timeout: GIT_TIMEOUT_MS }, () => {
  it('refuses a tree read while the VM is stopped, and never starts it', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'a.txt', 'a\n');
    t.vm.state.running = false;
    const since = sinceNow(t);

    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('vm_not_running');
    expect(
      await codeOf(t.broker.diff(t.access(), { viewId: VIEW, comparison: 'workspace-vs-start' })),
    ).toBe('vm_not_running');

    expect(since.starts()).toBe(0);
    expect(since.commands()).toEqual([]);
    expect(leftovers(t.dataDir, 'vm-snapshots')).toEqual([]);
  });

  it('refuses a read for a VM that is not the generation the caller started in', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'a.txt', 'a\n');
    t.vm.generation = 2;
    const since = sinceNow(t);

    expect(await codeOf(t.broker.status(t.access({ vmGeneration: 1 }), { viewId: VIEW }))).toBe(
      'vm_changed',
    );
    expect(since.commands()).toEqual([]);

    const ok = await t.broker.status(t.access({ vmGeneration: 2 }), { viewId: VIEW });
    expect(ok.vmGeneration).toBe(2);
    expect(ok.files.map((f) => f.path)).toEqual(['a.txt']);
  });

  it('refuses when the VM restarts between the request and the copy (a change mid-read)', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'a.txt', 'a\n');
    t.vm.beforeSnapshot = () => {
      t.vm.generation++;
    };

    expect(await codeOf(t.broker.status(t.access({ vmGeneration: 1 }), { viewId: VIEW }))).toBe(
      'vm_changed',
    );
    expect(leftovers(t.dataDir, 'vm-snapshots')).toEqual([]);
  });

  it('answers tree_out_of_sync for a tree behind its branch, and does not repair it', async () => {
    const t = setup();
    const repo = makeRepo({ 'README.md': 'hello\n', 'gone/file.txt': 'old\n' });
    const ws = await t.manager.create(repo, RUN, AGENT, { projectId: A });
    t.record(repo, ws);
    write(ws.path, 'helper.txt', 'helper\n');
    await t.manager.seal(ws);
    git(repo, 'checkout', '--quiet', '-b', 'ticket');
    write(repo, 'other.txt', 'other\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'ticket work');
    const tip = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    // The merge's files cannot be written into the VM: the tree stays behind its branch.
    t.vm.failWhen = (args) => args.includes(VM_OVERWRITE_SCRIPT);
    await expect(t.manager.integrate(ws, tip)).rejects.toThrow();
    delete t.vm.failWhen;
    const commandsBefore = t.vm.commands.length;
    const marks = leftovers(t.dataDir, 'vm-out-of-sync');
    expect(marks).toHaveLength(1);

    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('tree_out_of_sync');
    expect(
      await codeOf(t.broker.diff(t.access(), { viewId: VIEW, comparison: 'workspace-vs-head' })),
    ).toBe('tree_out_of_sync');

    // Nothing was copied, nothing written into the VM, the mark is still there.
    expect(t.vm.commands).toHaveLength(commandsBefore);
    expect(leftovers(t.dataDir, 'vm-out-of-sync')).toEqual(marks);
    // Commits are still readable: they come from the repository, not the tree.
    const log = await t.broker.log(t.access(), { viewId: VIEW, anchor: 'workspace-head' });
    expect(log.entries.length).toBeGreaterThan(0);
  });

  it('runs one tree read at a time per workspace', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'a.txt', 'a\n');
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const slow = createGitBroker({
      dataDir: t.dataDir,
      git: spyingGit().git,
      manager: {
        inspect: async (w, options, fn) =>
          t.manager.inspect(w, options, async (tree) => {
            entered();
            await gate;
            return fn(tree);
          }),
      },
      views: { resolve: (r) => t.views.get(r.viewId) },
    });

    const first = slow.status(t.access(), { viewId: VIEW });
    await inside;
    expect(await codeOf(slow.status(t.access(), { viewId: VIEW }))).toBe('busy');
    release();
    expect((await first).files.map((f) => f.path)).toEqual(['a.txt']);
    // And free again afterwards.
    expect((await slow.status(t.access(), { viewId: VIEW })).files).toHaveLength(1);
  });
});

describe('git broker: who may ask about what', { timeout: GIT_TIMEOUT_MS }, () => {
  it('refuses an unknown view, another run’s view and another project’s view alike', async () => {
    const t = setup();
    const { repo, ws } = await vmTree(t);
    const since = sinceNow(t);
    expect(await codeOf(t.broker.status(t.access({ viewId: 'nope' }), { viewId: 'nope' }))).toBe(
      'view_not_found',
    );
    // A source that hands back a view of another run, or another project, is refused.
    t.record(repo, ws, { runId: 'another-run' });
    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('view_not_found');
    t.record(repo, ws, { projectId: 'proj-b' });
    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('view_not_found');
    // A view whose workspace belongs to another run.
    t.record(repo, { ...ws, runId: 'another-run' });
    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('view_not_found');
    t.record(repo, { ...ws, projectId: 'proj-b' });
    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('view_not_found');
    // A view under another id than the one asked for.
    t.views.set(VIEW, { ...(t.views.get(VIEW) as GitBrokerView), id: 'view-2' });
    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('view_not_found');
    expect(since.commands()).toEqual([]);
  });

  it('uses the view the host bound, whatever the model names; and honours the allowed list', async () => {
    const t = setup();
    const { repo, ws } = await vmTree(t);
    t.views.set('view-2', { ...(t.views.get(VIEW) as GitBrokerView), id: 'view-2' });
    expect(repo).toBeTruthy();
    expect(ws.path).toBeTruthy();

    // The model asks for view-2 while the host bound view-1.
    expect(await codeOf(t.broker.status(t.access(), { viewId: 'view-2' }))).toBe('view_not_found');
    // The caller may only use view-2; view-1 is refused without asking the source.
    t.requests.length = 0;
    expect(
      await codeOf(t.broker.status(t.access({ allowedViewIds: ['view-2'] }), { viewId: VIEW })),
    ).toBe('view_not_found');
    expect(t.requests).toEqual([]);
    const ok = await t.broker.status(t.access({ allowedViewIds: [VIEW, 'view-2'] }), {
      viewId: VIEW,
    });
    expect(ok.viewId).toBe(VIEW);
    // The source is told who asks.
    expect(t.requests.at(-1)).toEqual({
      projectId: A,
      runId: RUN,
      callerAgentRunId: CALLER,
      viewId: VIEW,
    });
  });

  it('refuses input a schema refuses: an extra key, a flag, a run id, a ref', async () => {
    const t = setup();
    await vmTree(t);
    const bad: unknown[] = [
      { viewId: VIEW, comparison: 'workspace-vs-head', args: ['--output=/tmp/x'] },
      { viewId: VIEW, comparison: '--output=/tmp/x' },
      { viewId: VIEW, comparison: 'workspace-vs-head', runId: 'other' },
      { viewId: VIEW, comparison: 'main..feature' },
    ];
    for (const input of bad) {
      expect(await codeOf(t.broker.diff(t.access(), input as never))).toBe('invalid_input');
    }
    expect(t.calls.filter((c) => (c.args as string[]).includes('diff'))).toEqual([]);
  });
});

/** A repository with a ticket branch: a start commit, then a ticket tip, a helper change on top. */
async function ticketed(t: Setup) {
  const repo = makeRepo({ 'README.md': 'hello\n', 'a.txt': 'a\n' });
  const start = head(repo);
  const ws = await t.manager.create(repo, RUN, AGENT, { projectId: A });
  // The ticket branch moves on from the start.
  git(repo, 'checkout', '--quiet', '-b', 'ticket');
  write(repo, 'ticket.txt', 'ticket work\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'ticket step one');
  write(repo, 'ticket2.txt', 'more ticket work\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '--quiet', '-m', 'ticket step two');
  const ticketTip = head(repo);
  git(repo, 'checkout', '--quiet', '-');
  // The helper seals a change of its own.
  write(ws.path, 'helper.txt', 'helper work\n');
  const sealed = await t.manager.seal(ws);
  t.record(repo, ws, { start, ticketTip });
  return { repo, ws, start, ticketTip, helperHead: sealed.headCommit };
}

describe('git broker: commits only, no VM', { timeout: GIT_TIMEOUT_MS }, () => {
  it('compares the sealed change with the ticket from their merge base, with the VM stopped', async () => {
    const t = setup();
    const { start, ticketTip, helperHead } = await ticketed(t);
    t.vm.state.running = false;
    const since = sinceNow(t);

    const diff = await t.broker.diff(t.access(), { viewId: VIEW, comparison: 'change-vs-ticket' });

    expect(diff.from).toBe(start);
    expect(diff.to).toBe(helperHead);
    expect(diff.files.map((f) => f.path)).toEqual(['helper.txt']);
    expect(diff.patch).toContain('+helper work');
    expect(diff.patch).not.toContain('ticket work');
    expect(diff.vmGeneration).toBeNull();
    expect(diff.resolved).toMatchObject({ start, head: helperHead, ticketTip });
    expect(since.commands()).toEqual([]);
    expect(since.starts()).toBe(0);
  });

  it('compares the ticket with where the run started', async () => {
    const t = setup();
    const { start, ticketTip } = await ticketed(t);

    const diff = await t.broker.diff(t.access(), { viewId: VIEW, comparison: 'ticket-vs-start' });

    expect(diff.from).toBe(start);
    expect(diff.to).toBe(ticketTip);
    expect(diff.files.map((f) => f.path).sort()).toEqual(['ticket.txt', 'ticket2.txt']);
    const only = await t.broker.diff(t.access(), {
      viewId: VIEW,
      comparison: 'ticket-vs-start',
      paths: ['ticket2.txt'],
    });
    expect(only.files.map((f) => f.path)).toEqual(['ticket2.txt']);
  });

  it('says a comparison is unavailable when the view lacks what it needs', async () => {
    const t = setup();
    const { repo, ws } = await ticketed(t);
    t.record(repo, ws, { ticketTip: null });
    for (const comparison of ['change-vs-ticket', 'ticket-vs-start'] as const) {
      expect(await codeOf(t.broker.diff(t.access(), { viewId: VIEW, comparison }))).toBe(
        'comparison_unavailable',
      );
    }
    // A view of commits only has no tree to compare.
    t.record(repo, undefined, { ticketTip: head(repo) });
    for (const comparison of ['workspace-vs-head', 'workspace-vs-start'] as const) {
      expect(await codeOf(t.broker.diff(t.access(), { viewId: VIEW, comparison }))).toBe(
        'comparison_unavailable',
      );
    }
    expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe(
      'comparison_unavailable',
    );
    expect(await codeOf(t.broker.log(t.access(), { viewId: VIEW, anchor: 'workspace-head' }))).toBe(
      'comparison_unavailable',
    );
  });

  it('lists the history from an anchor, newest first, with only metadata', async () => {
    const t = setup();
    const { ticketTip, start } = await ticketed(t);

    const log = await t.broker.log(t.access(), { viewId: VIEW, anchor: 'ticket-tip' });

    expect(log.from).toBe(ticketTip);
    expect(log.entries.map((e) => e.subject)).toEqual([
      'ticket step two',
      'ticket step one',
      'initial',
    ]);
    expect(log.entries[0]).toMatchObject({
      commit: ticketTip,
      author: 'Test Owner',
    });
    expect(log.entries[0]?.parents).toHaveLength(1);
    expect(Object.keys(log.entries[0] ?? {}).sort()).toEqual([
      'author',
      'authoredAt',
      'commit',
      'parents',
      'subject',
    ]);
    expect(log.nextCursor).toBeNull();
    const startLog = await t.broker.log(t.access(), { viewId: VIEW, anchor: 'workspace-start' });
    expect(startLog.entries.map((e) => e.commit)).toEqual([start]);
    // A path restricts the history to the commits that changed it.
    const byPath = await t.broker.log(t.access(), {
      viewId: VIEW,
      anchor: 'ticket-tip',
      path: 'ticket2.txt',
    });
    expect(byPath.entries.map((e) => e.subject)).toEqual(['ticket step two']);
  });

  it('pages a long history by cursor, pinned to the commit the first page resolved', async () => {
    const t = setup();
    const repo = makeRepo();
    const ws = await t.manager.create(repo, RUN, AGENT, { projectId: A });
    git(repo, 'checkout', '--quiet', '-b', 'ticket');
    for (let i = 0; i < 119; i++) {
      write(repo, 'n.txt', `${i}\n`);
      git(repo, 'add', '-A');
      git(repo, 'commit', '--quiet', '-m', `commit ${i}`);
    }
    const tip = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    t.record(repo, ws, { ticketTip: tip });

    const first = await t.broker.log(t.access(), { viewId: VIEW, anchor: 'ticket-tip' });
    expect(first.entries).toHaveLength(50);
    expect(first.entries[0]?.subject).toBe('commit 118');
    expect(first.nextCursor).toBe(`${tip}.50`);

    // The ticket branch moves on between pages: the host now resolves a newer tip.
    git(repo, 'checkout', '--quiet', 'ticket');
    write(repo, 'n.txt', 'newer\n');
    git(repo, 'commit', '--quiet', '-am', 'newer commit');
    const newer = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    t.record(repo, ws, { ticketTip: newer });

    const second = await t.broker.log(t.access(), {
      viewId: VIEW,
      anchor: 'ticket-tip',
      cursor: first.nextCursor ?? '',
    });
    expect(second.from).toBe(tip);
    expect(second.entries[0]?.subject).toBe('commit 68');
    expect(second.entries).toHaveLength(50);
    const third = await t.broker.log(t.access(), {
      viewId: VIEW,
      anchor: 'ticket-tip',
      cursor: second.nextCursor ?? '',
    });
    expect(third.entries.map((e) => e.subject).slice(-1)).toEqual(['initial']);
    expect(third.entries).toHaveLength(20);
    expect(third.nextCursor).toBeNull();
  });

  it('refuses a malformed cursor and a cursor naming a commit no anchor reaches', async () => {
    const t = setup();
    const { repo } = await ticketed(t);
    expect(
      await codeOf(
        t.broker.log(t.access(), { viewId: VIEW, anchor: 'ticket-tip', cursor: 'zz.1' }),
      ),
    ).toBe('bad_cursor');
    git(repo, 'checkout', '--quiet', '-b', 'unrelated');
    write(repo, 'u.txt', 'unrelated\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'unrelated work');
    const stray = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    expect(
      await codeOf(
        t.broker.log(t.access(), { viewId: VIEW, anchor: 'ticket-tip', cursor: `${stray}.0` }),
      ),
    ).toBe('commit_not_allowed');
  });

  it('shows a commit the view may read, and refuses every other one the same way', async () => {
    const t = setup();
    const { repo, ticketTip, start } = await ticketed(t);
    const parent = git(repo, 'rev-parse', `${ticketTip}~1`).trim();
    git(repo, 'checkout', '--quiet', '-b', 'unrelated');
    write(repo, 'u.txt', 'unrelated SECRET work\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'unrelated work');
    const stray = head(repo);
    git(repo, 'checkout', '--quiet', '-');

    // An anchor, an ancestor of an anchor.
    const tip = await t.broker.show(t.access(), { viewId: VIEW, commit: ticketTip });
    expect(tip.commit.subject).toBe('ticket step two');
    expect(tip.files.map((f) => f.path)).toEqual(['ticket2.txt']);
    expect(tip.content).toContain('+more ticket work');
    const ancestor = await t.broker.show(t.access(), { viewId: VIEW, commit: parent });
    expect(ancestor.commit.subject).toBe('ticket step one');
    const root = await t.broker.show(t.access(), { viewId: VIEW, commit: start });
    expect(root.commit.parents).toEqual([]);
    expect(root.files.map((f) => f.path).sort()).toEqual(['README.md', 'a.txt']);
    expect(root.content).toContain('+hello');

    // A commit that exists but no anchor reaches, one that does not exist, an abbreviation, a ref.
    for (const commit of [stray, 'f'.repeat(40), 'e'.repeat(64)]) {
      expect(await codeOf(t.broker.show(t.access(), { viewId: VIEW, commit }))).toBe(
        'commit_not_allowed',
      );
    }
    for (const commit of [stray.slice(0, 7), 'unrelated', 'HEAD', `${ticketTip}~1`]) {
      expect(await codeOf(t.broker.show(t.access(), { viewId: VIEW, commit }))).toBe(
        'invalid_input',
      );
    }
    // The refusal says the same thing for a real and an invented id.
    const messageOf = async (commit: string): Promise<string> => {
      try {
        await t.broker.show(t.access(), { viewId: VIEW, commit });
      } catch (error) {
        return error instanceof Error ? error.message : '';
      }
      return '';
    };
    const real = await messageOf(stray);
    expect(real).not.toBe('');
    expect(real).toBe(await messageOf('f'.repeat(40)));
    expect(real).not.toContain(stray);
  });

  it('shows a merge commit against its first parent only', async () => {
    const t = setup();
    const { repo } = await ticketed(t);
    git(repo, 'checkout', '--quiet', '-b', 'side', 'HEAD');
    write(repo, 'side.txt', 'side\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'side work');
    git(repo, 'checkout', '--quiet', 'ticket');
    git(repo, 'merge', '--quiet', '--no-ff', '-m', 'merge side', 'side');
    const merge = head(repo);
    git(repo, 'checkout', '--quiet', '-');
    t.record(repo, t.views.get(VIEW)?.workspace, { ticketTip: merge });

    const shown = await t.broker.show(t.access(), { viewId: VIEW, commit: merge });

    expect(shown.commit.parents).toHaveLength(2);
    expect(shown.files.map((f) => f.path)).toEqual(['side.txt']);
  });

  it('shows a file as it was at a commit: text, binary, large, a name with odd characters', async () => {
    const t = setup();
    const repo = makeRepo({
      'README.md': 'hello\n',
      'sp ace/ünï.txt': 'unicode name\n',
      '-dash.txt': 'dash\n',
      'bin.dat': 'x',
    });
    write(repo, 'bin.dat', Buffer.from([0, 1, 2, 0, 3]));
    write(repo, 'big.txt', 'x'.repeat(40) + '\n' + 'y'.repeat(100) + '\n'.repeat(1));
    write(repo, 'long.txt', `${'a long line of text\n'.repeat(3000)}`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '--quiet', '-m', 'files');
    const commit = head(repo);
    const ws = await t.manager.create(repo, RUN, AGENT, { projectId: A });
    t.record(repo, ws);

    const text = await t.broker.show(t.access(), {
      viewId: VIEW,
      commit,
      what: 'file',
      path: 'sp ace/ünï.txt',
    });
    expect(text).toMatchObject({
      content: 'unicode name\n',
      binary: false,
      truncated: false,
      size: 13,
    });
    const dash = await t.broker.show(t.access(), {
      viewId: VIEW,
      commit,
      what: 'file',
      path: '-dash.txt',
    });
    expect(dash.content).toBe('dash\n');
    const bin = await t.broker.show(t.access(), {
      viewId: VIEW,
      commit,
      what: 'file',
      path: 'bin.dat',
    });
    expect(bin).toMatchObject({ content: '', binary: true, size: 5 });
    const long = await t.broker.show(t.access(), {
      viewId: VIEW,
      commit,
      what: 'file',
      path: 'long.txt',
    });
    expect(long.truncated).toBe(true);
    expect(long.size).toBe(60_000);
    expect(Buffer.byteLength(long.content)).toBeLessThanOrEqual(32 * 1024);
    expect(long.content.length).toBeGreaterThan(0);

    for (const path of ['nope.txt', 'sp ace', 'README.md/x']) {
      expect(
        await codeOf(t.broker.show(t.access(), { viewId: VIEW, commit, what: 'file', path })),
      ).toBe('path_not_found');
    }
  });

  it('takes a flag-like path as a name, never as an option (nothing is written)', async () => {
    const t = setup();
    const { ticketTip } = await ticketed(t);
    const out = join(tempDir('acp-out-'), 'written');

    const log = await t.broker.log(t.access(), {
      viewId: VIEW,
      anchor: 'ticket-tip',
      path: `--output=${out}`,
    });
    const shown = await t.broker.show(t.access(), {
      viewId: VIEW,
      commit: ticketTip,
      path: `--output=${out}`,
    });
    const diff = await t.broker.diff(t.access(), {
      viewId: VIEW,
      comparison: 'ticket-vs-start',
      paths: [`--output=${out}`],
    });

    expect(log.entries).toEqual([]);
    expect(shown.files).toEqual([]);
    expect(diff.files).toEqual([]);
    expect(existsSync(out)).toBe(false);
  });
});

describe('git broker: what it logs', { timeout: GIT_TIMEOUT_MS }, () => {
  it('logs ids, the operation and counts, never a name, a content line or git’s own words', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'SECRET-FILE-NAME.txt', 'SECRET-FILE-CONTENT\n');
    write(ws.path, 'README.md', 'SECRET-EDIT\n');

    await t.broker.status(t.access(), { viewId: VIEW });
    await t.broker.diff(t.access(), { viewId: VIEW, comparison: 'workspace-vs-head' });
    await t.broker.log(t.access(), { viewId: VIEW, anchor: 'workspace-head' });
    await t.broker.show(t.access(), {
      viewId: VIEW,
      commit: ws.baseCommit,
      what: 'file',
      path: 'README.md',
    });
    // A refusal, a failure inside git, and a refused commit.
    await t.broker.status(t.access({ viewId: 'nope' }), { viewId: 'nope' }).catch(() => undefined);
    await t.broker
      .show(t.access(), { viewId: VIEW, commit: 'f'.repeat(40) })
      .catch(() => undefined);
    t.vm.failNext = true;
    await t.broker.status(t.access(), { viewId: VIEW }).catch(() => undefined);

    expect(t.logs.length).toBeGreaterThanOrEqual(7);
    const text = JSON.stringify(t.logs);
    for (const secret of [
      'SECRET-FILE-NAME',
      'SECRET-FILE-CONTENT',
      'SECRET-EDIT',
      'fatal:',
      'README.md',
      ws.path,
    ]) {
      expect(text).not.toContain(secret);
    }
    for (const line of t.logs) {
      expect(line.message).toMatch(/^git_broker\.(read|refused|failed)$/);
      for (const [key, value] of Object.entries(line.fields)) {
        expect([
          'op',
          'projectId',
          'runId',
          'callerAgentRunId',
          'viewId',
          'outcome',
          'items',
          'errorName',
          'errorCode',
        ]).toContain(key);
        expect(typeof value === 'string' || typeof value === 'number' || value === null).toBe(true);
      }
    }
    expect(t.logs.some((l) => l.fields.outcome === 'ok' && l.fields.items === 2)).toBe(true);
    expect(t.logs.some((l) => l.fields.outcome === 'view_not_found')).toBe(true);
    expect(t.logs.some((l) => l.fields.outcome === 'commit_not_allowed')).toBe(true);
    expect(t.logs.some((l) => l.message === 'git_broker.failed')).toBe(true);
  });

  it('answers a failure it did not expect with the generic sentence, not git’s words', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'a.txt', 'a\n');
    t.vm.failNext = true;

    const error = await t.broker
      .status(t.access(), { viewId: VIEW })
      .catch((e) => e as GitBrokerError);

    expect(error).toBeInstanceOf(GitBrokerError);
    expect((error as GitBrokerError).code).toBe('unavailable');
    expect((error as GitBrokerError).message).toBe('The repository could not be read now.');
  });
});

// Round 2 of the Codex review: what a repository's own configuration can still make git do.
describe(
  'git broker: nothing the repository configures runs or fetches',
  {
    timeout: GIT_TIMEOUT_MS,
  },
  () => {
    /** A script that writes `marker` when run with `--verify` (a signature check), else signs. */
    function fakeGpg(marker: string): string {
      const script = join(tempDir('acp-gpg-'), 'gpg.sh');
      writeFileSync(
        script,
        [
          '#!/bin/sh',
          `case "$*" in *--verify*) touch ${marker}; echo '[GNUPG:] GOODSIG 0 fake' ;; esac`,
          'case "$*" in *--verify*) exit 0 ;; esac',
          'cat >/dev/null',
          "echo '[GNUPG:] SIG_CREATED D 1 8 00 1 0 0 0 0' >&2",
          "echo '-----BEGIN PGP SIGNATURE-----'",
          "echo ''",
          "echo 'ZmFrZQ=='",
          "echo '-----END PGP SIGNATURE-----'",
          '',
        ].join('\n'),
      );
      chmodSync(script, 0o755);
      return script;
    }

    it('never asks the signature verifier on a log or a show, whatever log.showSignature says', async () => {
      const t = setup();
      const { repo, ws } = await vmTree(t);
      const marker = join(tempDir('acp-marker-'), 'verified');
      git(repo, 'config', 'gpg.program', fakeGpg(marker));
      git(repo, 'config', 'user.signingkey', 'FAKE');
      const signed = git(
        repo,
        'commit-tree',
        '-S',
        '-p',
        head(repo),
        '-m',
        'signed',
        head(repo, 'HEAD^{tree}'),
      ).trim();
      t.record(repo, ws, { ticketTip: signed });
      // Plain git does verify it, so the test can fail.
      git(repo, 'config', 'log.showSignature', 'true');
      git(repo, 'log', '-1', signed);
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);

      await t.broker.log(t.access(), { viewId: VIEW, anchor: 'ticket-tip' });
      await t.broker.show(t.access(), { viewId: VIEW, commit: signed });

      expect(existsSync(marker)).toBe(false);
    });

    it('never fetches a missing object of a partial clone: it answers unavailable', async () => {
      const t = setup();
      const origin = makeRepo({ 'README.md': 'hello\n' });
      git(origin, 'config', 'uploadpack.allowFilter', 'true');
      git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
      const clone = tempDir('acp-clone-');
      git(clone, 'clone', '--quiet', '--filter=blob:none', `file://${origin}`, '.');
      // A per-protocol setting beats `protocol.allow=never`: only the environment stops it.
      git(clone, 'config', 'protocol.file.allow', 'always');
      const ws = await t.manager.create(clone, RUN, AGENT, { projectId: A });
      // A later commit of the origin: its blob is not in the clone, which only knows where to ask.
      write(origin, 'late.txt', 'only in the origin\n');
      git(origin, 'add', '--all');
      git(origin, 'commit', '--quiet', '-m', 'late');
      git(clone, 'fetch', '--quiet', 'origin');
      const late = head(clone, 'origin/main');
      t.record(clone, ws, { ticketTip: late });
      const before = repoDigest(clone);

      const code = await codeOf(
        t.broker.show(t.access(), {
          viewId: VIEW,
          commit: late,
          what: 'file',
          path: 'late.txt',
        }),
      );
      const patch = await codeOf(t.broker.show(t.access(), { viewId: VIEW, commit: late })).catch(
        () => 'answered',
      );

      expect(['unavailable', 'path_not_found']).toContain(code);
      expect(['unavailable', 'answered']).toContain(patch);
      expect(repoDigest(clone)).toBe(before);
    });

    it('switches every configured filter driver off in the staging call, and forbids lazy fetches in every call', async () => {
      const t = setup();
      const { repo, ws } = await vmTree(t);
      git(repo, 'config', 'filter.lfs.clean', 'cat');
      git(repo, 'config', 'filter.lfs.process', 'cat');
      write(ws.path, 'a.txt', 'a\n');
      t.calls.length = 0;

      await t.broker.status(t.access(), { viewId: VIEW });

      const add = t.calls.find((c) => (c.args as string[]).includes('add'));
      expect(add?.args).toEqual(
        expect.arrayContaining([
          'filter.lfs.clean=',
          'filter.lfs.smudge=',
          'filter.lfs.process=',
          'filter.lfs.required=false',
        ]),
      );
      const brokerCalls = t.calls.filter((c) =>
        (c.args as string[]).includes('--literal-pathspecs'),
      );
      expect(brokerCalls.length).toBeGreaterThan(0);
      for (const call of brokerCalls) {
        expect((call.options as { env?: Record<string, string> }).env?.GIT_NO_LAZY_FETCH).toBe('1');
        expect(call.args).toEqual(
          expect.arrayContaining(['protocol.allow=never', 'log.showSignature=false']),
        );
      }
    });

    it('runs every git call of every tool with no lazy fetch and no transport allowed', async () => {
      const t = setup();
      const { ws } = await vmTree(t);
      write(ws.path, 'a.txt', 'a\n');
      t.calls.length = 0;

      await t.broker.status(t.access(), { viewId: VIEW });
      await t.broker.diff(t.access(), { viewId: VIEW, comparison: 'workspace-vs-head' });
      await t.broker.log(t.access(), { viewId: VIEW, anchor: 'workspace-head' });
      await t.broker.show(t.access(), { viewId: VIEW, commit: head(ws.path) });

      expect(t.calls.length).toBeGreaterThan(10);
      for (const call of t.calls) {
        const env = (call.options as { env?: Record<string, string> }).env;
        expect(env?.GIT_NO_LAZY_FETCH, (call.args as string[]).join(' ')).toBe('1');
        expect(env?.GIT_ALLOW_PROTOCOL, (call.args as string[]).join(' ')).toBe('');
        expect(call.args, (call.args as string[]).join(' ')).toContain('protocol.allow=never');
      }
    });

    it('refuses as unavailable, and fetches nothing, when the harness file of the base commit is a missing blob', async () => {
      const t = setup();
      const origin = makeRepo({ 'README.md': 'hello\n' });
      git(origin, 'config', 'uploadpack.allowFilter', 'true');
      git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
      const clone = tempDir('acp-clone-');
      git(clone, 'clone', '--quiet', '--filter=blob:none', `file://${origin}`, '.');
      git(clone, 'config', 'protocol.file.allow', 'always');
      const ws = await t.manager.create(clone, RUN, AGENT, { projectId: A });
      // A later commit declares setup outputs; its harness blob is not in the clone.
      write(
        origin,
        '.acp/harness.json',
        JSON.stringify({
          version: 1,
          setup: [{ id: 'i', name: 'I', argv: ['true'], timeoutSec: 5, outputs: ['deps'] }],
          checks: [{ id: 'c', name: 'C', argv: ['true'], timeoutSec: 5, required: true }],
        }),
      );
      git(origin, 'add', '--all');
      git(origin, 'commit', '--quiet', '-m', 'harness');
      git(clone, 'fetch', '--quiet', 'origin');
      const late = head(clone, 'origin/main');
      t.record(clone, { ...ws, baseCommit: late });
      const before = repoDigest(clone);

      expect(await codeOf(t.broker.status(t.access(), { viewId: VIEW }))).toBe('unavailable');
      expect(
        await codeOf(t.broker.diff(t.access(), { viewId: VIEW, comparison: 'workspace-vs-head' })),
      ).toBe('unavailable');

      expect(repoDigest(clone)).toBe(before);
    });

    it('puts --no-show-signature on both metadata reads', async () => {
      const t = setup();
      const { ws } = await vmTree(t);
      t.calls.length = 0;
      await t.broker.log(t.access(), { viewId: VIEW, anchor: 'workspace-head' });
      await t.broker.show(t.access(), { viewId: VIEW, commit: head(ws.path) });
      const logs = t.calls.filter((c) => (c.args as string[]).includes('log'));
      expect(logs).toHaveLength(2);
      for (const call of logs) expect(call.args).toContain('--no-show-signature');
    });

    it('keeps a tracked file under a folder the copy leaves out by name', async () => {
      const t = setup();
      const { ws } = await vmTree(t, {
        'README.md': 'hello\n',
        'pkg/.acp-attachments/kept.txt': 'tracked\n',
      });
      write(ws.path, 'new.txt', 'n\n');

      const status = await t.broker.status(t.access(), { viewId: VIEW });

      expect(status.files.map((f) => f.path)).toEqual(['new.txt']);
    });

    it('keeps a tracked file under a setup output as it is at head, and lists the output', async () => {
      const t = setup();
      const harness = JSON.stringify({
        version: 1,
        setup: [{ id: 'i', name: 'I', argv: ['true'], timeoutSec: 5, outputs: ['deps'] }],
        checks: [{ id: 'c', name: 'C', argv: ['true'], timeoutSec: 5, required: true }],
      });
      const { ws } = await vmTree(t, {
        'README.md': 'hello\n',
        '.acp/harness.json': harness,
        'deps/vendored.js': 'tracked\n',
      });
      write(ws.path, 'new.txt', 'n\n');

      const status = await t.broker.status(t.access(), { viewId: VIEW });
      const diff = await t.broker.diff(t.access(), {
        viewId: VIEW,
        comparison: 'workspace-vs-head',
      });

      expect(status.exclusions).toContain('deps');
      expect(status.files.map((f) => f.path)).toEqual(['new.txt']);
      expect(diff.files.map((f) => f.path)).toEqual(['new.txt']);
      expect(diff.patch).not.toContain('vendored.js');
    });
  },
);

describe('git broker: a required generation', { timeout: GIT_TIMEOUT_MS }, () => {
  it('refuses a tree read without a known generation, before any VM command, and reads commits', async () => {
    const t = setup();
    const { ws } = await vmTree(t);
    write(ws.path, 'a.txt', 'a\n');
    const since = sinceNow(t);
    const access = t.access({ generationRequired: true });

    expect(await codeOf(t.broker.status(access, { viewId: VIEW }))).toBe('generation_unknown');
    expect(
      await codeOf(t.broker.diff(access, { viewId: VIEW, comparison: 'workspace-vs-head' })),
    ).toBe('generation_unknown');
    expect(since.commands()).toEqual([]);
    expect(since.starts()).toBe(0);
    // Commits need none.
    const log = await t.broker.log(access, { viewId: VIEW, anchor: 'workspace-head' });
    expect(log.entries.length).toBeGreaterThan(0);
    // With a generation (the emulated VM's is 1) the same request is answered.
    const ok = await t.broker.status({ ...access, vmGeneration: 1 }, { viewId: VIEW });
    expect(ok.files.map((f) => f.path)).toEqual(['a.txt']);
    // Without the requirement the PR 1 behaviour holds.
    expect((await t.broker.status(t.access(), { viewId: VIEW })).files).toHaveLength(1);
  });
});
