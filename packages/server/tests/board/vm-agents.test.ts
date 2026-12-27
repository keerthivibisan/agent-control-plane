// Fake VM runtime and scripted fake adapters over a temp git repository: never sbx, claude, codex
// or the Agent SDK. Synthetic data only.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  defaultProjectWorkflow,
  isPathInside,
  workflowTemplate,
  type AgentVmSpec,
  type WorkflowGraph,
  type WorkflowNode,
} from '@acp/core';
import { CSRF_HEADER, type UpdateWorkflowRequest } from '@acp/core/api';
import { FULL_AUTO_FAILURE_ACTIVITY } from '@acp/orchestrator';
import type { FakeAgent } from '../control/fake-adapter.js';
import { fakeVmRuntime, type FakeVmRuntime } from '../control/vm-helpers.js';
import { stringMatching } from '../vm/fakes.js';
import { git, head } from '../workspace/helpers.js';
import { mapNodes, poolMode, putGraph, templateV3, withHelper } from './graph-helpers.js';
import { withResearcherV3 } from './graph-helpers.js';
import { setupBoard } from './helpers.js';
import { FILES, approved, reviewers, run, type Board } from './loop-helpers.js';

/*
 * ADR-0043 (proposed), phase 2b, through the routes: every role of a ticket run starts in the VM of
 * a project that has one, in a folder inside the project's VM folder, and the run's temporary files
 * (attachment copies, the skills plugin, read checkouts) are in that folder too and go with the
 * run. A project without a VM is untouched.
 */

async function setup(options: { claudeProjectVm?: boolean; codex?: boolean } = {}) {
  const vm = fakeVmRuntime();
  const s = await setupBoard({
    files: FILES,
    vm,
    ...(options.claudeProjectVm !== undefined && { claudeProjectVm: options.claudeProjectVm }),
    ...(options.codex === true && { codex: {} }),
  });
  const folder = s.enableVm();
  return { ...s, vm, folder };
}

type VmBoard = Awaited<ReturnType<typeof setup>>;

const vmOf = (s: VmBoard, agentRunId: string): AgentVmSpec => ({
  vmName: `acp-p-${s.project.id}`,
  // A turn's identity in the VM: the agent run id, a hyphen and 16 hex characters.
  agentRunId: stringMatching(new RegExp(`^${agentRunId}-[0-9a-f]{16}$`)),
  configDir: join(s.folder, 'claude', agentRunId),
});

function expectInVm(s: VmBoard, agent: FakeAgent): void {
  expect(agent.spec.vm).toEqual(vmOf(s, agent.id));
  expect(isPathInside(s.folder, agent.spec.cwd)).toBe(true);
  expect(agent.spec.sandbox).toBeUndefined();
  expect(agent.spec.fullAuto).toBeUndefined();
}

const stopsOf = (vm: FakeVmRuntime, agentRunId: string) =>
  vm.stops.filter((v) => v.agentRunId.startsWith(`${agentRunId}-`));

/** The helper the lead started, working: it writes `files` into its worktree and finishes. */
async function helperDone(
  s: Pick<VmBoard, 'settle' | 'fake'>,
  lead: FakeAgent,
  files: Record<string, string>,
  role = 'Builder',
) {
  const reply = await lead.callLead('start_agent', { role, task: `Do the ${role} part` });
  expect(reply).toContain('Started agent');
  await s.settle();
  const worker = s.fake.workers().at(-1);
  if (worker === undefined) throw new Error('no worker');
  worker.started();
  await s.settle();
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(worker.spec.cwd, path), content);
  }
  worker.finish('success');
  await s.settle();
  return worker;
}

function stages(): UpdateWorkflowRequest['stages'] {
  return defaultProjectWorkflow('x', '2026-10-16T09:00:00.000Z').stages;
}

