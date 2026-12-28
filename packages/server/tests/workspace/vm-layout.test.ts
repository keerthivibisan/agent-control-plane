// ADR-0043 (proposed): the agent folders of a project with a VM live in its VM folder,
// `<dataDir>/projects/<projectId>/`. Real throwaway git repositories; names and files are synthetic.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createReviewCheckouts } from '../../src/control/review-checkouts.js';
import {
  SAFE_GIT_CONFIG,
  WorkspaceError,
  createWorkspaceManager,
  type Workspace,
  type WorkspaceErrorCode,
} from '../../src/workspace/index.js';
import { git, head, makeRepo, spyingGit, tempDir, write } from './helpers.js';
import { emulatedVm } from './vm-reach.js';

/** Real git in temp repos; slow on a loaded machine, so more than the 5 s default. */
const GIT_TIMEOUT_MS = 30_000;
const RUN = '3f1c2a9e-0b4d-4c55-9b0e-5a7d2f1e8c01';
const RUN2 = '5a2d3b0f-1c5e-4d66-8c1f-6b8e3a2f9d02';
const AGENT = 'b7e4d2a1-6c3f-4e8a-9d10-2f5b7c9e0a12';
const A = 'proj-a';
const B = 'proj-b';

/**
 * ADR-0043 §6: the host removes nothing in a VM folder itself, so emptied run folders stay; what
 * counts is that no file, link or checkout is left below `dir`.
 */
function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name));
}

