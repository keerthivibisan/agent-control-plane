import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PROJECT_LEAD_MAX_EVENT_ATTEMPTS,
  workflowTemplateV3,
  type WorkflowGraphV3,
} from '@acp/core';
import {
  CSRF_HEADER,
  ErrorDtoSchema,
  PROJECT_LEAD_VIEW_TURNS,
  ProjectLeadDtoSchema,
} from '@acp/core/api';
import {
  createOrchestrationRepositories,
  createProjectLeadRepositories,
  createRepositories,
  createWorkspaceRepositories,
  openDatabase,
  type AcpDatabase,
} from '@acp/db';
import { createApp } from '../../src/app.js';
import { errorHandler, notFoundHandler, requestId } from '../../src/http/middleware.js';
import {
  createProjectLeadStore,
  type ProjectLeadStoreDeps,
} from '../../src/lead/project-lead-store.js';
import type { LogFields, Logger } from '../../src/logger.js';
import { silentLogger } from '../../src/logger.js';
import { createProjectLeadRouter } from '../../src/routes/project-lead.js';
import { setupControl } from '../control/helpers.js';

/*
 * ADR-0044 (proposed), first slice: the standing project lead's routes over the real store and a
 * real temp-file database. Nothing starts a lead session. Synthetic data only.
 */

const TOKEN = 'd'.repeat(64);
const dirs: string[] = [];
const dbs: AcpDatabase[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(
  options: {
    vm?: boolean;
    graph?: WorkflowGraphV3;
    dispatch?: boolean;
    usageOf?: ProjectLeadStoreDeps['usageOf'];
    workingTicketOf?: ProjectLeadStoreDeps['workingTicketOf'];
    openRun?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-lead-test-'));
  dirs.push(dir);
  const db = openDatabase(join(dir, 'acp.sqlite'));
  dbs.push(db);
  const repos = createRepositories(db);
  const ws = createWorkspaceRepositories(db);
  const lead = createProjectLeadRepositories(db);
  const project = repos.projects.insert({ name: 'web', rootPath: '/home/user/web' });
  if (options.vm ?? true) {
    ws.projectVm.insert({
      projectId: project.id,
      name: `acp-p-${project.id}`,
      memoryMiB: 3072,
      workspace: join(dir, 'projects', project.id),
    });
  }
  const state = {
    graph: options.graph ?? workflowTemplateV3('todays-setup', { planner: true }),
    openRun: options.openRun ?? false,
  };
  const applied: WorkflowGraphV3[] = [];
  const logged: { message: string; fields: LogFields | undefined }[] = [];
  const logger: Logger = { log: (_level, message, fields) => logged.push({ message, fields }) };
  const switched = { count: 0 };
  const recorded = { count: 0 };
  const store = createProjectLeadStore({
    repos: lead,
    vm: ws.projectVm,
    projects: repos.projects,
    workflowOf: () => Promise.resolve({ graph: state.graph }),
    onSwitch: () => switched.count++,
    ...(options.dispatch !== undefined && { dispatch: () => options.dispatch === true }),
    onRecorded: () => recorded.count++,
    applyGraph: (_projectId, graph) => {
      applied.push(graph);
      state.graph = graph;
      return Promise.resolve();
    },
    hasOpenRun: () => state.openRun,
    ...(options.usageOf !== undefined && { usageOf: options.usageOf }),
    ...(options.workingTicketOf !== undefined && { workingTicketOf: options.workingTicketOf }),
    logger,
  });
  const app = express();
  app.use(requestId);
  app.use('/api', createProjectLeadRouter(store, TOKEN));
  app.use('/api', notFoundHandler);
  app.use(errorHandler(silentLogger));
  const url = `/api/projects/${project.id}/lead`;
  return { db, repos, ws, lead, project, state, applied, logged, switched, recorded, app, url };
}

/** A workflow the lead cannot serve: the lead block is gone (ADR-0046 step B keeps only these). */
function withoutLead(): WorkflowGraphV3 {
  const base = workflowTemplateV3('todays-setup', { planner: true });
  const gone = new Set(base.nodes.filter((n) => n.type === 'lead').map((n) => n.id));
  return {
    ...base,
    nodes: base.nodes.filter((n) => !gone.has(n.id)),
    edges: base.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to)),
  };
}

function expectError(res: { status: number; body: unknown }, status: number, code: string) {
  expect(res.status).toBe(status);
  const error = ErrorDtoSchema.parse(res.body).error;
  expect(error.code).toBe(code);
  return error;
}

