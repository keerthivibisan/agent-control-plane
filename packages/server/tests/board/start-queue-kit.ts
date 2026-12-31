import { join } from 'node:path';
import { expect } from 'vitest';
import type { HostFacts } from '@acp/core';
import { workflowTemplateV3 } from '@acp/core';
import { CapacityDtoSchema, StartQueuedDtoSchema } from '@acp/core/api';
import type { BoardSetupOptions } from './helpers.js';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import { setupBoard } from './helpers.js';

/*
 * The start queue's test kit (ADR-0048): a VM project whose lead is on, over fake host facts and
 * the board's clock. Shared by the P5 review tests and the verification tests. Synthetic only.
 */

export type Board = Awaited<ReturnType<typeof setupBoard>>;
export type Queue = NonNullable<Board['queue']>;
export const GIB = 1024 ** 3;
export const PLAN = {
  summary: 'Add a theme toggle',
  steps: [{ title: 'Build the toggle', role: 'Builder', detail: 'In settings' }],
};

export interface KitOptions {
  factsTtlMs?: number;
  probe?: () => Promise<HostFacts>;
  /** Extra control service deps (a standing lead turn's tools, for instance). */
  control?: BoardSetupOptions['control'];
  /** Also give the project a (fake) VM runtime, so a standing lead turn can start in it. */
  vm?: boolean;
}

export async function board(
  options: KitOptions = {},
): Promise<{ s: Board; queue: Queue; leadId: string }> {
  const { control, vm, ...startQueue } = options;
  const runtime = vm === true ? fakeVmRuntime() : undefined;
  const s = await setupBoard({
    standingLead: true,
    startQueue,
    ...(control !== undefined && { control }),
    ...(runtime !== undefined && { vm: runtime }),
  });
  if (runtime !== undefined) s.enableVm();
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

export async function ready(s: Board, title: string) {
  const ticket = await s.createTicket(title);
  expect((await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' })).status).toBe(200);
  return ticket;
}

export async function queueStart(s: Board, ticketId: string) {
  const res = await s.post(`/api/tickets/${ticketId}/start`);
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(202);
  return StartQueuedDtoSchema.parse(res.body);
}

export async function settled(s: Board, queue: Queue) {
  await queue.idle();
  await s.settle();
  await queue.idle();
}

export const runOfTicket = (s: Board, ticketId: string) =>
  s.db.connection
    .prepare('SELECT id, status FROM orchestration_runs WHERE ticket_id = ?')
    .get(ticketId) as { id: string; status: string } | undefined;

export const standingRuns = (s: Board) =>
  s.db.connection
    .prepare("SELECT COUNT(*) FROM orchestration_runs WHERE lead_mode = 'standing'")
    .pluck()
    .get();

export const eventKeys = (s: Board, like: string) =>
  s.db.connection
    .prepare(
      "SELECT source_key FROM project_lead_events WHERE kind = 'start_queued' AND source_key LIKE ? ORDER BY sequence",
    )
    .pluck()
    .all(like) as string[];

export const eventsOn = (s: Board, like: string) =>
  s.db.connection
    .prepare(
      "SELECT run_id FROM project_lead_events WHERE kind = 'start_queued' AND source_key LIKE ? ORDER BY sequence",
    )
    .pluck()
    .all(like) as string[];

export async function capacity(s: Board) {
  return CapacityDtoSchema.parse((await s.get(`/api/capacity?projectId=${s.project.id}`)).body);
}

/** The planner of the nth ticket run started (they start in the order of the runs). */
export async function submitPlan(s: Board, nth: number) {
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
export async function fullWithOneWaiting(options: KitOptions = {}) {
  const { s, queue, leadId } = await board(options);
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

export const planUrlOf = (ticketId: string, planId: string) =>
  `/api/tickets/${ticketId}/plans/${planId}/decision`;
