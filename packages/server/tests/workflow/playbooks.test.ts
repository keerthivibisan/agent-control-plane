// Synthetic temp git repo and fake agents only (ADR-0046 step C). Never the Agent SDK, never
// ~/.claude.
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  MAX_PLAYBOOKS,
  defaultProjectWorkflow,
  migrateWorkflowV1ToV3,
  migrateWorkflowV2,
  specialiseForTicket,
  workflowTemplate,
  workflowTemplateV3,
  WORKFLOW_TEMPLATE_IDS,
  type ApprovalMode,
  type TicketType,
  type WorkflowGraphV3,
} from '@acp/core';
import {
  CSRF_HEADER,
  PlaybookDtoSchema,
  PlaybookListDtoSchema,
  TicketDetailDtoSchema,
  WorkflowGraphDtoSchema,
  type PlaybookDto,
} from '@acp/core/api';
import { createRedesignRepositories } from '@acp/db';
import { BOARD_NOW, setupBoard } from '../board/helpers.js';
import { FILES, run, type Board } from '../board/loop-helpers.js';
import { projectMode } from '../board/graph-helpers.js';
import { effectiveWorkflow } from '../../src/workflow/graph.js';

const LOOP = workflowTemplateV3('reviewer-helper-loop');
const LEAD_ONLY = workflowTemplateV3('lead-only');

const base = (s: Board) => `/api/projects/${s.project.id}`;
const repos = (s: Board) => createRedesignRepositories(s.db, { now: () => BOARD_NOW });
const code = (res: { body: unknown }) => (res.body as { error: { code: string } }).error.code;

async function create(
  s: Board,
  name: string,
  graph: WorkflowGraphV3 = LOOP,
  extra: object = {},
): Promise<PlaybookDto> {
  const res = await s.send('post', `${base(s)}/playbooks`, { name, graph, ...extra });
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(201);
  return PlaybookDtoSchema.parse(res.body);
}

async function list(s: Board) {
  const res = await s.get(`${base(s)}/playbooks`);
  expect(res.status).toBe(200);
  return PlaybookListDtoSchema.parse(res.body);
}

