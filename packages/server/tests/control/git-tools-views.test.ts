// ADR-0043 (git broker PR 2): each role's view, from the host's records. Real temporary
// repositories and the real broker; the run's records are plain objects.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EngineAgent } from '@acp/orchestrator';
import {
  createGitTools,
  createViewLookups,
  type GitToolsRun,
} from '../../src/control/git-tools.js';
import {
  createGitBroker,
  createWorkspaceManager,
  type Workspace,
} from '../../src/workspace/index.js';
import { git, head, makeRepo, spyingGit, tempDir, write } from '../workspace/helpers.js';
import { emulatedVm } from '../workspace/vm-reach.js';
import { mkdirSync } from 'node:fs';

const RUN = 'run-1';
const P = 'proj-a';
const LEAD = 'lead-1';
const HELPER = 'helper-1';
const OTHER = 'helper-2';
const TESTER = 'tester-1';
const REVIEWER = 'reviewer-1';
const TIMEOUT = 60_000;

const agent = (id: string, kind: EngineAgent['kind'], extra: Partial<EngineAgent> = {}) =>
  ({ id, kind, runId: RUN, ...extra }) as unknown as EngineAgent;

async function setup() {
  const dataDir = tempDir('acp-views-data-');
  const folder = join(dataDir, 'projects', P);
  mkdirSync(folder, { recursive: true });
  const spy = spyingGit();
  const projectRootOf = (id: string) => (id === P ? folder : undefined);
  const manager = createWorkspaceManager({
    dataDir,
    git: spy.git,
    projectRootOf,
    vmReach: emulatedVm(projectRootOf),
  });
  const repo = makeRepo({ 'README.md': 'base\n' });
  const base = head(repo);
  // The ticket branch: one commit on top of the base.
  git(repo, 'branch', 'acp/ticket/one');
  git(repo, 'checkout', '--quiet', 'acp/ticket/one');
  write(repo, 'ticket.txt', 'ticket work\n');
  git(repo, 'add', '--all');
  git(repo, 'commit', '--quiet', '-m', 'Synthetic: ticket work');
  const tip = head(repo);
  git(repo, 'checkout', '--quiet', '-');
  const wsOf = async (id: string): Promise<Workspace> =>
    manager.create(repo, RUN, id, { projectId: P });
  const workspaces = new Map<string, Workspace>();
  workspaces.set(HELPER, await wsOf(HELPER));
  workspaces.set(OTHER, await wsOf(OTHER));
  workspaces.set(TESTER, await wsOf(TESTER));
  const agents = [
    agent(LEAD, 'lead'),
    agent(HELPER, 'worker'),
    agent(OTHER, 'worker'),
    agent(REVIEWER, 'reviewer', { reviewsAgentRunId: HELPER }),
    agent('final', 'reviewer'),
    agent(TESTER, 'tester'),
  ];
  const run: GitToolsRun = { runId: RUN, projectId: P, agents, workspaces };
  const row = {
    projectRoot: repo,
    branch: 'acp/ticket/one',
    baseBranch: 'main',
    baseCommit: base,
  };
  const tools = createGitTools({
    createBroker: (views) =>
      createGitBroker({ dataDir, git: spy.git, manager, views, now: () => new Date(0) }),
    runOf: (id) => (id === RUN ? run : undefined),
    ticketBranchOf: () => row,
    lookups: createViewLookups(spy.git),
  });
  const hold = { runId: RUN, projectId: P, generation: 1 };
  const call = (who: string, name: string, input: unknown = {}) =>
    tools.reply(RUN, who, hold, name, input);
  return { repo, base, tip, workspaces, tools, hold, call, run, row };
}

