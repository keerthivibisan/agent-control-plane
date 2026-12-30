import { join } from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { HostFacts } from '@acp/core';
import { MIN_HOLD_MS, START_DECISION_MS, workflowTemplateV3 } from '@acp/core';
import {
  CapacityDtoSchema,
  ErrorDtoSchema,
  LeadQueueDtoSchema,
  ResumeQueuedDtoSchema,
  StartQueuedDtoSchema,
} from '@acp/core/api';
import { createOrchestrationRepositories } from '@acp/db';
import { HttpError } from '../../src/errors.js';
import { resumeSummary } from '../../src/lead/start-queue.js';
import { FACTS_16_GIB, setupBoard } from './helpers.js';

/*
 * ADR-0048, the review of P5: an owner action on a run that waits takes a slot (or waits ahead
 * of the starts), the machine count takes every active run, Start checks before it queues, the
 * hold has hysteresis, the host facts are cached, and the events find a run that will be read.
 * Fake host facts, the board's fixed clock, fake agents and a synthetic repository only.
 */

type Board = Awaited<ReturnType<typeof setupBoard>>;
type Queue = NonNullable<Board['queue']>;
const GIB = 1024 ** 3;
const PLAN = {
  summary: 'Add a theme toggle',
  steps: [{ title: 'Build the toggle', role: 'Builder', detail: 'In settings' }],
};

async function board(
  options: { factsTtlMs?: number; probe?: () => Promise<HostFacts> } = {},
): Promise<{ s: Board; queue: Queue; leadId: string }> {
  const s = await setupBoard({ standingLead: true, startQueue: options });
  s.workspace.projectVm.insert({
    projectId: s.project.id,
    name: `acp-p-${s.project.id}`,
    memoryMiB: 3 * 4096,
    workspace: join(s.dataDir, 'vm-folder'),
  });
  const put = await s.send('put', `/api/projects/${s.project.id}/workflow-graph`, {
    graph: workflowTemplateV3('todays-setup', { planner: true }),
  });
  expect(put.status, JSON.stringify(put.body).slice(0, 300)).toBe(200);
  const lead = s.lead.leads.setEnabled(s.project.id, true);
  if (s.queue === undefined) throw new Error('no start queue');
  return { s, queue: s.queue, leadId: lead.id };
}