const rows = (db: AcpDatabase, table: string) =>
  db.connection.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number;

describe('GET /projects/:id/lead', () => {
  it('shows an idle lead that is off, and says nothing is dispatched, without making a row', async () => {
    const s = setup();
    const res = await request(s.app).get(s.url);
    expect(res.status).toBe(200);
    expect(ProjectLeadDtoSchema.parse(res.body)).toEqual({
      projectId: s.project.id,
      enabled: false,
      dispatch: 'disabled',
      state: 'idle',
      needsContinue: false,
      flowIssues: [],
      hasVm: true,
      notes: [],
      notesBytes: 0,
      notesMaxBytes: 8192,
      openQuestions: [],
      queue: {
        queuedEvents: 0,
        claimedEvents: 0,
        blockedEvents: 0,
        queuedTickets: 0,
        admittedTicketId: null,
      },
      latestTurn: null,
      turns: [],
    });
    expect(rows(s.db, 'project_leads')).toBe(0);
  });

  it('is a 404 for an unknown project', async () => {
    const s = setup();
    expectError(await request(s.app).get('/api/projects/nope/lead'), 404, 'not_found');
  });

  it('reports why the workflow is not supported, and whether the project has a VM', async () => {
    const s = setup({ vm: false, graph: withoutLead() });
    const body = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
    expect(body.hasVm).toBe(false);
    expect(body.flowIssues).toContain(
      'The workflow has no lead block; the standing lead needs one.',
    );
  });

  it('supports a workflow with no separate planner (ADR-0046 step B)', async () => {
    const s = setup({ graph: workflowTemplateV3('todays-setup', { planner: false }) });
    const body = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
    expect(body.flowIssues).toEqual([]);
  });

  it('shows the notes, open questions, queue counts and the latest turn', async () => {
    const s = setup();
    const lead = s.lead.leads.ensure(s.project.id);
    s.lead.notes.add(lead.id, { text: 'Use pnpm.', author: 'lead' });
    s.lead.questions.add(lead.id, { recipient: 'owner', question: 'Which database?' });
    const closed = s.lead.questions.add(lead.id, { recipient: 'owner', question: 'Old one?' });
    s.lead.questions.answer(lead.id, closed.id, 'Done.');
    const body = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
    expect(body.notes.map((n) => n.text)).toEqual(['Use pnpm.']);
    expect(body.notesBytes).toBe(9);
    expect(body.openQuestions.map((q) => q.question)).toEqual(['Which database?']);
  });

  it('counts the tickets waiting in the start queue (ADR-0048 §1)', async () => {
    const s = setup();
    const lead = s.lead.leads.ensure(s.project.id);
    s.ws.projectSetup.upsert({
      projectId: s.project.id,
      projectKey: 'WEB',
      planFirst: true,
      maxConcurrentHelpers: 3,
      maxDepth: 1,
      defaultBudgetTokensPerAgent: 500_000,
      model: null,
      allowlist: { editInOwnWorktree: false, runHarnessChecks: true },
      contextFiles: ['CLAUDE.md'],
    });
    for (const title of ['Dark mode', 'Light mode', 'Contrast']) {
      const ticket = s.ws.tickets.insert({ projectId: s.project.id, title });
      const queued = s.lead.startRequests.enqueue(lead.id, ticket.id);
      if (title === 'Contrast') s.lead.startRequests.cancel(lead.id, queued.id, 'Not now.');
    }
    const body = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
    expect(body.queue.queuedTickets).toBe(2);
  });
});