/** Ready, then Start with `body`; the run id. */
async function start(s: Board, type: TicketType, body: object = {}): Promise<string> {
  const ticket = await s.createTicket(`A ${type}`, { type });
  expect((await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' })).status).toBe(200);
  const res = await s.post(`/api/tickets/${ticket.id}/start`, body);
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
  await s.settle();
  return TicketDetailDtoSchema.parse(res.body).currentRun?.id ?? '';
}

const snapshotOf = (s: Board, runId: string) => repos(s).runAudit.getRunSnapshot(runId);

describe('the playbook library routes (ADR-0046 §1)', () => {
  it('lists none for a project that saved nothing, and says what its workflow is meanwhile', async () => {
    const s = await setupBoard();
    expect(await list(s)).toEqual({
      playbooks: [],
      max: MAX_PLAYBOOKS,
      unsaved: { stored: 'default' },
    });
    expect((await s.get('/api/projects/nope/playbooks')).status).toBe(404);
  });

  it("keeps the project's current workflow as its default when the first playbook is added", async () => {
    const s = await setupBoard();
    const before = await s.workflow.effective(s.project.id);
    expect(before.stored).toBe('default');
    const made = await create(s, 'Quick fix', LEAD_ONLY, { ticketTypes: ['bug'] });
    expect(made).toMatchObject({ isDefault: false, ticketTypes: ['bug'], name: 'Quick fix' });
    const listed = await list(s);
    expect(listed.unsaved).toBeNull();
    expect(listed.playbooks.map((p) => [p.name, p.isDefault])).toEqual([
      ['Default workflow', true],
      ['Quick fix', false],
    ]);
    // The default is what the project ran: the computed graph, with its mode at that moment.
    expect(repos(s).playbooks.getDefault(s.project.id)?.graph).toEqual(before.graph);
    expect(repos(s).workflow.isStored(s.project.id)).toBe(false);
  });

  it('lists the summary: blocks, required blocks, types, lead flag', async () => {
    const s = await setupBoard();
    await create(s, 'Loop', LOOP, { selectableByLead: true, ticketTypes: ['feature', 'chore'] });
    const listed = (await list(s)).playbooks.find((p) => p.name === 'Loop');
    expect(listed).toMatchObject({
      selectableByLead: true,
      ticketTypes: ['feature', 'chore'],
      requiredCount: 1,
    });
    expect(listed?.blockCount).toBeGreaterThan(0);
  });

  it("reads one playbook with its graph, and 404s another project's or an unknown one", async () => {
    const s = await setupBoard();
    const made = await create(s, 'Loop');
    const got = await s.get(`${base(s)}/playbooks/${made.id}`);
    expect(PlaybookDtoSchema.parse(got.body).graph).toEqual(LOOP);
    expect((await s.get(`${base(s)}/playbooks/nope`)).status).toBe(404);
    const other = s.repos.projects.insert({ name: 'other', rootPath: '/home/user/other' });
    const cross = await s.get(`/api/projects/${other.id}/playbooks/${made.id}`);
    expect(cross.status).toBe(404);
    expect(code(cross)).toBe('playbook_not_found');
  });

  it('renames, re-describes and marks a playbook (PATCH), refusing a taken name', async () => {
    const s = await setupBoard();
    await create(s, 'Alpha');
    const beta = await create(s, 'Beta');
    s.notices.length = 0;
    const res = await s.send('patch', `${base(s)}/playbooks/${beta.id}`, {
      name: 'Gamma',
      description: 'For chores',
      selectableByLead: true,
    });
    expect(PlaybookDtoSchema.parse(res.body)).toMatchObject({
      name: 'Gamma',
      description: 'For chores',
      selectableByLead: true,
    });
    expect(
      s.notices.some((n) => n.kind === 'projects-changed' && n.projectIds.includes(s.project.id)),
    ).toBe(true);
    const taken = await s.send('patch', `${base(s)}/playbooks/${beta.id}`, { name: 'ALPHA' });
    expect(taken.status).toBe(409);
    expect(code(taken)).toBe('playbook_name_taken');
  });

  it('makes another playbook the default, and refuses to remove the default one', async () => {
    const s = await setupBoard();
    const a = await create(s, 'Alpha');
    const b = await create(s, 'Beta');
    // The first made becomes "Default workflow" (the computed one); Alpha and Beta come after.
    const def = (await list(s)).playbooks.find((p) => p.isDefault);
    expect(def?.name).toBe('Default workflow');
    const refused = await s.send('delete', `${base(s)}/playbooks/${def?.id ?? ''}`);
    expect(refused.status).toBe(409);
    expect(code(refused)).toBe('playbook_is_default');
    const set = await s.send('post', `${base(s)}/playbooks/${b.id}/default`);
    expect(PlaybookDtoSchema.parse(set.body).isDefault).toBe(true);
    expect((await list(s)).playbooks.filter((p) => p.isDefault).map((p) => p.id)).toEqual([b.id]);
    expect((await s.send('delete', `${base(s)}/playbooks/${a.id}`)).status).toBe(204);
    expect((await s.send('delete', `${base(s)}/playbooks/${def?.id ?? ''}`)).status).toBe(204);
    expect((await s.send('delete', `${base(s)}/playbooks/${a.id}`)).status).toBe(404);
  });

  it('maps ticket types, moves none silently, and drops them with the playbook', async () => {
    const s = await setupBoard();
    const a = await create(s, 'Alpha', LOOP, { ticketTypes: ['bug'] });
    const b = await create(s, 'Beta');
    const clash = await s.send('put', `${base(s)}/playbooks/${b.id}/types`, {
      ticketTypes: ['chore', 'bug'],
    });
    expect(clash.status).toBe(409);
    expect(code(clash)).toBe('ticket_type_mapped');
    expect(clash.body).toMatchObject({ ticketType: 'bug', playbookId: a.id });
    expect(repos(s).playbooks.get(s.project.id, b.id)?.ticketTypes).toEqual([]);
    const ok = await s.send('put', `${base(s)}/playbooks/${b.id}/types`, {
      ticketTypes: ['chore'],
    });
    expect(PlaybookDtoSchema.parse(ok.body).ticketTypes).toEqual(['chore']);
    expect((await s.send('delete', `${base(s)}/playbooks/${a.id}`)).status).toBe(204);
    const free = await s.send('put', `${base(s)}/playbooks/${b.id}/types`, {
      ticketTypes: ['chore', 'bug'],
    });
    expect(PlaybookDtoSchema.parse(free.body).ticketTypes).toEqual(['bug', 'chore']);
  });

  it('refuses a thirteenth playbook', async () => {
    const s = await setupBoard();
    // "Default workflow" takes the first slot when the first playbook is added.
    for (let i = 0; i < MAX_PLAYBOOKS - 1; i += 1) await create(s, `P${i}`);
    const res = await s.send('post', `${base(s)}/playbooks`, { name: 'one more', graph: LOOP });
    expect(res.status).toBe(409);
    expect(code(res)).toBe('playbook_limit');
    expect((await list(s)).playbooks).toHaveLength(MAX_PLAYBOOKS);
  });

  it('refuses a name used already, ignoring case, and a bad body, and saves nothing', async () => {
    const s = await setupBoard();
    await create(s, 'Alpha');
    const dup = await s.send('post', `${base(s)}/playbooks`, { name: 'aLPHA', graph: LOOP });
    expect(dup.status).toBe(409);
    expect(code(dup)).toBe('playbook_name_taken');
    const bodies: object[] = [
      { graph: LOOP },
      { name: '', graph: LOOP },
      { name: 'x'.repeat(41), graph: LOOP },
      { name: 'Ok' },
      { name: 'Ok', graph: LOOP, isDefault: true },
      { name: 'Ok', graph: LOOP, ticketTypes: ['bug', 'bug'] },
    ];
    for (const body of bodies) {
      const res = await s.send('post', `${base(s)}/playbooks`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const patchEmpty = await s.send('patch', `${base(s)}/playbooks/x`, {});
    expect([400, 404]).toContain(patchEmpty.status);
    expect((await list(s)).playbooks.map((p) => p.name)).toEqual(['Default workflow', 'Alpha']);
  });

  it('refuses a graph with an error as 422 workflow_invalid, in create and in the graph PUT', async () => {
    const s = await setupBoard();
    const broken: WorkflowGraphV3 = { ...LOOP, edges: [] };
    const res = await s.send('post', `${base(s)}/playbooks`, { name: 'Broken', graph: broken });
    expect(res.status).toBe(422);
    expect(code(res)).toBe('workflow_invalid');
    expect(repos(s).playbooks.count(s.project.id)).toBe(0);
    const made = await create(s, 'Fine');
    const put = await s.send('put', `${base(s)}/playbooks/${made.id}/graph`, { graph: broken });
    expect(put.status).toBe(422);
    expect(repos(s).playbooks.get(s.project.id, made.id)?.graph).toEqual(LOOP);
  });

  it("reads and saves one playbook's graph for the editor", async () => {
    const s = await setupBoard();
    const made = await create(s, 'Loop');
    const got = WorkflowGraphDtoSchema.parse(
      (await s.get(`${base(s)}/playbooks/${made.id}/graph`)).body,
    );
    expect(got).toMatchObject({ graph: LOOP, stored: 'v3' });
    const put = await s.send('put', `${base(s)}/playbooks/${made.id}/graph`, {
      graph: migrateWorkflowV2(workflowTemplate('lead-only')),
    });
    expect(WorkflowGraphDtoSchema.parse(put.body).graph).toEqual(
      migrateWorkflowV2(workflowTemplate('lead-only')),
    );
    expect(repos(s).playbooks.get(s.project.id, made.id)?.name).toBe('Loop');
  });

  it('needs the CSRF token on every write, and a wrong one saves nothing', async () => {
    const s = await setupBoard();
    const made = await create(s, 'Loop');
    const p = `${base(s)}/playbooks`;
    const attempts = [
      request(s.app).post(p).send({ name: 'X', graph: LOOP }),
      request(s.app).patch(`${p}/${made.id}`).send({ name: 'X' }),
      request(s.app).delete(`${p}/${made.id}`),
      request(s.app)
        .put(`${p}/${made.id}/types`)
        .send({ ticketTypes: ['bug'] }),
      request(s.app).post(`${p}/${made.id}/default`),
      request(s.app).put(`${p}/${made.id}/graph`).send({ graph: LEAD_ONLY }),
    ];
    for (const attempt of attempts) {
      const res = await attempt;
      expect(res.status).toBe(403);
      expect(code(res)).toBe('csrf_missing');
    }
    const wrong = await request(s.app).delete(`${p}/${made.id}`).set(CSRF_HEADER, 'f'.repeat(64));
    expect(wrong.status).toBe(403);
    expect(code(wrong)).toBe('csrf_invalid');
    expect(repos(s).playbooks.get(s.project.id, made.id)).toBeDefined();
    expect((await list(s)).playbooks.map((x) => x.name)).toEqual(['Default workflow', 'Loop']);
  });
});

describe('the workflow routes are the default playbook (ADR-0046 §11)', () => {
  it('makes the default playbook from a stored version 3 graph on first read, losslessly', async () => {
    const s = await setupBoard();
    repos(s).workflow.putGraph(s.project.id, LOOP);
    const row = s.db.connection.prepare('SELECT * FROM project_workflow').get();
    const got = WorkflowGraphDtoSchema.parse((await s.get(`${base(s)}/workflow-graph`)).body);
    expect(got).toMatchObject({ stored: 'v3', graph: LOOP });
    const listed = await list(s);
    expect(listed.playbooks).toHaveLength(1);
    expect(listed.playbooks[0]).toMatchObject({ name: 'Default workflow', isDefault: true });
    // Again: nothing new, and project_workflow is exactly as it was.
    await s.get(`${base(s)}/workflow-graph`);
    expect(repos(s).playbooks.count(s.project.id)).toBe(1);
    expect(s.db.connection.prepare('SELECT * FROM project_workflow').get()).toEqual(row);
  });

  it('migrates a stored version 2 graph when it makes the default', async () => {
    const s = await setupBoard();
    const v2 = workflowTemplate('reviewer-helper-loop');
    s.db.connection
      .prepare('INSERT INTO project_workflow (project_id, workflow, updated_at) VALUES (?, ?, ?)')
      .run(s.project.id, JSON.stringify({ version: 2, graph: v2 }), '2026-11-01T00:00:00.000Z');
    const got = WorkflowGraphDtoSchema.parse((await s.get(`${base(s)}/workflow-graph`)).body);
    expect(got).toMatchObject({ stored: 'v3', graph: migrateWorkflowV2(v2) });
  });

  it('does not make one for a version 1 workflow or none: the graph follows the project mode', async () => {
    const s = await setupBoard();
    await projectMode(s, 'manual');
    const manual = WorkflowGraphDtoSchema.parse((await s.get(`${base(s)}/workflow-graph`)).body);
    expect(manual.stored).toBe('default');
    expect(repos(s).playbooks.count(s.project.id)).toBe(0);
    await projectMode(s, 'full-auto');
    const full = WorkflowGraphDtoSchema.parse((await s.get(`${base(s)}/workflow-graph`)).body);
    expect(full.stored).toBe('default');
    expect(full.graph).not.toEqual(manual.graph);
    // The next Start builds from the mode it has then, as 0.5.0 did.
    const runId = await start(s, 'feature');
    expect(snapshotOf(s, runId)?.graph).toEqual(specialiseForTicket(full.graph, 'feature').graph);
    expect((await run(s, runId)).playbook).toEqual({ id: null, name: null, source: 'default' });
    expect(repos(s).playbooks.count(s.project.id)).toBe(0);
  });

  it('the first PUT is the first save: it freezes the graph, and later PUTs edit that playbook', async () => {
    const s = await setupBoard();
    s.notices.length = 0;
    const first = await s.send('put', `${base(s)}/workflow-graph`, { graph: LOOP });
    expect(first.status).toBe(200);
    expect(s.notices.some((n) => n.kind === 'projects-changed')).toBe(true);
    const one = repos(s).playbooks.getDefault(s.project.id);
    expect(one).toMatchObject({ name: 'Default workflow', graph: LOOP });
    await s.send('put', `${base(s)}/workflow-graph`, { graph: LEAD_ONLY });
    const two = repos(s).playbooks.getDefault(s.project.id);
    expect(two?.id).toBe(one?.id);
    expect(two?.graph).toEqual(LEAD_ONLY);
    expect(repos(s).playbooks.count(s.project.id)).toBe(1);
    // A mode change no longer reaches the graph: it is the playbook now.
    await projectMode(s, 'full-auto');
    const after = WorkflowGraphDtoSchema.parse((await s.get(`${base(s)}/workflow-graph`)).body);
    expect(after).toMatchObject({ stored: 'v3', graph: LEAD_ONLY });
    expect(repos(s).workflow.isStored(s.project.id)).toBe(false);
  });

  it('the workflow-graph PUT edits the default playbook, not another one', async () => {
    const s = await setupBoard();
    const a = await create(s, 'Alpha');
    await s.send('post', `${base(s)}/playbooks/${a.id}/default`);
    await s.send('put', `${base(s)}/workflow-graph`, { graph: LEAD_ONLY });
    expect(repos(s).playbooks.get(s.project.id, a.id)?.graph).toEqual(LEAD_ONLY);
    const other = (await list(s)).playbooks.find((p) => p.name === 'Default workflow');
    expect(repos(s).playbooks.get(s.project.id, other?.id ?? '')?.graph).not.toEqual(LEAD_ONLY);
  });

  it('validate writes nothing', async () => {
    const s = await setupBoard();
    const res = await s.send('post', `${base(s)}/workflow-graph/validate`, { graph: LOOP });
    expect(res.status).toBe(200);
    expect(repos(s).playbooks.count(s.project.id)).toBe(0);
    expect(repos(s).workflow.isStored(s.project.id)).toBe(false);
  });

  it('keeps the version 1 routes working after a playbook is saved (ADR-0046 §11.3)', async () => {
    const s = await setupBoard();
    const stages = defaultProjectWorkflow(s.project.id, s.project.createdAt).stages;
    const v1 = { plannerMode: 'lead' as const, stages };
    repos(s).workflow.put({ projectId: s.project.id, ...v1 });
    expect((await s.get(`${base(s)}/workflow`)).status).toBe(200);
    // The default made from the project's version 1 setup still answers for it.
    await create(s, 'Quick fix', LEAD_ONLY);
    expect((await s.get(`${base(s)}/workflow`)).status).toBe(200);
    // The PUT is not refused: it converts and replaces the default playbook's graph.
    const changed = { plannerMode: 'separate' as const, stages };
    const put = await s.send('put', `${base(s)}/workflow`, changed);
    expect(put.status).toBe(200);
    const def = repos(s).playbooks.getDefault(s.project.id);
    expect(def?.graph).toEqual(migrateWorkflowV1ToV3(changed, { projectMode: 'auto-edits' }));
    // And the GET now answers with what that PUT saved, the other playbooks untouched.
    const get = await s.get(`${base(s)}/workflow`);
    expect(get.status).toBe(200);
    expect((get.body as { workflow: { plannerMode: string } }).workflow.plannerMode).toBe(
      'separate',
    );
    expect((await list(s)).playbooks.map((p) => p.name)).toEqual(['Default workflow', 'Quick fix']);
    // project_workflow still holds the row 0.5.0 left.
    expect(repos(s).workflow.get(s.project.id)?.plannerMode).toBe('lead');
  });

  it('answers the version 1 GET with 409 over a default playbook that has no version 1 setup', async () => {
    const s = await setupBoard();
    repos(s).workflow.putGraph(s.project.id, LOOP);
    const get = await s.get(`${base(s)}/workflow`);
    expect([get.status, code(get)]).toEqual([409, 'workflow_is_graph']);
  });

  it('a refused first create leaves the project with no playbook (one transaction)', async () => {
    const s = await setupBoard();
    await projectMode(s, 'manual');
    const refused = await s.send('post', `${base(s)}/playbooks`, {
      name: 'default WORKFLOW',
      graph: LOOP,
    });
    expect([refused.status, code(refused)]).toEqual([409, 'playbook_name_taken']);
    expect(repos(s).playbooks.count(s.project.id)).toBe(0);
    // Still computed with the project's mode, so a mode change still moves the next run's graph.
    const before = await s.workflow.effective(s.project.id);
    await projectMode(s, 'full-auto');
    const after = await s.workflow.effective(s.project.id);
    expect(after.graph).not.toEqual(before.graph);
    expect(after.stored).toBe('default');
    // A bad body and a bad graph leave nothing either.
    const bad = await s.send('post', `${base(s)}/playbooks`, { name: 'Ok' });
    expect(bad.status).toBe(400);
    expect(repos(s).playbooks.count(s.project.id)).toBe(0);
  });

  it('refuses the other writes on a project with no playbook without making one', async () => {
    const s = await setupBoard();
    const ghost = '00000000-0000-4000-8000-000000000000';
    const results = [
      await s.send('patch', `${base(s)}/playbooks/${ghost}`, { name: 'X' }),
      await s.send('put', `${base(s)}/playbooks/${ghost}/types`, { ticketTypes: ['bug'] }),
      await s.send('post', `${base(s)}/playbooks/${ghost}/default`, {}),
      await s.send('delete', `${base(s)}/playbooks/${ghost}`),
      await s.send('put', `${base(s)}/playbooks/${ghost}/graph`, { graph: LOOP }),
    ];
    expect(results.map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
    expect(repos(s).playbooks.count(s.project.id)).toBe(0);
  });

  it('the version 1 PUT is the first save too, with the mode at that moment', async () => {
    const s = await setupBoard();
    await projectMode(s, 'full-auto');
    const stages = defaultProjectWorkflow(s.project.id, s.project.createdAt).stages;
    const body = { plannerMode: 'lead' as const, stages };
    expect((await s.send('put', `${base(s)}/workflow`, body)).status).toBe(200);
    const def = repos(s).playbooks.getDefault(s.project.id);
    expect(def?.name).toBe('Default workflow');
    const converted = migrateWorkflowV1ToV3(body, { projectMode: 'full-auto' });
    expect(def?.graph).toEqual(converted);
    // A later mode change does not move it.
    await projectMode(s, 'manual');
    expect(repos(s).playbooks.getDefault(s.project.id)?.graph).toEqual(converted);
  });
});

describe('a run follows one playbook, recorded on the run (ADR-0046 §2)', () => {
  it("picks the owner's choice, else the type's mapping, else the default", async () => {
    const s = await setupBoard({ files: FILES });
    const quick = await create(s, 'Quick fix', LEAD_ONLY, { ticketTypes: ['bug'] });
    const loop = await create(s, 'Loop', LOOP);
    const def = (await list(s)).playbooks.find((p) => p.isDefault);

    const bug = await run(s, await start(s, 'bug'));
    expect(bug.playbook).toEqual({ id: quick.id, name: 'Quick fix', source: 'mapping' });

    const feature = await run(s, await start(s, 'feature'));
    expect(feature.playbook).toEqual({
      id: def?.id,
      name: 'Default workflow',
      source: 'default',
    });

    // The owner's pick wins over the mapping.
    const picked = await run(s, await start(s, 'bug', { playbookId: loop.id }));
    expect(picked.playbook).toEqual({ id: loop.id, name: 'Loop', source: 'owner' });
  });

  it("snapshots the playbook's graph, specialised for the ticket's type, as the run's graph", async () => {
    const s = await setupBoard({ files: FILES });
    const bdd = workflowTemplateV3('bdd');
    const made = await create(s, 'BDD', bdd);
    for (const type of ['feature', 'bug'] as const) {
      const runId = await start(s, type, { playbookId: made.id });
      expect(snapshotOf(s, runId)?.graph).toEqual(specialiseForTicket(bdd, type).graph);
    }
  });

  it('keeps the name it had at Start when the playbook is renamed, edited or removed', async () => {
    const s = await setupBoard({ files: FILES });
    const made = await create(s, 'Loop');
    const runId = await start(s, 'feature', { playbookId: made.id });
    const graphThen = snapshotOf(s, runId)?.graph;
    await s.send('patch', `${base(s)}/playbooks/${made.id}`, { name: 'Renamed' });
    await s.send('put', `${base(s)}/playbooks/${made.id}/graph`, { graph: LEAD_ONLY });
    expect((await run(s, runId)).playbook).toEqual({ id: made.id, name: 'Loop', source: 'owner' });
    expect(snapshotOf(s, runId)?.graph).toEqual(graphThen);
    expect((await s.send('delete', `${base(s)}/playbooks/${made.id}`)).status).toBe(204);
    expect((await run(s, runId)).playbook).toEqual({ id: made.id, name: 'Loop', source: 'owner' });
    expect(snapshotOf(s, runId)?.graph).toEqual(graphThen);
  });

  it('refuses an unknown or foreign playbook id with a 404 and starts nothing', async () => {
    const s = await setupBoard({ files: FILES });
    const other = s.repos.projects.insert({ name: 'other', rootPath: '/home/user/other' });
    const theirs = repos(s).playbooks.create({ projectId: other.id, name: 'Theirs', graph: LOOP });
    const ticket = await s.createTicket('A feature', { type: 'feature' });
    await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' });
    for (const playbookId of ['nope', theirs.id]) {
      const res = await s.post(`/api/tickets/${ticket.id}/start`, { playbookId });
      expect(res.status).toBe(404);
      expect(code(res)).toBe('playbook_not_found');
    }
    expect((await s.detail(ticket.id)).ticket.status).toBe('READY');
    expect(s.fake.agents).toHaveLength(0);
  });

  it('refuses a named playbook for a project that has none yet', async () => {
    const s = await setupBoard({ files: FILES });
    const ticket = await s.createTicket('A feature');
    await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' });
    const res = await s.post(`/api/tickets/${ticket.id}/start`, { playbookId: 'abc' });
    expect(res.status).toBe(404);
  });
});

/*
 * ADR-0046 §10.4, the differential test: for an existing 0.5.0 project, the run the playbook path
 * snapshots is value-equal to the one the 0.5.0 code builds. The old path is reproduced from its
 * own pieces (`effectiveWorkflow` over the stored row, `specialiseForTicket`), which this change
 * does not touch; the new path is a real Start through the routes.
 */
describe('Strict: the playbook path builds the 0.5.0 snapshot (ADR-0046 §10.4)', () => {
  const TYPES: TicketType[] = ['feature', 'bug', 'chore', 'harness'];
  const MODES: ApprovalMode[] = ['manual', 'auto-edits', 'full-auto'];

  for (const id of WORKFLOW_TEMPLATE_IDS) {
    for (const planner of [false, true]) {
      it(`${id}${planner ? ' with a planner' : ''}: a stored graph, every ticket type`, async () => {
        const s = await setupBoard({ files: FILES });
        const graph = workflowTemplateV3(id, { planner });
        // The project as 0.5.0 left it: the graph in project_workflow, no playbook.
        repos(s).workflow.putGraph(s.project.id, graph);
        const stored = repos(s).workflow.stored(s.project.id);
        if (stored === undefined) throw new Error('no project');
        for (const type of TYPES) {
          const oldGraph = specialiseForTicket(
            effectiveWorkflow(stored, 'manual').graph,
            type,
          ).graph;
          const runId = await start(s, type);
          const snap = snapshotOf(s, runId);
          expect(snap?.graph, type).toEqual(oldGraph);
          expect((await run(s, runId)).playbook?.source).toBe('default');
        }
        // And the legacy row is where it was.
        expect(repos(s).workflow.stored(s.project.id)).toEqual(stored);
      });
    }
  }

  for (const mode of MODES) {
    it(`a project with no saved workflow, project mode ${mode}: computed at Start, as before`, async () => {
      const s = await setupBoard({ files: FILES });
      await projectMode(s, mode);
      const stored = repos(s).workflow.stored(s.project.id);
      if (stored === undefined) throw new Error('no project');
      for (const type of TYPES) {
        const oldGraph = specialiseForTicket(effectiveWorkflow(stored, mode).graph, type).graph;
        const runId = await start(s, type);
        expect(snapshotOf(s, runId)?.graph, type).toEqual(oldGraph);
        expect((await run(s, runId)).playbook).toEqual({ id: null, name: null, source: 'default' });
      }
      expect(repos(s).playbooks.count(s.project.id)).toBe(0);
    });
  }

  for (const mode of MODES) {
    it(`a stored version 1 row, project mode ${mode}: computed at each Start, across a mode change`, async () => {
      const s = await setupBoard({ files: FILES });
      const stages = defaultProjectWorkflow(s.project.id, s.project.createdAt).stages;
      const v1 = { plannerMode: 'separate' as const, stages };
      repos(s).workflow.put({ projectId: s.project.id, ...v1 });
      const other = MODES.find((m) => m !== mode) ?? 'manual';
      for (const projectModeNow of [mode, other]) {
        await projectMode(s, projectModeNow);
        const stored = repos(s).workflow.stored(s.project.id);
        if (stored === undefined) throw new Error('no project');
        for (const type of TYPES) {
          const oldGraph = specialiseForTicket(
            effectiveWorkflow(stored, projectModeNow).graph,
            type,
          ).graph;
          const runId = await start(s, type);
          expect(snapshotOf(s, runId)?.graph, `${projectModeNow} ${type}`).toEqual(oldGraph);
          expect((await run(s, runId)).playbook).toEqual({
            id: null,
            name: null,
            source: 'default',
          });
        }
      }
      // Nothing was materialised, and the row is where it was.
      expect(repos(s).playbooks.count(s.project.id)).toBe(0);
      expect(repos(s).workflow.get(s.project.id)?.plannerMode).toBe('separate');
    });
  }

  it('graph context and run options are the same too', async () => {
    const s = await setupBoard({ files: FILES });
    repos(s).workflow.putGraph(s.project.id, LOOP);
    const runId = await start(s, 'feature', { maxReworkRounds: 1, approvalMode: 'manual' });
    // What 0.5.0 compiled with: the project's mode, the run's ceiling, the project's helper limit.
    expect(snapshotOf(s, runId)?.graphContext).toEqual({
      projectMode: 'auto-edits',
      approvalCeilings: ['manual'],
      maxReworkRounds: 1,
      maxConcurrentHelpers: 3,
    });
  });
});