describe('views by role (ADR-0043)', { timeout: TIMEOUT }, () => {
  it('the lead reads the ticket branch and its helpers’ commits, and no tree', async () => {
    const s = await setup();
    const helperWs = s.workspaces.get(HELPER) as Workspace;
    write(helperWs.path, 'h.txt', 'helper file\n');
    git(helperWs.path, 'add', '--all');
    git(helperWs.path, 'commit', '--quiet', '-m', 'Synthetic: helper commit');
    const helperCommit = head(helperWs.path);

    const log = await s.call(LEAD, 'git_log', { anchor: 'ticket-tip' });
    expect(log).toContain(s.tip);
    expect(await s.call(LEAD, 'git_diff', { comparison: 'ticket-vs-start' })).toContain(
      '+ticket work',
    );
    // A helper's branch tip is readable by hash (git_show), though no anchor names it.
    expect(await s.call(LEAD, 'git_show', { commit: helperCommit })).toContain('+helper file');
    // The lead has no tree here.
    await expect(s.call(LEAD, 'git_status', {})).rejects.toThrow(/comparison_unavailable/);
    // A helper of another run's branch is not readable: a hash no anchor reaches.
    const stray = (() => {
      git(s.repo, 'checkout', '--quiet', '-b', 'stray');
      write(s.repo, 'stray.txt', 's\n');
      git(s.repo, 'add', '--all');
      git(s.repo, 'commit', '--quiet', '-m', 'Synthetic: stray');
      const id = head(s.repo);
      git(s.repo, 'checkout', '--quiet', '-');
      return id;
    })();
    await expect(s.call(LEAD, 'git_show', { commit: stray })).rejects.toThrow(
      /^commit_not_allowed/,
    );
  });

  it('the change reviewer reads the change under review against the ticket, never its tree', async () => {
    const s = await setup();
    const helperWs = s.workspaces.get(HELPER) as Workspace;
    write(helperWs.path, 'change.txt', 'the change\n');
    git(helperWs.path, 'add', '--all');
    git(helperWs.path, 'commit', '--quiet', '-m', 'Synthetic: the change');
    const diff = await s.call(REVIEWER, 'git_diff', { comparison: 'change-vs-ticket' });
    expect(diff).toContain('+the change');
    expect(diff).not.toContain('ticket work');
    await expect(s.call(REVIEWER, 'git_status', {})).rejects.toThrow(/comparison_unavailable/);
    await expect(s.call(REVIEWER, 'git_diff', { comparison: 'workspace-vs-head' })).rejects.toThrow(
      /comparison_unavailable/,
    );
    // Not the other helper's change.
    const otherWs = s.workspaces.get(OTHER) as Workspace;
    write(otherWs.path, 'other.txt', 'other\n');
    git(otherWs.path, 'add', '--all');
    git(otherWs.path, 'commit', '--quiet', '-m', 'Synthetic: other change');
    await expect(s.call(REVIEWER, 'git_show', { commit: head(otherWs.path) })).rejects.toThrow(
      /^commit_not_allowed/,
    );
  });

  it('the tester reads its own tree, as a helper does, and no other agent’s', async () => {
    const s = await setup();
    const testerWs = s.workspaces.get(TESTER) as Workspace;
    write(testerWs.path, 'spec-result.txt', 'tester file\n');
    write((s.workspaces.get(HELPER) as Workspace).path, 'helper-only.txt', 'h\n');
    const status = await s.call(TESTER, 'git_status', {});
    expect(status).toContain('spec-result.txt');
    expect(status).not.toContain('helper-only.txt');
    expect(await s.call(TESTER, 'git_log', { anchor: 'workspace-start' })).toContain(s.base);
    // Its view id is its own, and no other agent's view resolves for it.
    const resolve = (viewId: string) =>
      s.tools.views.resolve({ projectId: P, runId: RUN, callerAgentRunId: TESTER, viewId });
    expect(await resolve(`ws:${TESTER}`)).toBeDefined();
    expect(await resolve(`ws:${HELPER}`)).toBeUndefined();
  });

  it('the final reviewer has no view of its own', async () => {
    const s = await setup();
    await expect(s.call('final', 'git_log', { anchor: 'target' })).rejects.toThrow(
      /no repository view/,
    );
  });

  it('refuses a view whose recorded start commit the repository does not have', async () => {
    const s = await setup();
    const ws = s.workspaces.get(HELPER) as Workspace;
    s.workspaces.set(HELPER, { ...ws, baseCommit: 'c'.repeat(40) });
    await expect(s.call(HELPER, 'git_log', { anchor: 'target' })).rejects.toThrow(/^unavailable:/);
  });

  it('refuses the lead’s view when the ticket’s base commit or branch name cannot be used, and not when the branch is merely gone', async () => {
    const s = await setup();
    s.row.baseCommit = 'c'.repeat(40);
    await expect(s.call(LEAD, 'git_log', { anchor: 'target' })).rejects.toThrow(/^unavailable:/);
    s.row.baseCommit = s.base;
    s.row.branch = '--output=x';
    await expect(s.call(LEAD, 'git_log', { anchor: 'target' })).rejects.toThrow(/^unavailable:/);
    // A branch the repository no longer has (deleted after its merge) is not an error: there is
    // no ticket tip, and the target still answers.
    s.row.branch = 'acp/ticket/gone';
    expect(await s.call(LEAD, 'git_log', { anchor: 'target' })).toContain(s.base);
    await expect(s.call(LEAD, 'git_log', { anchor: 'ticket-tip' })).rejects.toThrow(
      /comparison_unavailable/,
    );
  });

  it('refuses an unknown agent, a hold of another run or project, and a missing hold', async () => {
    const s = await setup();
    await expect(s.call('ghost', 'git_status')).rejects.toThrow(/no repository view/);
    await expect(
      s.tools.reply(RUN, HELPER, { ...s.hold, runId: 'run-2' }, 'git_status', {}),
    ).rejects.toThrow(/only available to agents that run in their project VM/);
    await expect(
      s.tools.reply(RUN, HELPER, { ...s.hold, projectId: 'proj-b' }, 'git_status', {}),
    ).rejects.toThrow(/no repository view/);
    await expect(s.tools.reply(RUN, HELPER, undefined, 'git_status', {})).rejects.toThrow(
      /only available/,
    );
  });

  it('resolves no view for a caller that names another agent’s, another run’s or project’s', async () => {
    const s = await setup();
    const ask = (over: Partial<Parameters<typeof s.tools.views.resolve>[0]>) =>
      s.tools.views.resolve({
        projectId: P,
        runId: RUN,
        callerAgentRunId: HELPER,
        viewId: `ws:${HELPER}`,
        ...over,
      });
    expect(await ask({})).toBeDefined();
    expect(await ask({ viewId: `ws:${OTHER}` })).toBeUndefined();
    expect(await ask({ viewId: `change:${HELPER}` })).toBeUndefined();
    expect(await ask({ viewId: `ticket:${RUN}` })).toBeUndefined();
    expect(await ask({ runId: 'run-2' })).toBeUndefined();
    expect(await ask({ projectId: 'proj-b' })).toBeUndefined();
    expect(await ask({ callerAgentRunId: OTHER })).toBeUndefined();
  });
});