describe('PUT /projects/:id/lead/settings', () => {
  const put = (s: ReturnType<typeof setup>, body: unknown, token: string | null = TOKEN) => {
    const r = request(s.app).put(`${s.url}/settings`);
    if (token !== null) r.set(CSRF_HEADER, token);
    return r.send(body as object);
  };

  it('needs the CSRF token and changes nothing without it', async () => {
    const s = setup();
    expect(expectError(await put(s, { enabled: true }, null), 403, 'csrf_missing').code).toBe(
      'csrf_missing',
    );
    expectError(await put(s, { enabled: true }, 'x'.repeat(64)), 403, 'csrf_invalid');
    expect(rows(s.db, 'project_leads')).toBe(0);
  });

  it('turns the lead on for a VM project with the simple flow; nothing is dispatched', async () => {
    const s = setup();
    const res = await put(s, { enabled: true });
    expect(res.status).toBe(200);
    expect(ProjectLeadDtoSchema.parse(res.body)).toMatchObject({
      enabled: true,
      dispatch: 'disabled',
      state: 'idle',
      hasVm: true,
    });
    expect(s.lead.leads.get(s.project.id)?.enabled).toBe(true);
    // A switch is a setting: no event, no turn, no run.
    expect(rows(s.db, 'project_lead_events')).toBe(0);
    expect(rows(s.db, 'project_lead_turns')).toBe(0);
    expect(rows(s.db, 'orchestration_runs')).toBe(0);
  });

  it('tells the session scheduler when the switch changes, and not when it is refused', async () => {
    const s = setup();
    await put(s, { enabled: true });
    expect(s.switched.count).toBe(1);
    expect(s.lead.leads.anyEnabled()).toBe(true);
    await put(s, { enabled: false });
    expect(s.switched.count).toBe(2);
    expect(s.lead.leads.anyEnabled()).toBe(false);
    const refused = setup({ vm: false });
    await put(refused, { enabled: true });
    expect(refused.switched.count).toBe(0);
  });

  it('refuses a project without a VM, with a plain sentence, and makes no lead', async () => {
    const s = setup({ vm: false });
    const error = expectError(await put(s, { enabled: true }), 409, 'lead_needs_vm');
    expect(error.message).toBe(
      "The project lead works inside the project's VM. Create the VM first.",
    );
    expect(rows(s.db, 'project_leads')).toBe(0);
  });

  it('refuses a workflow the lead does not support, and names the first reason', async () => {
    const s = setup({ graph: withoutLead() });
    const error = expectError(await put(s, { enabled: true }), 409, 'lead_workflow_unsupported');
    expect(error.message).toMatch(
      /^This project's workflow is one the project lead cannot serve\. \S/,
    );
    expect(error.message).toContain('has no single role from its arrows');
    expect(rows(s.db, 'project_leads')).toBe(0);
  });

  it('always lets the owner turn it off, whatever the VM and the workflow are now', async () => {
    const s = setup();
    await put(s, { enabled: true });
    s.ws.projectVm.remove(s.project.id);
    s.state.graph = workflowTemplateV3('todays-setup', { planner: false });
    const res = await put(s, { enabled: false });
    expect(res.status).toBe(200);
    expect(ProjectLeadDtoSchema.parse(res.body)).toMatchObject({ enabled: false, hasVm: false });
    expect(s.lead.leads.get(s.project.id)?.enabled).toBe(false);
  });

  it('is a 404 for an unknown project and a 400 for a body that is not the setting', async () => {
    const s = setup();
    const res = await request(s.app)
      .put('/api/projects/nope/lead/settings')
      .set(CSRF_HEADER, TOKEN)
      .send({ enabled: true });
    expectError(res, 404, 'not_found');
    for (const body of [{}, { enabled: 'yes' }, { enabled: true, paused: false }, []]) {
      expectError(await put(s, body), 400, 'invalid_request');
    }
    expect(rows(s.db, 'project_leads')).toBe(0);
  });
});

