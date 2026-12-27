// ADR-0043 (git broker PR 2): each role's view, from the host's records. Real temporary
// repositories and the real broker; the run's records are plain objects.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EngineAgent } from '@acp/orchestrator';
import { createGitTools, type GitToolsRun } from '../../src/control/git-tools.js';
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
  const agents = [
    agent(LEAD, 'lead'),
    agent(HELPER, 'worker'),
    agent(OTHER, 'worker'),
    agent(REVIEWER, 'reviewer', { reviewsAgentRunId: HELPER }),
    agent('final', 'reviewer'),
    agent('tester', 'tester'),
  ];
  const run: GitToolsRun = { runId: RUN, projectId: P, agents, workspaces };
  const tools = createGitTools({
    createBroker: (views) =>
      createGitBroker({ dataDir, git: spy.git, manager, views, now: () => new Date(0) }),
    runOf: (id) => (id === RUN ? run : undefined),
    ticketBranchOf: () => ({
      projectRoot: repo,
      branch: 'acp/ticket/one',
      baseBranch: 'main',
      baseCommit: base,
    }),
    ticketTip: () => Promise.resolve(tip),
    branchTip: () => Promise.resolve(base),
  });
  const hold = { runId: RUN, projectId: P, generation: undefined };
  const call = (who: string, name: string, input: unknown = {}) =>
    tools.reply(RUN, who, hold, name, input);
  return { repo, base, tip, workspaces, tools, hold, call, run };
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

  it('roles without a view of their own get none: the final reviewer and the tester', async () => {
    const s = await setup();
    for (const who of ['final', 'tester']) {
      await expect(s.call(who, 'git_log', { anchor: 'target' })).rejects.toThrow(
        /no repository view/,
      );
    }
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