async function saveWorkflow(s: Board, workflow: UpdateWorkflowRequest): Promise<void> {
  const res = await s.send('put', `/api/projects/${s.project.id}/workflow`, workflow);
  expect(res.status).toBe(200);
}

describe('a ticket run in a VM project (ADR-0043)', () => {
  it('starts the lead, a helper and its change reviewer in the VM, and a rework turn in the same folder', async () => {
    const s = await setup();
    const { runId, lead } = await approved(s);
    expectInVm(s, lead);
    expect(lead.spec.cwd).toBe(join(s.folder, 'read', lead.id));
    // The lead reads the ticket branch's tip (here: where it starts) in its own checkout.
    expect(git(lead.spec.cwd, 'rev-parse', 'HEAD').trim()).toBe(head(s.repo));

    const worker = await helperDone(s, lead, {
      'src/theme.ts': 'export const dark = true;\n',
      'fixed.txt': 'ok\n',
    });
    expectInVm(s, worker);
    expect(worker.spec.cwd).toBe(join(s.folder, 'worktrees', runId, worker.id));
    expect(stopsOf(s.vm, worker.id)).toHaveLength(1);

    const reviewer = reviewers(s)[0];
    if (reviewer === undefined) throw new Error('no change reviewer');
    expect(reviewer.spec.reviewScope).toBe('change');
    expectInVm(s, reviewer);
    expect(isPathInside(join(s.folder, 'review-checkouts'), reviewer.spec.cwd)).toBe(true);
    expect(readFileSync(join(reviewer.spec.cwd, 'src', 'theme.ts'), 'utf8')).toContain('dark');
    reviewer.started();
    await s.settle();
    await reviewer.callLead('submit_review', { verdict: 'rework', findings: 'Rename. Synthetic.' });
    reviewer.finish('success');
    await s.settle();
    expect(stopsOf(s.vm, reviewer.id)).toHaveLength(1);

    await lead.callLead('request_rework', {
      agentId: worker.id,
      comments: 'Rename it. Synthetic.',
    });
    await s.settle();
    const again = s.fake.byId(worker.id);
    expect(again).not.toBe(worker);
    expect(again.spec.rework).toEqual({ resumeSessionId: `sess-${worker.id}` });
    expectInVm(s, again);
    expect(again.spec.cwd).toBe(worker.spec.cwd);
    expect(s.vm.prepares.filter((p) => p.agentRunId === worker.id)).toHaveLength(2);
    expect(stopsOf(s.vm, worker.id)).toHaveLength(1);
    // A real second turn has its own identity in the VM (its own group file), in the same
    // config folder, so the session resumes. The first turn was stopped under its own identity.
    expect(again.spec.vm?.agentRunId).not.toBe(worker.spec.vm?.agentRunId);
    expect(again.spec.vm?.configDir).toBe(worker.spec.vm?.configDir);
    expect(stopsOf(s.vm, worker.id).map((v) => v.agentRunId)).toEqual([worker.spec.vm?.agentRunId]);
    again.started(`sess-${worker.id}`);
    again.finish('success');
    await s.settle();
    expect(stopsOf(s.vm, worker.id).map((v) => v.agentRunId)).toEqual([
      worker.spec.vm?.agentRunId,
      again.spec.vm?.agentRunId,
    ]);
    expect(s.vm.leasesReleased).toBe(s.vm.leasesTaken);
    expect((await run(s, runId)).agents.find((a) => a.id === lead.id)?.status).toBe('RUNNING');
  }, 60_000);

  it('a follow-up reads the ticket branch tip while it is open, and the merge commit once it is merged', async () => {
    const s = await setup();
    const { runId, lead } = await approved(s, { reviewer: 'lead' });
    const base = head(s.repo);
    const worker = await helperDone(s, lead, {
      'src/theme.ts': 'export const dark = true;\n',
      'fixed.txt': 'ok\n',
    });
    await lead.callLead('merge_change', { agentId: worker.id });
    const tip = head(s.repo, 'refs/heads/acp/WEBAPP-1');
    expect(tip).not.toBe(base);
    await lead.callLead('request_review', {});
    await s.settle();
    lead.finish('success');
    await s.settle();

    const turnAfter = async (text: string) => {
      s.clock.now = new Date(s.clock.now.getTime() + 60_000);
      const before = s.fake.agents.length;
      expect((await s.post(`/api/runs/${runId}/chat`, { text })).status).toBe(200);
      await s.settle();
      const turn = s.fake.agents.at(-1);
      if (turn === undefined || s.fake.agents.length === before) throw new Error('no turn');
      const where = git(turn.spec.cwd, 'rev-parse', 'HEAD').trim();
      turn.started();
      turn.finish('success');
      await s.settle();
      return where;
    };
    // Open: the branch's tip, with the helper's work, not where the branch started.
    expect(await turnAfter('What changed?')).toBe(tip);

    // Merged by the owner: the base branch now holds the work, at the merge commit.
    const done = await s.post(`/api/runs/${runId}/ticket-branch`, { action: 'merge' });
    expect(done.status).toBe(200);
    const merged = head(s.repo);
    expect(merged).not.toBe(base);
    expect(await turnAfter('And now?')).toBe(merged);
  }, 60_000);

  it('starts a rework turn only after the previous turn has been stopped and cleaned up', async () => {
    const s = await setup();
    const { lead } = await approved(s, { reviewer: 'lead' });
    const reply = await lead.callLead('start_agent', { role: 'Builder', task: 'Build' });
    expect(reply).toContain('Started agent');
    await s.settle();
    const worker = s.fake.workers().at(-1);
    if (worker === undefined) throw new Error('no worker');
    worker.started();
    await s.settle();
    writeFileSync(join(worker.spec.cwd, 'fixed.txt'), 'ok\n');
    writeFileSync(join(worker.spec.cwd, 'a.txt'), 'first\n');
    let open: () => void = () => {};
    s.vm.stopGate = new Promise<void>((resolve) => (open = resolve));
    try {
      worker.finish('success');
      await new Promise((resolve) => setTimeout(resolve, 50));
      // Turn one's stop is under way and has not ended.
      expect(s.vm.log.filter((l) => l.startsWith('stop:') && l.includes(worker.id))).toHaveLength(
        1,
      );
      expect(s.vm.log.some((l) => l.startsWith('stopped:') && l.includes(worker.id))).toBe(false);
      // The change is sealed on the host meanwhile (it does not wait for the stop); ask again
      // until the lead's tool accepts the rework.
      for (let i = 0; ; i++) {
        try {
          await lead.callLead('request_rework', {
            agentId: worker.id,
            comments: 'Again. Synthetic.',
          });
          break;
        } catch (error) {
          if (i >= 100 || !String(error).includes('still being saved')) throw error;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      // The second turn waits: its identity, checkout and stop must not overlap turn one's.
      expect(s.vm.prepares.filter((p) => p.agentRunId === worker.id)).toHaveLength(1);
    } finally {
      s.vm.stopGate = undefined;
      open();
    }
    await s.settle();
    expect(s.vm.prepares.filter((p) => p.agentRunId === worker.id)).toHaveLength(2);
    const mine = s.vm.log.filter((l) => l.includes(worker.id)).map((l) => l.split(':')[0]);
    expect(mine).toEqual(['prepare', 'stop', 'stopped', 'prepare']);
  }, 60_000);

  it('starts the final reviewer and the tester in the VM', async () => {
    const s = await setup();
    const st = stages();
    st['code-review'] = { ...st['code-review'], enabled: true };
    st['unit-tests'] = { ...st['unit-tests'], enabled: true };
    await saveWorkflow(s, { plannerMode: 'lead', stages: st });
    const { runId, lead } = await approved(s, { reviewer: 'lead' });
    const worker = await helperDone(s, lead, { 'a.txt': 'a\n', 'fixed.txt': 'ok\n' });
    await lead.callLead('merge_change', { agentId: worker.id });
    const tip = head(s.repo, 'refs/heads/acp/WEBAPP-1');
    await lead.callLead('request_review', {});
    await s.settle();
    const finalReviewer = reviewers(s)[0];
    if (finalReviewer === undefined) throw new Error('no final reviewer');
    expect(finalReviewer.spec.reviewScope).toBe('final');
    expectInVm(s, finalReviewer);
    expect(git(finalReviewer.spec.cwd, 'rev-parse', 'HEAD').trim()).toBe(tip);
    finalReviewer.started();
    await finalReviewer.callLead('post_review', { text: 'Final finding. Synthetic.' });
    finalReviewer.finish('success');
    await s.settle();
    const tester = s.fake.agents.find((a) => a.spec.kind === 'tester');
    if (tester === undefined) throw new Error('no tester');
    expectInVm(s, tester);
    expect(tester.spec.cwd).toBe(join(s.folder, 'worktrees', runId, tester.id));
    expect(git(tester.spec.cwd, 'rev-parse', 'HEAD').trim()).toBe(tip);
    tester.started();
    await s.settle();
    tester.finish('success');
    await s.settle();
    for (const agent of [finalReviewer, tester]) expect(stopsOf(s.vm, agent.id)).toHaveLength(1);
  }, 60_000);

  it('starts a separate planner in the VM, with its attachments and the skills plugin in the VM folder, all gone with the run', async () => {
    const s = await setup();
    mkdirSync(join(s.repo, '.claude', 'skills', 'planning'), { recursive: true });
    writeFileSync(
      join(s.repo, '.claude', 'skills', 'planning', 'SKILL.md'),
      '---\nname: planning\ndescription: Plan small steps first.\n---\n# Planning\n',
    );
    const st = stages();
    st.plan = { model: null, skill: 'planning' };
    await saveWorkflow(s, { plannerMode: 'separate', stages: st });
    const ticket = await s.createTicket('Add dark mode');
    const notes = Buffer.from('Steps to reproduce: open settings.\n', 'utf8');
    const attached = await request(s.app)
      .post(`/api/tickets/${ticket.id}/attachments`)
      .set(CSRF_HEADER, s.token)
      .set('Content-Type', 'text/plain')
      .set('X-Attachment-Name', encodeURIComponent('notes.txt'))
      .send(notes);
    expect(attached.status).toBe(201);
    await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' });
    expect((await s.post(`/api/tickets/${ticket.id}/start`, {})).status).toBe(200);
    await s.settle();
    const planner = s.fake.agents.find((a) => a.spec.kind === 'planner');
    if (planner === undefined) throw new Error('no planner');
    const runId = (await s.detail(ticket.id)).currentRun?.id ?? '';
    expectInVm(s, planner);
    expect(planner.spec.cwd).toBe(join(s.folder, 'read', planner.id));

    // The attachment copies and the plugin are inside the VM folder, not in the data folder's runs.
    const runFolder = join(s.folder, 'runs', runId);
    // ADR-0043: each placement is a new folder, moved in from a host-only stage folder.
    const copiesParent = join(runFolder, 'attachments', planner.id);
    const copies = planner.spec.readOnlyDirs?.[0] ?? '';
    expect(planner.spec.readOnlyDirs).toHaveLength(1);
    expect(copies).toMatch(new RegExp(`^${copiesParent}/[0-9a-f-]{36}$`));
    expect(planner.spec.prompt).toContain(join(copies, 'notes.txt'));
    expect(readFileSync(join(copies, 'notes.txt')).equals(notes)).toBe(true);
    expect(statSync(join(copies, 'notes.txt')).mode & 0o777).toBe(0o444);
    const plugin = planner.spec.skillPlugin?.path ?? '';
    expect(plugin).toMatch(new RegExp(`^${runFolder}/skills-plugin-[0-9a-f-]{36}$`));
    expect(planner.spec.skillPlugin).toEqual({ path: plugin, skills: ['acp-skills:planning'] });
    expect(JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8'))).toEqual(
      { name: 'acp-skills' },
    );
    expect(readFileSync(join(plugin, 'skills', 'planning', 'SKILL.md'), 'utf8')).toContain(
      'Plan small steps first.',
    );
    expect(existsSync(join(s.dataDir, 'runs', runId))).toBe(false);
    for (const path of [copies, plugin]) expect(isPathInside(s.folder, path)).toBe(true);

    // The run ends: the run's folder in the VM folder goes with it, and so does the checkout.
    expect((await s.post(`/api/runs/${runId}/stop`)).status).toBe(200);
    await s.settle();
    expect(existsSync(runFolder)).toBe(false);
    expect(existsSync(planner.spec.cwd)).toBe(false);
    expect(stopsOf(s.vm, planner.id)).toHaveLength(1);
    expect(git(s.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  }, 60_000);

  it('starts the researcher in the VM, in a checkout of its own, apart from the lead’s', async () => {
    const s = await setup();
    await putGraph(
      s,
      withResearcherV3(templateV3('lead-only'), 'scout', 'Scout', 'orchestrate', {
        purpose: 'Find where the theme is set.',
      }),
    );
    const ticket = await s.createTicket('Add dark mode');
    await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' });
    expect((await s.post(`/api/tickets/${ticket.id}/start`)).status).toBe(200);
    await s.settle();
    const researcher = s.fake.agents.find((a) => a.spec.kind === 'researcher');
    if (researcher === undefined) throw new Error('no researcher');
    expectInVm(s, researcher);
    expect(researcher.spec.cwd).toBe(join(s.folder, 'read', researcher.id));
    researcher.started();
    await s.settle();
    await researcher.callLead('report_findings', { findings: 'src/app.ts sets the theme.' });
    researcher.finish('success');
    await s.settle();
    expect(stopsOf(s.vm, researcher.id)).toHaveLength(1);
    expect(existsSync(researcher.spec.cwd)).toBe(false);
    // The lead starts once the research is done, in a checkout named after its own run.
    const lead = s.fake.agents.find((a) => a.spec.kind === 'lead');
    if (lead === undefined) throw new Error('no lead');
    expectInVm(s, lead);
    expect(lead.spec.cwd).toBe(join(s.folder, 'read', lead.id));
    expect(lead.spec.cwd).not.toBe(researcher.spec.cwd);
  }, 60_000);

  it('tells the ticket why a helper did not start, and runs nothing on the host instead', async () => {
    const s = await setup();
    const { ticket, runId, lead } = await approved(s);
    s.vm.failWith = 'Docker Sandboxes (sbx) is not installed.';
    await lead.callLead('start_agent', { role: 'Builder', task: 'Build' });
    await s.settle();
    expect(s.fake.workers()).toEqual([]);
    const helper = (await run(s, runId)).agents.find((a) => a.kind === 'worker');
    expect(helper?.status).toBe('FAILED');
    expect(helper?.latestActivity).toBe(FULL_AUTO_FAILURE_ACTIVITY['vm-unavailable']);
    const bodies = s.workspace.comments
      .listForTicket(ticket.id)
      .filter((c) => c.author === 'app' && c.kind === 'system')
      .map((c) => c.body);
    expect(bodies).toContain('Builder did not start: Docker Sandboxes (sbx) is not installed.');
    expect(s.control.counters().diagnostics['vm-unavailable']).toBe(1);
    // No worktree of the helper stays registered with the owner's repository for a VM that
    // never ran (its worktree is kept for review or discard, like any helper that did not start).
    expect(stopsOf(s.vm, helper?.id ?? '')).toEqual([]);
  }, 60_000);

  it('refuses a provider that cannot run in a VM before preparing anything, naming it on the ticket', async () => {
    const s = await setup({ claudeProjectVm: false });
    const ticket = await s.createTicket('Add dark mode');
    await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' });
    expect((await s.post(`/api/tickets/${ticket.id}/start`)).status).toBe(200);
    await s.settle();
    expect(s.fake.agents).toEqual([]);
    expect(s.vm.prepares).toEqual([]);
    const bodies = s.workspace.comments
      .listForTicket(ticket.id)
      .filter((c) => c.author === 'app' && c.kind === 'system')
      .map((c) => c.body);
    expect(bodies.some((b) => b.includes('Claude cannot run inside a project VM yet.'))).toBe(true);
  }, 60_000);

  it('refuses a Codex helper in a VM project: never started, never on the host', async () => {
    const s = await setup({ codex: true });
    const graph: WorkflowGraph = mapNodes(
      withHelper(poolMode(workflowTemplate('lead-only'), null), {
        id: 'frontend',
        label: 'Frontend helper',
        mode: 'auto',
      }),
      (n: WorkflowNode) =>
        n.id === 'frontend' ? ({ ...n, provider: 'codex' } as WorkflowNode) : n,
    );
    await putGraph(s, graph);
    const { ticket, runId, lead } = await approved(s);
    const before = s.vm.prepares.length;
    await lead.callLead('start_agent', { role: 'Page', task: 'Build it', helper: 'frontend' });
    await s.settle();
    expect(s.codex?.agents).toEqual([]);
    expect(s.fake.workers()).toEqual([]);
    expect(s.vm.prepares).toHaveLength(before);
    const helper = (await run(s, runId)).agents.find((a) => a.kind === 'worker');
    expect(helper?.status).toBe('FAILED');
    const bodies = s.workspace.comments
      .listForTicket(ticket.id)
      .filter((c) => c.author === 'app' && c.kind === 'system')
      .map((c) => c.body);
    expect(bodies.some((b) => b.includes('Codex cannot run inside a project VM yet.'))).toBe(true);
  }, 60_000);

  it('runs a Full auto helper in the VM in auto mode, with no OS sandbox paths of the host', async () => {
    const s = await setup();
    const graph: WorkflowGraph = mapNodes(
      withHelper(poolMode(workflowTemplate('lead-only'), null), {
        id: 'frontend',
        label: 'Frontend helper',
        mode: 'auto',
      }),
      (n: WorkflowNode) =>
        n.id === 'frontend' ? ({ ...n, approvalMode: 'full-auto' } as WorkflowNode) : n,
    );
    await putGraph(s, graph);
    const { runId, lead } = await approved(s);
    await lead.callLead('start_agent', { role: 'Page', task: 'Build it', helper: 'frontend' });
    await s.settle();
    const worker = s.fake.workers().at(-1);
    if (worker === undefined) throw new Error('no worker');
    expect(worker.spec.vm).toEqual(vmOf(s, worker.id));
    expect(worker.spec.cwd).toBe(join(s.folder, 'worktrees', runId, worker.id));
    expect(worker.spec.approvalMode).toBe('full-auto');
    // The adapter reads the launch mode from here; the paths are not the host's: the VM is the
    // boundary, so no host temp folder and no host deny list are handed over.
    expect(worker.spec.fullAuto).toBeDefined();
    expect(worker.spec.fullAuto?.tempDir).toBe('/tmp');
    expect(worker.spec.fullAuto?.denyRead).toEqual([]);
    expect(worker.spec.sandbox).toBeUndefined();
  }, 60_000);

  it('does not touch a project without a VM: no prepare, no vm, the legacy folders', async () => {
    const vm = fakeVmRuntime();
    const s = await setupBoard({ files: FILES, vm });
    const { runId, lead } = await approved(s);
    const worker = await helperDone(s, lead, {
      'fixed.txt': 'ok\n',
    });
    expect(lead.spec.cwd).toBe(s.repo);
    expect(lead.spec.vm).toBeUndefined();
    expect(worker.spec.vm).toBeUndefined();
    expect(worker.spec.cwd).toBe(s.worktree(runId, worker.id));
    const reviewer = reviewers(s)[0];
    expect(reviewer?.spec.vm).toBeUndefined();
    expect(vm.prepares).toEqual([]);
    expect(vm.stops).toEqual([]);
    expect(existsSync(join(s.dataDir, 'projects'))).toBe(false);
    expect(head(s.repo)).toBe(head(s.repo, 'main'));
  }, 60_000);

  it('answers the git tools through the service, every git call read-only, and refuses an unknown generation (ADR-0043)', async () => {
    const s = await setup();
    const { lead } = await approved(s);
    const reply = await lead.callLead('start_agent', { role: 'Builder', task: 'Build' });
    expect(reply).toContain('Started agent');
    await s.settle();
    const worker = s.fake.workers().at(-1);
    if (worker === undefined) throw new Error('no worker');
    worker.started();
    await s.settle();
    writeFileSync(join(worker.spec.cwd, 'fixed.txt'), 'ok\n');

    const before = s.gitCalls.length;
    expect(await worker.callLead('git_status', {})).toContain('fixed.txt');
    // The lead's view is built from the ticket and target tips: the lookups of the service.
    expect(await lead.callLead('git_log', { anchor: 'ticket-tip' })).not.toBe('');
    const made = s.gitCalls.slice(before);
    // Both tools ran git, including the lookups that build the views.
    expect(made.length).toBeGreaterThan(2);
    expect(made.some((c) => c.args.includes('--verify'))).toBe(true);
    for (const call of made) {
      expect(call.env).toMatchObject({
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_CONFIG_NOSYSTEM: '1',
      });
      const at = call.args.indexOf('protocol.allow=never');
      expect(at).toBeGreaterThan(0);
      expect(call.args[at - 1]).toBe('-c');
    }

    // The runtime does not know the generation the helper started in: nothing of its tree is read.
    s.vm.generationOf = () => undefined;
    await expect(worker.callLead('git_status', {})).rejects.toThrow(
      'VM generation this agent started in is not known',
    );
  }, 60_000);

  it('does not start a rework turn in a tree a failed write-back left behind its branch', async () => {
    const s = await setup();
    const { runId, lead } = await approved(s);
    const worker = await helperDone(s, lead, { 'fixed.txt': 'ok\n' });
    const reviewer = reviewers(s)[0];
    if (reviewer === undefined) throw new Error('no change reviewer');
    reviewer.started();
    await s.settle();
    await reviewer.callLead('submit_review', { verdict: 'rework', findings: 'Again. Synthetic.' });
    reviewer.finish('success');
    await s.settle();
    // A merge into the helper's branch whose files the VM would not take: the tree is behind.
    const ws = await s.control.agentWorkspace(runId, worker.id);
    if (ws === undefined || s.vmReach === undefined) throw new Error('no workspace');
    git(s.repo, 'checkout', '--quiet', '-b', 'side');
    writeFileSync(join(s.repo, 'side.txt'), 'side\n');
    git(s.repo, 'add', '-A');
    git(s.repo, 'commit', '--quiet', '-m', 'side');
    const side = head(s.repo);
    git(s.repo, 'checkout', '--quiet', '-');
    s.vmReach.failWhen = (args) => args.includes('acp-overwrite');
    await expect(s.workspaces.integrate(ws, side)).rejects.toThrow('missing a merge');

    await lead.callLead('request_rework', { agentId: worker.id, comments: 'Again. Synthetic.' });
    await s.settle();
    // No new turn of the helper: the tree would hold stale files under a moved branch.
    expect(s.fake.byId(worker.id)).toBe(worker);
    expect(s.control.counters().diagnostics['vm-tree-behind']).toBe(1);
  });
});