describe('the owner edits and deletes what the lead stored', () => {
  function withNote(text = 'Use pnpm.') {
    const s = setup();
    const lead = s.lead.leads.ensure(s.project.id);
    const note = s.lead.notes.add(lead.id, { text, author: 'lead', sources: [{ ticketId: 't1' }] });
    return { ...s, leadId: lead.id, note, noteUrl: `${s.url}/notes/${note.id}` };
  }

  it('a note edit needs the CSRF token', async () => {
    const s = withNote();
    const res = await request(s.app).put(s.noteUrl).send({ text: 'changed' });
    expectError(res, 403, 'csrf_missing');
    expect(s.lead.notes.get(s.leadId, s.note.id)?.text).toBe('Use pnpm.');
  });

  it("a note edit becomes the owner's text and keeps the note's sources", async () => {
    const s = withNote();
    const res = await request(s.app)
      .put(s.noteUrl)
      .set(CSRF_HEADER, TOKEN)
      .send({ text: 'Use pnpm 10.' });
    expect(res.status).toBe(200);
    const body = ProjectLeadDtoSchema.parse(res.body);
    expect(body.notes).toHaveLength(1);
    expect(body.notes[0]).toMatchObject({
      text: 'Use pnpm 10.',
      author: 'owner',
      sources: [{ ticketId: 't1' }],
    });
    expect(body.notesBytes).toBe(12);
  });

  it('a note edit refuses bad text with a 400 and an unknown note with a 404', async () => {
    const s = withNote();
    for (const text of ['', '   ', 'x'.repeat(1001), 'a\u001bb']) {
      const res = await request(s.app).put(s.noteUrl).set(CSRF_HEADER, TOKEN).send({ text });
      expectError(res, 400, 'invalid_request');
    }
    const extra = await request(s.app)
      .put(s.noteUrl)
      .set(CSRF_HEADER, TOKEN)
      .send({ text: 'ok', author: 'lead' });
    expectError(extra, 400, 'invalid_request');
    const missing = await request(s.app)
      .put(`${s.url}/notes/no-such-note`)
      .set(CSRF_HEADER, TOKEN)
      .send({ text: 'ok' });
    expectError(missing, 404, 'not_found');
    expect(s.lead.notes.get(s.leadId, s.note.id)?.text).toBe('Use pnpm.');
  });

  it('a note edit that would put the notes over 8 KiB is a 409 with a plain sentence', async () => {
    const s = withNote();
    for (let i = 0; i < 8; i += 1)
      s.lead.notes.add(s.leadId, { text: 'x'.repeat(1000), author: 'lead' });
    const res = await request(s.app)
      .put(s.noteUrl)
      .set(CSRF_HEADER, TOKEN)
      .send({ text: 'y'.repeat(1000) });
    const error = expectError(res, 409, 'lead_notes_full');
    expect(error.message).toBe('The notes would be over their size limit. Shorten them first.');
    expect(s.lead.notes.get(s.leadId, s.note.id)?.text).toBe('Use pnpm.');
  });

  it('a note of a project that has no lead yet is a 404, and makes no lead', async () => {
    const s = setup();
    const res = await request(s.app)
      .put(`${s.url}/notes/n1`)
      .set(CSRF_HEADER, TOKEN)
      .send({ text: 'ok' });
    expectError(res, 404, 'not_found');
    const del = await request(s.app).delete(`${s.url}/notes/n1`).set(CSRF_HEADER, TOKEN);
    expectError(del, 404, 'not_found');
    expect(rows(s.db, 'project_leads')).toBe(0);
  });

  it('a note delete needs the CSRF token, removes the note and answers the lead', async () => {
    const s = withNote();
    expectError(await request(s.app).delete(s.noteUrl), 403, 'csrf_missing');
    expect(s.lead.notes.list(s.leadId)).toHaveLength(1);
    const res = await request(s.app).delete(s.noteUrl).set(CSRF_HEADER, TOKEN);
    expect(res.status).toBe(200);
    expect(ProjectLeadDtoSchema.parse(res.body).notes).toEqual([]);
    expectError(await request(s.app).delete(s.noteUrl).set(CSRF_HEADER, TOKEN), 404, 'not_found');
  });

  it('cannot reach a note of another project', async () => {
    const s = withNote();
    const other = s.repos.projects.insert({ name: 'api', rootPath: '/home/user/api' });
    const otherLead = s.lead.leads.ensure(other.id);
    const theirs = s.lead.notes.add(otherLead.id, { text: 'Theirs.', author: 'lead' });
    const res = await request(s.app).delete(`${s.url}/notes/${theirs.id}`).set(CSRF_HEADER, TOKEN);
    expectError(res, 404, 'not_found');
    const edit = await request(s.app)
      .put(`${s.url}/notes/${theirs.id}`)
      .set(CSRF_HEADER, TOKEN)
      .send({ text: 'hijacked' });
    expectError(edit, 404, 'not_found');
    expect(s.lead.notes.get(otherLead.id, theirs.id)?.text).toBe('Theirs.');
  });

  it('a question delete needs the CSRF token and removes the stored question', async () => {
    const s = withNote();
    const question = s.lead.questions.add(s.leadId, { recipient: 'owner', question: 'Why?' });
    const url = `${s.url}/questions/${question.id}`;
    expectError(await request(s.app).delete(url), 403, 'csrf_missing');
    expect(s.lead.questions.get(s.leadId, question.id)).toBeDefined();
    const res = await request(s.app).delete(url).set(CSRF_HEADER, TOKEN);
    expect(res.status).toBe(200);
    expect(ProjectLeadDtoSchema.parse(res.body).openQuestions).toEqual([]);
    expectError(await request(s.app).delete(url).set(CSRF_HEADER, TOKEN), 404, 'not_found');
  });
});