function setup() {
  const dataDir = tempDir('acp-vm-data-');
  const spy = spyingGit();
  /** The VM workspace the database records, by project. A project not in it has no VM. */
  const recorded = new Map<string, string>();
  const projectRootOf = (id: string) => recorded.get(id);
  /** The owner's checkout by project: start-up cleanup asks its repository about a VM folder. */
  const owners = new Map<string, string>();
  const ownerRootOf = (id: string) => owners.get(id);
  // ADR-0043 §6: the VM side of each VM folder, emulated (running unless a test stops it).
  const vm = emulatedVm(projectRootOf);
  const manager = createWorkspaceManager({
    dataDir,
    git: spy.git,
    projectRootOf,
    ownerRootOf,
    vmReach: vm,
  });
  const reviews = createReviewCheckouts({
    dataDir,
    git: spy.git,
    projectRootOf,
    ownerRootOf,
    vmReach: vm,
  });
  /** Makes a project's VM folder the way the VM service does. */
  const addVm = (id: string): string => {
    const folder = join(dataDir, 'projects', id);
    mkdirSync(folder, { recursive: true });
    recorded.set(id, folder);
    return folder;
  };
  return { dataDir, manager, reviews, calls: spy.calls, recorded, addVm, owners, vm };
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

/** A new commit on the repository's checked-out branch. */
function commitFile(repo: string, name: string): string {
  write(repo, name, `${name}\n`);
  git(repo, 'add', '--all');
  git(repo, 'commit', '--quiet', '-m', name);
  return head(repo);
}

describe('layout per project (ADR-0043)', { timeout: GIT_TIMEOUT_MS }, () => {
  it('puts a VM project’s worktrees, ticket checkouts and review checkouts in its VM folder', async () => {
    const { manager, reviews, addVm } = setup();
    const folder = addVm(A);
    const repo = makeRepo({ 'apps/web/index.ts': 'export {};\n' });
    const commit = head(repo);

    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    const tip = await manager.checkoutCommit(join(repo, 'apps', 'web'), RUN, commit, {
      projectId: A,
    });
    const review = await reviews.create(repo, RUN, AGENT, commit, A);

    expect(ws.path).toBe(join(folder, 'worktrees', RUN, AGENT));
    expect(ws.projectId).toBe(A);
    expect(git(ws.path, 'symbolic-ref', '--short', 'HEAD').trim()).toBe(ws.branch);
    expect(tip.path.startsWith(join(folder, 'ticket-checkouts', RUN) + '/')).toBe(true);
    expect(tip.cwd).toBe(join(tip.path, 'apps', 'web'));
    expect(git(tip.path, 'rev-parse', 'HEAD').trim()).toBe(commit);
    expect(review.path).toBe(join(folder, 'review-checkouts', RUN, AGENT));
    expect(git(review.path, 'rev-parse', 'HEAD').trim()).toBe(commit);

    // The whole life cycle works there: changes, discard, remove.
    write(ws.path, 'new.txt', 'x\n');
    expect((await manager.changes(ws)).files.map((f) => f.path)).toContain('new.txt');
    await manager.discard(ws);
    await manager.removeCheckout(tip);
    await reviews.remove(review);
    expect(existsSync(ws.path)).toBe(false);
    expect(existsSync(tip.path)).toBe(false);
    expect(existsSync(review.path)).toBe(false);
    // The run folders go with their last checkout; the kind folders stay.
    expect(filesIn(join(folder, 'worktrees'))).toEqual([]);
    expect(filesIn(join(folder, 'ticket-checkouts'))).toEqual([]);
    expect(filesIn(join(folder, 'review-checkouts'))).toEqual([]);
  });

  it('leaves a project without a VM exactly where it was, with or without a project id', async () => {
    const { dataDir, manager, reviews, addVm } = setup();
    addVm(A);
    const repo = makeRepo();
    const commit = head(repo);

    const plain = await manager.create(repo, RUN, AGENT);
    const named = await manager.create(repo, RUN, 'a2', { projectId: 'no-vm-project' });
    const tip = await manager.checkoutCommit(repo, RUN, commit, { projectId: 'no-vm-project' });
    const review = await reviews.create(repo, RUN, AGENT, commit, 'no-vm-project');

    expect(plain.path).toBe(join(dataDir, 'worktrees', RUN, AGENT));
    expect(named.path).toBe(join(dataDir, 'worktrees', RUN, 'a2'));
    // The record is as before: no project id is added for a legacy worktree.
    expect(Object.keys(named).sort()).toEqual(Object.keys(plain).sort());
    expect('projectId' in named).toBe(false);
    expect(tip.path.startsWith(join(dataDir, 'ticket-checkouts', RUN) + '/')).toBe(true);
    expect(review.path).toBe(join(dataDir, 'review-checkouts', RUN, AGENT));
    // Nothing was made in any VM folder.
    expect(readdirSync(join(dataDir, 'projects', A))).toEqual([]);
  });

  it('refuses to put a worktree in a VM folder that does not exist', async () => {
    const { dataDir, manager, recorded } = setup();
    recorded.set(A, join(dataDir, 'projects', A));
    const repo = makeRepo();
    expect(await codeOf(manager.create(repo, RUN, AGENT, { projectId: A }))).toBe(
      'invalid-workspace',
    );
    expect(existsSync(join(dataDir, 'projects'))).toBe(false);
  });
});

describe('validate accepts exactly the two layouts', { timeout: GIT_TIMEOUT_MS }, () => {
  it('accepts the legacy and the VM layout, also for a record that names its project', async () => {
    const { manager, addVm } = setup();
    addVm(A);
    const repo = makeRepo();
    const legacy = await manager.create(repo, RUN, AGENT);
    const vm = await manager.create(repo, RUN, 'a2', { projectId: A });

    // A worktree made before the project got a VM stays valid, with or without its project id.
    await manager.changes({ ...legacy, projectId: A });
    await manager.changes(legacy);
    await manager.changes(vm);
  });

  it('refuses a VM path for another project, for no project, or without a VM', async () => {
    const { dataDir, manager, addVm, recorded } = setup();
    addVm(A);
    addVm(B);
    const repo = makeRepo();
    const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
    const refused = (w: Workspace) => codeOf(manager.changes(w));

    // Names the other project (a crossed record).
    expect(await refused({ ...ws, projectId: B })).toBe('invalid-workspace');
    // Names no project: the path alone does not say whose it is.
    const { projectId: _omitted, ...bare } = ws;
    expect(await refused(bare)).toBe('invalid-workspace');
    // A path in B's folder that A's record claims.
    expect(
      await refused({ ...ws, path: join(dataDir, 'projects', B, 'worktrees', RUN, AGENT) }),
    ).toBe('invalid-workspace');
    // Not the layout `create` makes: wrong kind folder, wrong run, a parent folder.
    for (const path of [
      join(dataDir, 'projects', A, 'ticket-checkouts', RUN, AGENT),
      join(dataDir, 'projects', A, 'worktrees', RUN2, AGENT),
      join(dataDir, 'projects', A, 'worktrees', RUN),
      join(dataDir, 'projects', A),
      join(dataDir, 'projects'),
    ]) {
      expect(await refused({ ...ws, path, cwd: path })).toBe('invalid-workspace');
    }
    // A project that has no VM (any more) has no VM folder to trust.
    recorded.delete(A);
    expect(await refused(ws)).toBe('invalid-workspace');
    expect(await codeOf(manager.discard(ws))).toBe('invalid-workspace');
    expect(existsSync(ws.path)).toBe(true);
  });
});

describe('links in a VM folder are never followed', { timeout: GIT_TIMEOUT_MS }, () => {
  it('refuses a project folder that is a link, or whose recorded path is not its real one', async () => {
    const { dataDir, manager, recorded } = setup();
    const outside = tempDir('acp-vm-outside-');
    mkdirSync(join(dataDir, 'projects'), { recursive: true });
    symlinkSync(outside, join(dataDir, 'projects', A));
    recorded.set(A, join(dataDir, 'projects', A));
    const repo = makeRepo();

    expect(await codeOf(manager.create(repo, RUN, AGENT, { projectId: A }))).toBe(
      'invalid-workspace',
    );
    expect(readdirSync(outside)).toEqual([]);

    // A real folder, but the database records another path for it.
    mkdirSync(join(dataDir, 'projects', B));
    recorded.set(B, outside);
    expect(await codeOf(manager.create(repo, RUN, AGENT, { projectId: B }))).toBe(
      'invalid-workspace',
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it('refuses a projects folder that is a link', async () => {
    const { dataDir, manager, recorded } = setup();
    const elsewhere = tempDir('acp-vm-elsewhere-');
    mkdirSync(join(elsewhere, A));
    symlinkSync(elsewhere, join(dataDir, 'projects'));
    recorded.set(A, join(dataDir, 'projects', A));
    const repo = makeRepo();
    expect(await codeOf(manager.create(repo, RUN, AGENT, { projectId: A }))).toBe(
      'invalid-workspace',
    );
    expect(readdirSync(join(elsewhere, A))).toEqual([]);
  });

  // ADR-0043 §6: the host never follows such a link; the folder is made inside the VM, where only
  // the workspace is mounted, so the link cannot lead to the host (emulated: nothing outside).
  it.each(['worktrees', 'ticket-checkouts', 'review-checkouts', 'read'])(
    'never writes through a %s folder that an agent replaced with a link',
    async (kind) => {
      const { manager, reviews, addVm } = setup();
      const folder = addVm(A);
      const outside = tempDir('acp-vm-outside-');
      symlinkSync(outside, join(folder, kind));
      const repo = makeRepo();
      const commit = head(repo);

      const attempts = {
        worktrees: () => manager.create(repo, RUN, AGENT, { projectId: A }),
        'ticket-checkouts': () => manager.checkoutCommit(repo, RUN, commit, { projectId: A }),
        'review-checkouts': () => reviews.create(repo, RUN, AGENT, commit, A),
        read: () => manager.readCheckout({ projectId: A, projectRoot: repo, runId: RUN, commit }),
      } as const;
      await attempts[kind as keyof typeof attempts]().catch(() => undefined);
      expect(readdirSync(outside)).toEqual([]);
    },
  );

  it('never writes through a run folder that an agent replaced with a link', async () => {
    const { manager, reviews, addVm } = setup();
    const folder = addVm(A);
    const outside = tempDir('acp-vm-outside-');
    const repo = makeRepo();
    const commit = head(repo);
    for (const kind of ['worktrees', 'ticket-checkouts', 'review-checkouts']) {
      mkdirSync(join(folder, kind));
      symlinkSync(outside, join(folder, kind, RUN));
    }

    await manager.create(repo, RUN, AGENT, { projectId: A }).catch(() => undefined);
    await manager.checkoutCommit(repo, RUN, commit, { projectId: A }).catch(() => undefined);
    await reviews.create(repo, RUN, AGENT, commit, A).catch(() => undefined);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe('start-up cleanup covers both layouts', { timeout: GIT_TIMEOUT_MS }, () => {
  it('cleanupOrphans keeps what is active and removes the rest, in both layouts', async () => {
    const { dataDir, manager, addVm, owners } = setup();
    const folder = addVm(A);
    const repo = makeRepo();
    owners.set(A, repo);
    const keptLegacy = await manager.create(repo, RUN, AGENT);
    const orphanLegacy = await manager.create(repo, RUN, 'orphan-legacy');
    const keptVm = await manager.create(repo, RUN2, AGENT, { projectId: A });
    const orphanVm = await manager.create(repo, RUN2, 'orphan-vm', { projectId: A });
    // Entries this manager would not have made are left alone, in either folder.
    mkdirSync(join(folder, 'worktrees', '.not-ours', 'x'), { recursive: true });
    write(join(folder, 'worktrees'), 'README.txt', 'not a run\n');

    const result = await manager.cleanupOrphans([
      { runId: RUN, agentId: AGENT },
      { runId: RUN2, agentId: AGENT },
    ]);

    expect(result.kept).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.removed).toEqual(
      expect.arrayContaining([
        { runId: RUN, agentId: 'orphan-legacy' },
        { runId: RUN2, agentId: 'orphan-vm' },
      ]),
    );
    expect(result.removed).toHaveLength(2);
    expect(existsSync(keptLegacy.path)).toBe(true);
    expect(existsSync(keptVm.path)).toBe(true);
    expect(existsSync(orphanLegacy.path)).toBe(false);
    expect(existsSync(orphanVm.path)).toBe(false);
    expect(readdirSync(join(folder, 'worktrees')).sort()).toEqual(
      ['.not-ours', RUN2, 'README.txt'].sort(),
    );
    // Both orphans' branches went with them; the kept ones' stay.
    expect(
      git(repo, 'branch', '--list', '--format=%(refname:short)', 'acp/*').trim().split('\n').sort(),
    ).toEqual([keptLegacy.branch, keptVm.branch].sort());
    expect(readdirSync(join(dataDir, 'worktrees'))).toEqual([RUN]);
  });

  it('cleanupOrphans removes a deleted run’s VM worktree with the file system only (ADR-0036)', async () => {
    const { manager, addVm, calls, owners } = setup();
    addVm(A);
    const repo = makeRepo();
    owners.set(A, repo);
    const gone = await manager.create(repo, RUN, AGENT, { projectId: A });
    const ended = await manager.create(repo, RUN2, AGENT, { projectId: A });
    const before = calls.length;

    const result = await manager.cleanupOrphans([], (runId) => runId !== RUN);

    expect(result.removed).toHaveLength(2);
    expect(existsSync(gone.path)).toBe(false);
    expect(existsSync(ended.path)).toBe(false);
    const branches = git(repo, 'branch', '--list', '--format=%(refname:short)', 'acp/*').trim();
    expect(branches).toBe(gone.branch);
    for (const call of calls.slice(before)) {
      expect(call.options.cwd).not.toBe(gone.path);
      expect(call.args).not.toContain(gone.path);
    }
  });

  it('never follows a link, not for a run folder, an agent folder or a kind folder', async () => {
    const { manager, addVm } = setup();
    const folder = addVm(A);
    const outside = tempDir('acp-vm-outside-');
    mkdirSync(join(outside, 'agent'));
    write(outside, 'agent/keep.txt', 'keep\n');
    // Planted by an agent in the VM: a run folder, an agent folder and a whole kind folder.
    mkdirSync(join(folder, 'worktrees', RUN), { recursive: true });
    symlinkSync(join(outside, 'agent'), join(folder, 'worktrees', RUN, 'link-agent'));
    symlinkSync(outside, join(folder, 'worktrees', RUN2));
    symlinkSync(outside, join(folder, 'ticket-checkouts'));
    symlinkSync(outside, join(folder, 'read'));

    const result = await manager.cleanupOrphans([]);
    expect(await manager.cleanupCheckouts()).toBe(0);
    expect(await manager.cleanupReadCheckouts()).toBe(0);

    expect(result.removed).toEqual([]);
    expect(readFileSync(join(outside, 'agent', 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(readdirSync(outside)).toEqual(['agent']);
    expect(existsSync(join(folder, 'worktrees', RUN, 'link-agent'))).toBe(true);
  });

  it('cleanupCheckouts removes ticket checkouts in both layouts; a deleted run’s by file system only', async () => {
    const { dataDir, manager, addVm, calls, owners } = setup();
    const folder = addVm(A);
    const repo = makeRepo();
    owners.set(A, repo);
    const commit = head(repo);
    const legacy = await manager.checkoutCommit(repo, RUN, commit);
    const inVm = await manager.checkoutCommit(repo, RUN, commit, { projectId: A });
    const deleted = await manager.checkoutCommit(repo, RUN2, commit, { projectId: A });

    const before = calls.length;
    expect(await manager.cleanupCheckouts((runId) => runId !== RUN2)).toBe(3);

    for (const co of [legacy, inVm, deleted]) expect(existsSync(co.path)).toBe(false);
    expect(readdirSync(join(dataDir, 'ticket-checkouts'))).toEqual([]);
    expect(filesIn(join(folder, 'ticket-checkouts'))).toEqual([]);
    for (const call of calls.slice(before)) expect(call.args).not.toContain(deleted.path);
    // The registrations of the two with git are gone; the deleted run's file-system-only one is not.
    const registered = git(repo, 'worktree', 'list', '--porcelain');
    expect(registered).not.toContain(legacy.path);
    expect(registered).not.toContain(inVm.path);
  });

  it('removes review checkouts in both layouts, a deleted run’s without git', async () => {
    const { dataDir, reviews, addVm, calls } = setup();
    const folder = addVm(A);
    const repo = makeRepo();
    const commit = head(repo);
    const legacy = await reviews.create(repo, RUN, AGENT, commit);
    const inVm = await reviews.create(repo, RUN, 'a2', commit, A);
    const deleted = await reviews.create(repo, RUN2, AGENT, commit, A);

    const before = calls.length;
    expect(await reviews.cleanupOrphans((runId) => runId !== RUN2)).toBe(3);

    for (const co of [legacy, inVm, deleted]) expect(existsSync(co.path)).toBe(false);
    expect(readdirSync(join(dataDir, 'review-checkouts'))).toEqual([]);
    expect(filesIn(join(folder, 'review-checkouts'))).toEqual([]);
    for (const call of calls.slice(before)) expect(call.args).not.toContain(deleted.path);
  });
});

describe('read checkouts', { timeout: GIT_TIMEOUT_MS }, () => {
  it('creates a detached checkout at the commit, and a refresh moves it to a new commit', async () => {
    const { manager, addVm } = setup();
    const folder = addVm(A);
    const repo = makeRepo({ 'apps/web/index.ts': 'v1\n' });
    const first = head(repo);
    const input = { projectId: A, projectRoot: join(repo, 'apps', 'web'), runId: RUN };

    const co = await manager.readCheckout({ ...input, commit: first });

    expect(co.path).toBe(join(folder, 'read', RUN));
    expect(co.name).toBe(RUN);
    expect(co.repoRoot).toBe(repo);
    expect(co.cwd).toBe(join(co.path, 'apps', 'web'));
    expect(co.commit).toBe(first);
    expect(git(co.path, 'rev-parse', 'HEAD').trim()).toBe(first);
    // Detached: no branch was made, and the owner's checkout is untouched.
    expect(() => git(co.path, 'symbolic-ref', '--quiet', 'HEAD')).toThrow();
    expect(git(repo, 'branch', '--list', '--format=%(refname:short)').trim()).toBe('main');
    expect(git(repo, 'status', '--porcelain')).toBe('');

    const second = commitFile(repo, 'later.txt');
    // An edit made in the checkout does not survive a refresh.
    write(co.path, 'scratch.txt', 'edit\n');
    const moved = await manager.readCheckout({ ...input, commit: second });

    expect(moved.path).toBe(co.path);
    expect(moved.commit).toBe(second);
    expect(git(moved.path, 'rev-parse', 'HEAD').trim()).toBe(second);
    expect(readFileSync(join(moved.path, 'later.txt'), 'utf8')).toBe('later.txt\n');
    expect(existsSync(join(moved.path, 'scratch.txt'))).toBe(false);
    // One registration, not two.
    const listed = git(repo, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((l) => l === `worktree ${co.path}`);
    expect(listed).toHaveLength(1);
  });

  it('drops a checkout, and dropping twice or a missing one is fine', async () => {
    const { manager, addVm } = setup();
    const folder = addVm(A);
    const repo = makeRepo();
    const input = { projectId: A, projectRoot: repo, runId: RUN };
    const co = await manager.readCheckout({ ...input, commit: head(repo) });

    await manager.dropReadCheckout(input);
    await manager.dropReadCheckout(input);
    await manager.dropReadCheckout({ ...input, runId: RUN2 });

    expect(existsSync(co.path)).toBe(false);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(co.path);
    expect(filesIn(join(folder, 'read'))).toEqual([]);
    // A project without a VM has nothing to drop.
    await manager.dropReadCheckout({ ...input, projectId: 'no-vm-project' });
  });

  it('cleans up the checkouts of runs that no longer exist, and always the assistant’s', async () => {
    const { manager, addVm, calls, owners } = setup();
    const folder = addVm(A);
    const repo = makeRepo();
    owners.set(A, repo);
    const commit = head(repo);
    const base = { projectId: A, projectRoot: repo, commit };
    const live = await manager.readCheckout({ ...base, runId: RUN });
    const deleted = await manager.readCheckout({ ...base, runId: RUN2 });
    const assistant = await manager.assistantCheckout(base);

    const before = calls.length;
    expect(await manager.cleanupReadCheckouts((runId) => runId === RUN)).toBe(2);

    expect(existsSync(live.path)).toBe(true);
    expect(existsSync(deleted.path)).toBe(false);
    expect(existsSync(assistant.path)).toBe(false);
    // The deleted run's checkout (ADR-0036) went with the file system only.
    for (const call of calls.slice(before)) expect(call.args).not.toContain(deleted.path);
    expect(readdirSync(join(folder, 'read'))).toEqual([RUN]);

    // Without a run list nothing is known to be needed: every one goes, with git.
    expect(await manager.cleanupReadCheckouts()).toBe(1);
    expect(filesIn(join(folder, 'read'))).toEqual([]);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(join(folder, 'read'));
  });

  it('makes the assistant’s checkout at read/assistant and moves it to a new commit', async () => {
    const { manager, addVm } = setup();
    const folder = addVm(A);
    const repo = makeRepo();
    const first = head(repo);

    const co = await manager.assistantCheckout({ projectId: A, projectRoot: repo, commit: first });
    expect(co.path).toBe(join(folder, 'read', 'assistant'));
    expect(co.name).toBe('assistant');
    expect(git(co.path, 'rev-parse', 'HEAD').trim()).toBe(first);

    const second = commitFile(repo, 'next.txt');
    const moved = await manager.assistantCheckout({
      projectId: A,
      projectRoot: repo,
      commit: second,
    });
    expect(moved.path).toBe(co.path);
    expect(git(moved.path, 'rev-parse', 'HEAD').trim()).toBe(second);
  });

  it('replaces a link an agent planted where the checkout goes, without touching its target', async () => {
    const { manager, addVm } = setup();
    const folder = addVm(A);
    const outside = tempDir('acp-vm-outside-');
    write(outside, 'precious.txt', 'keep\n');
    mkdirSync(join(folder, 'read'));
    symlinkSync(outside, join(folder, 'read', 'assistant'));
    const repo = makeRepo();

    const co = await manager.assistantCheckout({
      projectId: A,
      projectRoot: repo,
      commit: head(repo),
    });

    expect(readFileSync(join(outside, 'precious.txt'), 'utf8')).toBe('keep\n');
    expect(readdirSync(outside)).toEqual(['precious.txt']);
    expect(existsSync(join(co.path, 'README.md'))).toBe(true);
  });

  it('is for a project with a VM only, and takes safe ids and full commits', async () => {
    const { dataDir, manager, addVm } = setup();
    addVm(A);
    const repo = makeRepo();
    const commit = head(repo);
    const base = { projectId: A, projectRoot: repo, commit };

    expect(
      await codeOf(manager.readCheckout({ ...base, projectId: 'no-vm-project', runId: RUN })),
    ).toBe('invalid-workspace');
    expect(await codeOf(manager.assistantCheckout({ ...base, projectId: 'no-vm-project' }))).toBe(
      'invalid-workspace',
    );
    expect(existsSync(join(dataDir, 'projects', 'no-vm-project'))).toBe(false);
    // `assistant` is the assistant's name, never a run's.
    expect(await codeOf(manager.readCheckout({ ...base, runId: 'assistant' }))).toBe('invalid-id');
    for (const runId of ['..', 'a/b', '', '-rf']) {
      expect(await codeOf(manager.readCheckout({ ...base, runId }))).toBe('invalid-id');
    }
    expect(await codeOf(manager.readCheckout({ ...base, runId: RUN, commit: 'main' }))).toBe(
      'invalid-ticket-branch',
    );
    expect(
      await codeOf(manager.readCheckout({ ...base, runId: RUN, commit: 'f'.repeat(40) })),
    ).toBe('git-failed');
    expect(existsSync(join(dataDir, 'projects', A, 'read', RUN))).toBe(false);
  });

  it('runs git with hooks off, as an argument array, one repository operation at a time', async () => {
    const { manager, addVm, calls } = setup();
    addVm(A);
    const repo = makeRepo();
    const commit = head(repo);
    const before = calls.length;

    // Several at once in one repository: serialized, so none collides on git's own locks.
    const runs = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
    const made = await Promise.all(
      runs.map((runId) => manager.readCheckout({ projectId: A, projectRoot: repo, runId, commit })),
    );
    for (const co of made) expect(existsSync(join(co.path, 'README.md'))).toBe(true);

    const adds = calls.slice(before).filter((c) => (c.args as string[]).includes('worktree'));
    expect(adds.length).toBeGreaterThan(0);
    for (const call of calls.slice(before)) {
      expect(call.file).toBe('git');
      expect((call.args as string[]).slice(0, SAFE_GIT_CONFIG.length)).toEqual([
        ...SAFE_GIT_CONFIG,
      ]);
    }
    // The repository has one registration per run, and the main checkout.
    const registered = git(repo, 'worktree', 'list', '--porcelain')
      .split('\n')
      .filter((l) => l.startsWith('worktree '));
    expect(registered).toHaveLength(runs.length + 1);
  });
});

describe('run folders inside the VM folder (phase 2b)', { timeout: GIT_TIMEOUT_MS }, () => {
  it('names <vm folder>/runs/<run>/<segments> without making it on the host; the VM makes and removes it', async () => {
    const { manager, addVm, vm } = setup();
    const folder = addVm(A);
    const made = await manager.vmRunFolder(A, RUN, ['attachments', AGENT]);
    expect(made?.path).toBe(join(folder, 'runs', RUN, 'attachments', AGENT));
    // ADR-0043 §6: a path only; the host made nothing there.
    expect(existsSync(join(folder, 'runs'))).toBe(false);
    const staged = join(await (made?.stage() ?? Promise.reject(new Error('no placer'))), 'x');
    mkdirSync(staged);
    writeFileSync(join(staged, 'a.txt'), 'x');
    const placed = await made?.place(staged, made.path, 'copies');
    expect(readFileSync(join(placed ?? '', 'a.txt'), 'utf8')).toBe('x');
    expect(vm.commands.at(-1)?.slice(-3)).toEqual(['acp-place', made?.path, placed]);
    // A second run's folder is not touched.
    mkdirSync(join(folder, 'runs', RUN2));
    await manager.removeVmRunFolder(A, RUN);
    expect(vm.commands.at(-1)?.slice(-2)).toEqual(['acp-remove', join(folder, 'runs', RUN)]);
    expect(existsSync(join(folder, 'runs', RUN))).toBe(false);
    expect(existsSync(join(folder, 'runs', RUN2))).toBe(true);
    // Removing twice is fine.
    await manager.removeVmRunFolder(A, RUN);
  });

  it('is for a project with a VM only: no folder, nothing made, nothing removed', async () => {
    const { manager, dataDir } = setup();
    expect(await manager.vmRunFolder(B, RUN)).toBeUndefined();
    await manager.removeVmRunFolder(B, RUN);
    expect(existsSync(join(dataDir, 'projects'))).toBe(false);
  });

  it('takes safe ids only', async () => {
    const { manager, addVm } = setup();
    addVm(A);
    await expect(manager.vmRunFolder(A, '../escape')).rejects.toThrow();
    await expect(manager.removeVmRunFolder(A, '../escape')).rejects.toThrow();
  });

  it('never follows a link an agent planted as a run folder: it is removed in the VM, itself', async () => {
    const { manager, addVm, vm } = setup();
    const folder = addVm(A);
    const outside = tempDir('acp-vm-outside-');
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    mkdirSync(join(folder, 'runs'));
    symlinkSync(outside, join(folder, 'runs', RUN));
    await manager.removeVmRunFolder(A, RUN);
    expect(vm.commands.at(-1)?.slice(-2)).toEqual(['acp-remove', join(folder, 'runs', RUN)]);
    expect(existsSync(join(folder, 'runs', RUN))).toBe(false);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('clears every run folder of every VM project at start, and leaves links, files and other folders', async () => {
    const { manager, addVm } = setup();
    const a = addVm(A);
    const b = addVm(B);
    mkdirSync(join(a, 'runs', RUN, 'attachments'), { recursive: true });
    mkdirSync(join(b, 'runs', RUN2), { recursive: true });
    mkdirSync(join(a, 'worktrees', RUN), { recursive: true });
    const outside = tempDir('acp-vm-outside-');
    symlinkSync(outside, join(b, 'runs', 'not-a-run-link'));
    writeFileSync(join(b, 'runs', 'file.txt'), 'x');
    expect(await manager.cleanupVmRunFolders()).toBe(2);
    expect(existsSync(join(a, 'runs', RUN))).toBe(false);
    expect(existsSync(join(b, 'runs', RUN2))).toBe(false);
    expect(existsSync(join(a, 'worktrees', RUN))).toBe(true);
    expect(lstatSync(join(b, 'runs', 'not-a-run-link')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(b, 'runs', 'file.txt'))).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
    expect(await manager.cleanupVmRunFolders()).toBe(0);
  });
});