async function ready(s: Board, title: string) {
  const ticket = await s.createTicket(title);
  expect((await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' })).status).toBe(200);
  return ticket;
}

async function queueStart(s: Board, ticketId: string) {
  const res = await s.post(`/api/tickets/${ticketId}/start`);
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(202);
  return StartQueuedDtoSchema.parse(res.body);
}

async function settled(s: Board, queue: Queue) {
  await queue.idle();
  await s.settle();
  await queue.idle();
}

const runOfTicket = (s: Board, ticketId: string) =>
  s.db.connection
    .prepare('SELECT id, status FROM orchestration_runs WHERE ticket_id = ?')
    .get(ticketId) as { id: string; status: string } | undefined;

const standingRuns = (s: Board) =>
  s.db.connection
    .prepare("SELECT COUNT(*) FROM orchestration_runs WHERE lead_mode = 'standing'")
    .pluck()
    .get();

const eventKeys = (s: Board, like: string) =>
  s.db.connection
    .prepare(
      "SELECT source_key FROM project_lead_events WHERE kind = 'start_queued' AND source_key LIKE ? ORDER BY sequence",
    )
    .pluck()
    .all(like) as string[];

const eventsOn = (s: Board, like: string) =>
  s.db.connection
    .prepare(
      "SELECT run_id FROM project_lead_events WHERE kind = 'start_queued' AND source_key LIKE ? ORDER BY sequence",
    )
    .pluck()
    .all(like) as string[];

async function capacity(s: Board) {
  return CapacityDtoSchema.parse((await s.get(`/api/capacity?projectId=${s.project.id}`)).body);
}

/** The planner of the nth ticket run started (they start in the order of the runs). */
async function submitPlan(s: Board, nth: number) {
  const planner = s.fake.agents.filter((a) => a.spec.kind === 'planner')[nth];
  if (planner === undefined) throw new Error(`no planner ${nth}`);
  planner.started();
  await s.settle();
  await planner.callLead('submit_plan', PLAN);
}

/**
 * Three tickets work (Two, Three, Four) and One waits in PLAN_REVIEW, holding no slot: the
 * machine's three slots are all in use.
 */
async function fullWithOneWaiting() {
  const { s, queue, leadId } = await board();
  const tickets = [];
  for (const title of ['One', 'Two', 'Three', 'Four']) tickets.push(await ready(s, title));
  const [one, two, three, four] = tickets;
  if (one === undefined || two === undefined || three === undefined || four === undefined) {
    throw new Error('tickets missing');
  }
  await queueStart(s, one.id);
  await settled(s, queue);
  for (const t of [two, three]) {
    const requestId = (await queueStart(s, t.id)).request.id;
    await queue.startTicketTool(s.project.id, { requestId, reason: 'Next.' });
    await settled(s, queue);
  }
  await submitPlan(s, 0);
  await settled(s, queue);
  expect(runOfTicket(s, one.id)?.status).toBe('PLAN_REVIEW');
  const requestId = (await queueStart(s, four.id)).request.id;
  await queue.startTicketTool(s.project.id, { requestId, reason: 'A slot freed.' });
  await settled(s, queue);
  expect(await capacity(s)).toMatchObject({ usedOnMachine: 3, free: 0 });
  const plan = (await s.detail(one.id)).plans[0];
  if (plan === undefined) throw new Error('no plan');
  return { s, queue, leadId, one, two, three, four, planUrl: planUrlOf(one.id, plan.id) };
}

const planUrlOf = (ticketId: string, planId: string) =>
  `/api/tickets/${ticketId}/plans/${planId}/decision`;

describe('an owner action on a run that waits takes a slot (review finding 1)', () => {
  it('queues the plan approval with no slot free (202), ahead of a new start, and never exceeds the ceiling', async () => {
    const { s, queue, leadId, one, two, planUrl } = await fullWithOneWaiting();
    const approved = await s.post(planUrl, { decision: 'approve' });
    expect(approved.status, JSON.stringify(approved.body).slice(0, 300)).toBe(202);
    const queued = ResumeQueuedDtoSchema.parse(approved.body);
    expect(queued.resume).toMatchObject({
      runId: runOfTicket(s, one.id)?.id,
      ticketKey: one.key,
      state: 'queued',
      summary: 'Approve the plan',
    });
    await settled(s, queue);
    // Nothing moved: One still waits, and the machine keeps to its three slots.
    expect(runOfTicket(s, one.id)?.status).toBe('PLAN_REVIEW');
    const full = await capacity(s);
    expect(full.usedOnMachine).toBeLessThanOrEqual(full.ceiling);
    expect(full).toMatchObject({ resumesWaiting: 1, free: 0 });
    expect(full.summary).toMatch(/wait/i);

    // A second action on the same run is refused: one waits already.
    const twice = await s.post(planUrl, { decision: 'approve' });
    expect(twice.status).toBe(409);
    expect(ErrorDtoSchema.parse(twice.body).error.code).toBe('resume_waiting');

    // The queue lists the action; a new start waits behind it.
    const five = await ready(s, 'Five');
    const fiveRequest = (await queueStart(s, five.id)).request.id;
    const listed = LeadQueueDtoSchema.parse(
      (await s.get(`/api/projects/${s.project.id}/lead/queue`)).body,
    );
    expect(listed.resumes.map((r) => r.id)).toEqual([queued.resume.id]);

    // Past the fallback time, a run ends: the action takes the freed slot, not the start.
    s.clock.now = new Date(s.clock.now.getTime() + START_DECISION_MS + 1000);
    const twoRun = runOfTicket(s, two.id);
    expect((await s.post(`/api/runs/${twoRun?.id ?? ''}/stop`)).status).toBe(200);
    await settled(s, queue);
    await queue.poke();
    await settled(s, queue);
    expect(s.lead.resumes.get(leadId, queued.resume.id)?.state).toBe('resumed');
    expect(runOfTicket(s, one.id)?.status).not.toBe('PLAN_REVIEW');
    expect(s.lead.startRequests.get(leadId, fiveRequest)?.state).toBe('queued');
    const after = await capacity(s);
    expect(after.usedOnMachine).toBeLessThanOrEqual(after.ceiling);
    expect(after.resumesWaiting).toBe(0);
  });

  it('withdraws a waiting action with the CSRF token only', async () => {
    const { s, leadId, planUrl } = await fullWithOneWaiting();
    const queued = ResumeQueuedDtoSchema.parse(
      (await s.post(planUrl, { decision: 'approve' })).body,
    );
    const url = `/api/projects/${s.project.id}/lead/queue/resumes/${queued.resume.id}`;
    expect((await request(s.app).delete(url)).status).toBe(403);
    const withdrawn = await s.send('delete', url);
    expect(withdrawn.status).toBe(200);
    expect(LeadQueueDtoSchema.parse(withdrawn.body).resumes).toEqual([]);
    expect(s.lead.resumes.get(leadId, queued.resume.id)?.state).toBe('cancelled');
    expect((await s.send('delete', url)).status).toBe(409);
    // Withdrawn, the owner may ask again.
    expect((await s.post(planUrl, { decision: 'approve' })).status).toBe(202);
  });

  it('keeps a waiting action after a restart until the owner continues', async () => {
    const { s, queue, leadId, one, two, planUrl } = await fullWithOneWaiting();
    const queued = ResumeQueuedDtoSchema.parse(
      (await s.post(planUrl, { decision: 'approve' })).body,
    );
    expect(queue.recover()).toBe(1);
    const twoRun = runOfTicket(s, two.id);
    expect((await s.post(`/api/runs/${twoRun?.id ?? ''}/stop`)).status).toBe(200);
    await settled(s, queue);
    await queue.poke();
    await settled(s, queue);
    expect(s.lead.resumes.get(leadId, queued.resume.id)?.state).toBe('queued');
    expect(runOfTicket(s, one.id)?.status).toBe('PLAN_REVIEW');

    s.lead.turns.continueLead(leadId);
    await queue.poke();
    await settled(s, queue);
    expect(s.lead.resumes.get(leadId, queued.resume.id)?.state).toBe('resumed');
  });

  it('names each action in plain words', () => {
    expect(resumeSummary({ type: 'plan', planId: 'p', decision: 'approve' })).toBe(
      'Approve the plan',
    );
    expect(resumeSummary({ type: 'review', agentRunId: 'a', action: 'rework' })).toContain(
      'rework',
    );
    expect(resumeSummary({ type: 'continue' })).toBe('Continue the run');
  });
});

describe('the machine count takes every active run (review finding 2)', () => {
  it("counts another project's runs with no lead of their own toward the machine's slots", async () => {
    const { s, queue, leadId } = await board();
    // Another project, its lead off, with three tickets that run on the host (no lead of theirs).
    const other = s.repos.projects.insert({ name: 'api', rootPath: join(s.dataDir, 'other') });
    s.workspace.projectSetup.upsert({
      ...(await s.board.getSetup(s.project.id)),
      projectId: other.id,
      projectKey: 'API',
    });
    const orch = createOrchestrationRepositories(s.db);
    for (const title of ['Theirs 1', 'Theirs 2', 'Theirs 3']) {
      const ticket = s.workspace.tickets.insert({ projectId: other.id, title });
      orch.runs.insert({
        projectId: other.id,
        ticketId: ticket.id,
        title,
        budget: { maxTokensPerAgent: 500_000, softCostUsdPerRun: null },
        status: 'RUNNING',
      });
    }
    // The machine has four slots; this project's VM three. Theirs take three of the machine's.
    expect(await capacity(s)).toMatchObject({
      ceiling: 4,
      projectCap: 3,
      usedOnMachine: 3,
      inUse: { host: 3, docker: 0, vm: 0 },
      usedInProject: 0,
      free: 1,
    });

    await queueStart(s, (await ready(s, 'A')).id);
    await settled(s, queue);
    expect(standingRuns(s)).toBe(1);
    const b = (await queueStart(s, (await ready(s, 'B')).id)).request.id;
    // The project has two slots left, the machine none: the machine's count refuses.
    expect(await capacity(s)).toMatchObject({ usedOnMachine: 4, usedInProject: 1, free: 0 });
    await expect(
      queue.startTicketTool(s.project.id, { requestId: b, reason: 'Go.' }),
    ).rejects.toMatchObject({ code: 'no-slot' });
    expect(s.lead.startRequests.get(leadId, b)?.state).toBe('queued');
  });
});

describe('Start checks before it queues (review finding 3)', () => {
  it('answers 409 with the reason and queues nothing when the start would fail', async () => {
    const { s, queue, leadId } = await board();
    await queueStart(s, (await ready(s, 'A')).id);
    await settled(s, queue);
    const created = await s.post(`/api/projects/${s.project.id}/tickets`, {
      title: 'Hotfix',
      type: 'bug',
      branch: { name: 'hotfix/login', target: 'release/9' },
    });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    await s.post(`/api/tickets/${id}/move`, { status: 'READY' });
    const refused = await s.post(`/api/tickets/${id}/start`);
    expect(refused.status).toBe(409);
    expect(ErrorDtoSchema.parse(refused.body).error.code).toBe('target_branch_missing');
    expect(s.lead.startRequests.list(leadId, { states: ['queued'] })).toEqual([]);
  });

  it('keeps a request queued on a passing failure, and cancels it with the reason on a lasting one', async () => {
    const { s, queue, leadId } = await board();
    await queueStart(s, (await ready(s, 'A')).id);
    await settled(s, queue);
    const b = (await queueStart(s, (await ready(s, 'B')).id)).request.id;
    const admit = s.board.admitRun.bind(s.board);
    s.board.admitRun = () => Promise.reject(new Error('the disk is busy'));
    s.clock.now = new Date(s.clock.now.getTime() + START_DECISION_MS + 1000);
    await queue.poke();
    await settled(s, queue);
    expect(s.lead.startRequests.get(leadId, b)?.state).toBe('queued');
    await expect(
      queue.startTicketTool(s.project.id, { requestId: b, reason: 'Go.' }),
    ).rejects.toThrow();
    expect(s.lead.startRequests.get(leadId, b)?.state).toBe('queued');

    s.board.admitRun = () =>
      Promise.reject(new HttpError(409, 'target_branch_missing', 'The target is gone.'));
    await queue.poke();
    await settled(s, queue);
    expect(s.lead.startRequests.get(leadId, b)).toMatchObject({
      state: 'cancelled',
      reason: 'It could not start (target_branch_missing).',
    });
    s.board.admitRun = admit;
    expect(standingRuns(s)).toBe(1);
  });
});

describe('the hold has hysteresis (review finding 4)', () => {
  it('tells the lead once while it flaps, keeps the fallback clock, and lifts after its minimum time', async () => {
    const { s, queue, leadId } = await board();
    await queueStart(s, (await ready(s, 'A')).id);
    await settled(s, queue);
    const b = (await queueStart(s, (await ready(s, 'B')).id)).request.id;
    const low = { ...FACTS_16_GIB, availableMemoryBytes: 1 * GIB };
    for (const facts of [low, FACTS_16_GIB, low, FACTS_16_GIB]) {
      s.hostFacts.current = facts;
      s.clock.now = new Date(s.clock.now.getTime() + 20_000);
      await queue.poke();
      await settled(s, queue);
    }
    expect(eventKeys(s, 'hold:%')).toHaveLength(1);
    expect(eventKeys(s, 'hold:%')[0]).toContain(':on:');
    expect((await capacity(s)).hold).toBe('memory');
    expect(s.lead.startRequests.get(leadId, b)?.state).toBe('queued');

    // Past the hold's minimum time and the fallback's ten minutes from the queueing: it lifts,
    // the lead hears it once, and the fallback admits at once (the flaps did not reset its clock).
    s.clock.now = new Date(
      s.clock.now.getTime() + Math.max(MIN_HOLD_MS, START_DECISION_MS) - 80_000 + 1000,
    );
    await queue.poke();
    await settled(s, queue);
    const keys = eventKeys(s, 'hold:%');
    expect(keys).toHaveLength(2);
    expect(keys[1]).toContain(':off:');
    expect(s.lead.startRequests.get(leadId, b)?.state).toBe('admitted');
  });
});

describe('the host facts are cached and measured only while something waits (review finding 5)', () => {
  it('measures once within the cache time, and never on a look with nothing queued', async () => {
    let probes = 0;
    const holder: { s?: Board } = {};
    const { s, queue } = await board({
      factsTtlMs: 5000,
      probe: () => {
        probes += 1;
        return Promise.resolve({
          ...FACTS_16_GIB,
          measuredAt: (holder.s?.clock.now ?? new Date()).toISOString(),
        });
      },
    });
    holder.s = s;
    await queue.poke();
    await settled(s, queue);
    expect(probes).toBe(0);
    await capacity(s);
    await capacity(s);
    expect(probes).toBe(1);
  });
});

describe('a refused admission leaves nothing behind (review finding 8)', () => {
  it('starts no agent and keeps no run when the slot check refuses inside the transaction', async () => {
    const { s, queue, leadId } = await board();
    await queueStart(s, (await ready(s, 'A')).id);
    await settled(s, queue);
    const b = await ready(s, 'B');
    const requestId = (await queueStart(s, b.id)).request.id;
    const agents = s.fake.agents.length;
    s.hostFacts.current = { ...FACTS_16_GIB, availableMemoryBytes: 1 * GIB };
    await expect(
      queue.startTicketTool(s.project.id, { requestId, reason: 'Go.' }),
    ).rejects.toMatchObject({ code: 'hold' });
    await settled(s, queue);
    expect(runOfTicket(s, b.id)).toBeUndefined();
    expect(s.fake.agents).toHaveLength(agents);
    expect(s.lead.startRequests.get(leadId, requestId)?.state).toBe('queued');
  });
});

describe('the queue events land on a run that is read (review finding 9)', () => {
  it('prefers a working run over a newer waiting one, and announces again when the host run ends', async () => {
    const { s, queue } = await board();
    const one = await ready(s, 'One');
    const two = await ready(s, 'Two');
    await queueStart(s, one.id);
    await settled(s, queue);
    const twoRequest = (await queueStart(s, two.id)).request.id;
    await queue.startTicketTool(s.project.id, { requestId: twoRequest, reason: 'Next.' });
    await settled(s, queue);
    // Two (the newer run) waits for the owner; One works.
    await submitPlan(s, 1);
    await settled(s, queue);
    expect(runOfTicket(s, two.id)?.status).toBe('PLAN_REVIEW');
    const oneRun = runOfTicket(s, one.id)?.id ?? '';
    const twoRun = runOfTicket(s, two.id)?.id ?? '';

    const b = (await queueStart(s, (await ready(s, 'B')).id)).request.id;
    await queue.poke();
    await settled(s, queue);
    expect(eventsOn(s, `start-request:${b}:queued:%`)).toEqual([oneRun]);

    // The host run ends unread: the request is announced again, on the run left.
    expect((await s.post(`/api/runs/${oneRun}/stop`)).status).toBe(200);
    await settled(s, queue);
    await queue.poke();
    await settled(s, queue);
    expect(eventKeys(s, `start-request:${b}:queued:%`)).toEqual([
      `start-request:${b}:queued:${oneRun}`,
      `start-request:${b}:queued:${twoRun}`,
    ]);
  });
});