describe('POST /projects/:id/lead/questions/:questionId/answer', () => {
  /** A lead that is on, with a ticket's run and an open question the lead asked about it. */
  function withQuestion(options: { dispatch?: boolean; leadOn?: boolean } = {}) {
    const s = setup(options);
    const lead = s.lead.leads.setEnabled(s.project.id, options.leadOn ?? true);
    s.ws.projectSetup.upsert({
      projectId: s.project.id,
      projectKey: 'WEB',
      planFirst: true,
      maxConcurrentHelpers: 3,
      maxDepth: 1,
      defaultBudgetTokensPerAgent: 500_000,
      model: null,
      allowlist: { editInOwnWorktree: false, runHarnessChecks: true },
      contextFiles: ['CLAUDE.md'],
    });
    const ticket = s.ws.tickets.insert({ projectId: s.project.id, title: 'Dark mode' });
    const run = createOrchestrationRepositories(s.db).runs.insert({
      projectId: s.project.id,
      ticketId: ticket.id,
      title: 'Dark mode',
      budget: { maxTokensPerAgent: 500_000, softCostUsdPerRun: null },
      status: 'PLANNING',
    });
    const question = s.lead.questions.add(lead.id, {
      ticketId: ticket.id,
      runId: run.id,
      recipient: 'owner',
      question: 'Follow the system setting?',
    });
    const url = `${s.url}/questions/${question.id}/answer`;
    return { ...s, leadId: lead.id, ticket, run, question, answerUrl: url };
  }

  it('needs the CSRF token and a plain answer within its cap', async () => {
    const s = withQuestion({ dispatch: true });
    expectError(
      await request(s.app).post(s.answerUrl).send({ answer: 'Yes.' }),
      403,
      'csrf_missing',
    );
    for (const body of [
      {},
      { answer: '' },
      { answer: 'x'.repeat(2001) },
      { answer: 'Yes', x: 1 },
    ]) {
      const res = await request(s.app).post(s.answerUrl).set(CSRF_HEADER, TOKEN).send(body);
      expect(res.status).toBe(400);
    }
    expect(s.lead.questions.get(s.leadId, s.question.id)?.state).toBe('open');
    expect(s.lead.events.list(s.leadId)).toEqual([]);
  });

  it('stores the answer, records one owner_reply event and wakes the lead', async () => {
    const s = withQuestion({ dispatch: true });
    const res = await request(s.app)
      .post(s.answerUrl)
      .set(CSRF_HEADER, TOKEN)
      .send({ answer: 'Yes, follow it.' });
    expect(res.status).toBe(200);
    expect(ProjectLeadDtoSchema.parse(res.body).openQuestions).toEqual([]);
    expect(s.lead.questions.get(s.leadId, s.question.id)).toMatchObject({
      state: 'resolved',
      answer: 'Yes, follow it.',
      delivery: 'pending',
    });
    const events = s.lead.events.list(s.leadId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'owner_reply',
      runId: s.run.id,
      ticketId: s.ticket.id,
      sourceKey: `question:${s.question.id}:answered`,
      state: 'queued',
    });
    expect(s.recorded.count).toBe(1);
    // The event carries ids only: the answer text is not in it.
    expect(JSON.stringify(events)).not.toContain('follow it');
    // Answering again is refused and records nothing more.
    const again = await request(s.app)
      .post(s.answerUrl)
      .set(CSRF_HEADER, TOKEN)
      .send({ answer: 'Changed my mind.' });
    expectError(again, 409, 'question_closed');
    expect(s.lead.events.list(s.leadId)).toHaveLength(1);
    expect(s.recorded.count).toBe(1);
  });

  it('with the dispatch flag off (or absent) stores the answer and records nothing, wakes nothing', async () => {
    for (const dispatch of [false, undefined]) {
      const s = withQuestion(dispatch === undefined ? {} : { dispatch });
      const res = await request(s.app)
        .post(s.answerUrl)
        .set(CSRF_HEADER, TOKEN)
        .send({ answer: 'Yes.' });
      expect(res.status).toBe(200);
      expect(s.lead.questions.get(s.leadId, s.question.id)?.state).toBe('resolved');
      expect(s.lead.events.list(s.leadId)).toEqual([]);
      expect(s.recorded.count).toBe(0);
    }
  });

  it('records no event while the project’s lead is off', async () => {
    const s = withQuestion({ dispatch: true, leadOn: false });
    const res = await request(s.app)
      .post(s.answerUrl)
      .set(CSRF_HEADER, TOKEN)
      .send({ answer: 'Yes.' });
    expect(res.status).toBe(200);
    expect(s.lead.events.list(s.leadId)).toEqual([]);
    expect(s.recorded.count).toBe(0);
  });

  it('knows no question of another project, and a question that does not exist', async () => {
    const s = withQuestion({ dispatch: true });
    const other = s.repos.projects.insert({ name: 'api', rootPath: '/home/user/api' });
    const wrongProject = `/api/projects/${other.id}/lead/questions/${s.question.id}/answer`;
    expectError(
      await request(s.app).post(wrongProject).set(CSRF_HEADER, TOKEN).send({ answer: 'Yes.' }),
      404,
      'not_found',
    );
    const missing = `${s.url}/questions/nope/answer`;
    expectError(
      await request(s.app).post(missing).set(CSRF_HEADER, TOKEN).send({ answer: 'Yes.' }),
      404,
      'not_found',
    );
    expect(s.lead.questions.get(s.leadId, s.question.id)?.state).toBe('open');
  });

  it('logs ids only, never the question or the answer', async () => {
    const s = withQuestion({ dispatch: true });
    await request(s.app)
      .post(s.answerUrl)
      .set(CSRF_HEADER, TOKEN)
      .send({ answer: 'Secret answer text.' });
    const all = JSON.stringify(s.logged);
    expect(all).not.toContain('Secret answer text');
    expect(all).not.toContain('Follow the system setting');
  });
});

describe('the log', () => {
  it('records ids and flags only, never a note or a question', async () => {
    const s = setup();
    const lead = s.lead.leads.ensure(s.project.id);
    const note = s.lead.notes.add(lead.id, { text: 'Secret plan text.', author: 'lead' });
    await request(s.app).put(`${s.url}/settings`).set(CSRF_HEADER, TOKEN).send({ enabled: true });
    await request(s.app)
      .put(`${s.url}/notes/${note.id}`)
      .set(CSRF_HEADER, TOKEN)
      .send({ text: 'Another secret.' });
    expect(s.logged.length).toBeGreaterThan(0);
    const all = JSON.stringify(s.logged);
    expect(all).not.toContain('Secret plan text');
    expect(all).not.toContain('Another secret');
    expect(s.logged.find((l) => l.message === 'project lead switched')?.fields).toEqual({
      projectId: s.project.id,
      enabled: true,
    });
  });
});

describe('createApp mounts the project lead routes', () => {
  async function common() {
    const c = await setupControl();
    return {
      c,
      deps: {
        config: c.config,
        logger: silentLogger,
        services: c.services,
        stream: { repos: c.repos, notifier: c.notifier, heartbeatMs: 20 },
        hooks: {
          token: c.hookToken,
          adapter: undefined,
          pipeline: c.pipeline,
          hookState: c.hookState,
          requestPoll: () => {},
          logger: silentLogger,
          now: () => new Date(),
        },
      },
    };
  }

  it('with the control panel and the store, behind the same CSRF token', async () => {
    const { c, deps } = await common();
    const store = createProjectLeadStore({
      repos: createProjectLeadRepositories(c.db),
      vm: { get: () => undefined },
      projects: c.repos.projects,
      workflowOf: () =>
        Promise.resolve({ graph: workflowTemplateV3('todays-setup', { planner: true }) }),
      logger: silentLogger,
    });
    const app = createApp({ ...deps, control: c.control, projectLead: store });
    const url = `/api/projects/${c.project.id}/lead`;
    const res = await request(app).get(url);
    expect(res.status).toBe(200);
    expect(ProjectLeadDtoSchema.parse(res.body).dispatch).toBe('disabled');
    expectError(
      await request(app).put(`${url}/settings`).send({ enabled: true }),
      403,
      'csrf_missing',
    );
    expectError(
      await request(app).put(`${url}/settings`).set(CSRF_HEADER, c.token).send({ enabled: true }),
      409,
      'lead_needs_vm',
    );
  });

  it('is not mounted without the store, or without the control panel', async () => {
    const { c, deps } = await common();
    const store = createProjectLeadStore({
      repos: createProjectLeadRepositories(c.db),
      vm: { get: () => undefined },
      projects: c.repos.projects,
      workflowOf: () =>
        Promise.resolve({ graph: workflowTemplateV3('todays-setup', { planner: true }) }),
      logger: silentLogger,
    });
    const url = `/api/projects/${c.project.id}/lead`;
    expectError(
      await request(createApp({ ...deps, control: c.control })).get(url),
      404,
      'unknown_route',
    );
    expectError(
      await request(createApp({ ...deps, projectLead: store })).get(url),
      404,
      'unknown_route',
    );
  });
});

describe('the owner view (ADR-0044 step 6)', () => {
  /** A lead that is on, with one ticket's run and one queued event to claim. */
  function working(options: Parameters<typeof setup>[0] = {}) {
    const s = setup(options);
    const lead = s.lead.leads.setEnabled(s.project.id, true);
    s.ws.projectSetup.upsert({
      projectId: s.project.id,
      projectKey: 'WEB',
      planFirst: true,
      maxConcurrentHelpers: 3,
      maxDepth: 1,
      defaultBudgetTokensPerAgent: 500_000,
      model: null,
      allowlist: { editInOwnWorktree: false, runHarnessChecks: true },
      contextFiles: ['CLAUDE.md'],
    });
    const ticket = s.ws.tickets.insert({ projectId: s.project.id, title: 'Dark mode' });
    const run = createOrchestrationRepositories(s.db).runs.insert({
      projectId: s.project.id,
      ticketId: ticket.id,
      title: 'Dark mode',
      budget: { maxTokensPerAgent: 500_000, softCostUsdPerRun: null },
      status: 'PLANNING',
    });
    const record = (key: string) =>
      s.lead.events.record(lead.id, {
        runId: run.id,
        ticketId: ticket.id,
        kind: 'specialist_finished',
        sourceKey: key,
      });
    const claim = () => {
      const c = s.lead.turns.claim(lead.id, run.id);
      if (!c.ok) throw new Error(`no claim: ${c.reason}`);
      return c.turn;
    };
    return { ...s, leadId: lead.id, ticket, run, record, claim };
  }
  const totals = {
    tokens: { input: 120, output: 30, cacheCreation: null, cacheRead: 900 },
    recordCount: 2,
    recordsWithUnavailable: { input: 0, output: 0, cacheCreation: 2, cacheRead: 0 },
    provenance: 'derived' as const,
  };

  it('says dispatch is enabled when this server dispatches, and disabled when it does not', async () => {
    for (const [dispatch, said] of [
      [true, 'enabled'],
      [false, 'disabled'],
      [undefined, 'disabled'],
    ] as const) {
      const s = setup(dispatch === undefined ? {} : { dispatch });
      const res = await request(s.app).get(s.url);
      expect(ProjectLeadDtoSchema.parse(res.body).dispatch).toBe(said);
    }
  });

  it('lists the newest turns with their own session usage, and null where none is known', async () => {
    const asked: string[][] = [];
    const s = working({
      usageOf: (provider, session) => {
        asked.push([provider, session]);
        return session === 'sess-known' ? totals : null;
      },
    });
    s.record('a');
    const first = s.claim();
    s.lead.turns.recordSession(first.id, 'claude-code', 'sess-known');
    s.lead.turns.interrupt(first.id, 'stopped');
    s.record('b');
    const second = s.claim();
    s.lead.turns.recordSession(second.id, 'claude-code', 'sess-other');
    s.lead.turns.interrupt(second.id, 'stopped');
    s.record('c');
    const third = s.claim();
    s.lead.turns.interrupt(third.id, 'stopped');
    s.lead.leads.setEnabled(s.project.id, true);
    s.lead.turns.continueLead(s.leadId);

    const body = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
    expect(body.turns.map((t) => [t.generation, t.usage])).toEqual([
      [3, null],
      [2, null],
      [1, totals],
    ]);
    // The view asks only for the sessions that were noted, by provider and id.
    expect(asked.sort()).toEqual([
      ['claude-code', 'sess-known'],
      ['claude-code', 'sess-other'],
    ]);
    expect(body.latestTurn).toEqual(body.turns[0]);
    expect(body.turns[0]).toMatchObject({ state: 'interrupted', interruptReason: 'stopped' });
  });

  it('shows usage as null when the store has no usage source at all, never 0', async () => {
    const s = working();
    s.record('a');
    const turn = s.claim();
    s.lead.turns.recordSession(turn.id, 'claude-code', 'sess-known');
    const body = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
    expect(body.turns).toHaveLength(1);
    expect(body.turns[0]?.usage).toBeNull();
  });

  it('lists no more than the newest PROJECT_LEAD_VIEW_TURNS turns', async () => {
    const s = working();
    for (let i = 0; i < PROJECT_LEAD_VIEW_TURNS + 3; i++) {
      s.record(`k${i}`);
      s.lead.turns.interrupt(s.claim().id, 'stopped');
    }
    const body = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
    expect(body.turns).toHaveLength(PROJECT_LEAD_VIEW_TURNS);
    expect(body.turns[0]?.generation).toBe(PROJECT_LEAD_VIEW_TURNS + 3);
  });

  it('names the ticket the lead works, from the board, and no queue', async () => {
    const s = working({ workingTicketOf: () => 'ticket-1' });
    const body = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
    expect(body.queue).toMatchObject({ admittedTicketId: 'ticket-1', queuedTickets: 0 });
  });

  describe('POST /projects/:id/lead/template', () => {
    const post = (s: { app: express.Express; url: string }, token: string | null = TOKEN) => {
      const req = request(s.app).post(`${s.url}/template`);
      return token === null ? req : req.set(CSRF_HEADER, token);
    };

    it('replaces a workflow the lead cannot serve with the supported template', async () => {
      const s = setup({ graph: withoutLead() });
      const res = await post(s);
      expect(res.status).toBe(200);
      expect(s.applied).toEqual([workflowTemplateV3('todays-setup', { planner: true })]);
      expect(ProjectLeadDtoSchema.parse(res.body).flowIssues).toEqual([]);
    });

    it('needs the CSRF token and changes nothing without it', async () => {
      const s = setup({ graph: withoutLead() });
      expectError(await post(s, null), 403, 'csrf_missing');
      expect(s.applied).toEqual([]);
    });

    it('is refused while a run of the project is open', async () => {
      const s = setup({ graph: withoutLead(), openRun: true });
      expectError(await post(s), 409, 'project_busy');
      expect(s.applied).toEqual([]);
    });

    it('is refused when the workflow already works, so a good workflow is never replaced', async () => {
      const s = setup();
      expectError(await post(s), 409, 'lead_workflow_supported');
      expect(s.applied).toEqual([]);
    });

    it('is a 404 for an unknown project', async () => {
      const s = setup();
      expectError(
        await request(s.app).post('/api/projects/nope/lead/template').set(CSRF_HEADER, TOKEN),
        404,
        'not_found',
      );
    });
  });

  describe('POST /projects/:id/lead/continue', () => {
    const post = (s: { app: express.Express; url: string }, token?: string) => {
      const req = request(s.app).post(`${s.url}/continue`);
      return token === undefined ? req : req.set(CSRF_HEADER, token);
    };

    it('needs the owner token', async () => {
      const s = working();
      expectError(await post(s), 403, 'csrf_missing');
      expectError(await post(s, 'x'.repeat(64)), 403, 'csrf_invalid');
    });

    it('is a 404 for a project with no lead, and a 409 while the lead is off', async () => {
      const none = setup();
      expectError(await post(none, TOKEN), 404, 'not_found');
      expect(rows(none.db, 'project_leads')).toBe(0);
      const off = working();
      off.lead.leads.setEnabled(off.project.id, false);
      expectError(await post(off, TOKEN), 409, 'lead_off');
    });

    it('clears the wait after a restart, requeues blocked events and wakes the loop', async () => {
      const s = working({ dispatch: true });
      s.record('a');
      s.claim();
      expect(s.lead.turns.recoverInterrupted('restart')).toBe(1);
      const waiting = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
      expect(waiting).toMatchObject({ needsContinue: true, state: 'interrupted' });
      expect(s.lead.turns.claim(s.leadId, s.run.id)).toEqual({
        ok: false,
        reason: 'needs_continue',
      });

      const res = await post(s, TOKEN);
      expect(res.status).toBe(200);
      expect(ProjectLeadDtoSchema.parse(res.body).needsContinue).toBe(false);
      expect(s.recorded.count).toBe(1);
      expect(s.lead.turns.claim(s.leadId, s.run.id).ok).toBe(true);
    });

    it('puts blocked events back in the queue with their tries reset', async () => {
      const s = working({ dispatch: true });
      s.record('a');
      for (let i = 0; i < PROJECT_LEAD_MAX_EVENT_ATTEMPTS; i++) {
        s.lead.turns.interrupt(s.claim().id, 'stopped');
      }
      const before = ProjectLeadDtoSchema.parse((await request(s.app).get(s.url)).body);
      expect(before.queue).toMatchObject({ blockedEvents: 1, queuedEvents: 0 });
      const after = ProjectLeadDtoSchema.parse((await post(s, TOKEN)).body);
      expect(after.queue).toMatchObject({ blockedEvents: 0, queuedEvents: 1 });
    });
  });
});
