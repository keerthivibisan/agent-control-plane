import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HostFacts } from '@acp/core';
import { ErrorDtoSchema, ResumeQueuedDtoSchema } from '@acp/core/api';
import { createOrchestrationRepositories } from '@acp/db';
import { FACTS_16_GIB } from './helpers.js';
import {
  board,
  capacity,
  fullWithOneWaiting,
  queueStart,
  ready,
  runOfTicket,
  settled,
  type Board,
} from './start-queue-kit.js';

/*
 * ADR-0048, the verification of the P5 review fixes: Start answers every refusal before it queues
 * (finding 3), an owner action waits for a measure of the host (N1), a message to an idle worker
 * takes a slot (N2), merging, discarding and stopping take none (N3), and a waiting action that
 * its own project's cap blocks reserves nothing (N4). Fake host facts, fake agents, synthetic data.
 */

const runCount = (s: Board) =>
  s.db.connection.prepare('SELECT COUNT(*) FROM orchestration_runs').pluck().get() as number;

async function setLeadAutonomy(s: Board, mode: 'guided' | 'open' | null) {
  const got = await s.get(`/api/projects/${s.project.id}/setup`);
  expect(got.status).toBe(200);
  const {
    projectId: _p,
    updatedAt: _u,
    leadAutonomy: _l,
    ...form
  } = got.body as Record<string, unknown>;
  const put = await s.send('put', `/api/projects/${s.project.id}/setup`, {
    ...form,
    leadAutonomy: mode,
  });
  expect(put.status, JSON.stringify(put.body).slice(0, 300)).toBe(200);
}

describe('Start answers the engine refusals before it queues (finding 3)', () => {
  it('refuses a guided project whose lead provider has no control tools with 409, queues nothing and writes no run', async () => {
    const { s, queue, leadId } = await board();
    await setLeadAutonomy(s, 'guided');
    const capabilities = s.fake.adapter.capabilities;
    const kept = capabilities.leadTools;
    (capabilities as { leadTools: boolean }).leadTools = false;
    try {
      const ticket = await ready(s, 'Guided');
      const refused = await s.post(`/api/tickets/${ticket.id}/start`);
      expect(refused.status, JSON.stringify(refused.body).slice(0, 300)).toBe(409);
      expect(ErrorDtoSchema.parse(refused.body).error.code).toBe('lead_provider_unsupported');
      expect(s.lead.startRequests.list(leadId, { states: ['queued'] })).toEqual([]);
      expect(runCount(s)).toBe(0);
      expect(s.fake.agents).toHaveLength(0);
      await settled(s, queue);
    } finally {
      (capabilities as { leadTools: boolean }).leadTools = kept;
    }
    // The same Start with a lead that can decide is queued as usual.
    const ticket = await ready(s, 'Guided again');
    expect((await queueStart(s, ticket.id)).request.ticketKey).toBe(ticket.key);
  });

  it('checks without writing: the control service answers the refusals and makes nothing', async () => {
    const { s } = await board();
    await setLeadAutonomy(s, 'guided');
    const capabilities = s.fake.adapter.capabilities;
    (capabilities as { leadTools: boolean }).leadTools = false;
    const ticket = await ready(s, 'Check only');
    expect((await s.post(`/api/tickets/${ticket.id}/start`)).status).toBe(409);
    expect(runCount(s)).toBe(0);
    expect(runOfTicket(s, ticket.id)).toBeUndefined();
  });
});

describe('an owner action waits for a measure of the host (N1)', () => {
  function counting(options: { block?: boolean } = {}) {
    const state = { calls: 0, block: options.block === true, releases: [] as (() => void)[] };
    const probe = () => {
      state.calls += 1;
      const facts: HostFacts = { ...FACTS_16_GIB, measuredAt: new Date().toISOString() };
      if (!state.block) return Promise.resolve(facts);
      return new Promise<HostFacts>((resolve) => {
        state.releases.push(() => resolve(facts));
      });
    };
    return { state, probe };
  }

  it('does nothing to the run until the measure is back, then carries the action out', async () => {
    const { state, probe } = counting();
    const { s, queue, one, two, planUrl } = await fullWithOneWaiting({ probe, factsTtlMs: 0 });
    // A slot frees, so the action may run once the host has been measured.
    expect((await s.post(`/api/runs/${runOfTicket(s, two.id)?.id ?? ''}/stop`)).status).toBe(200);
    await settled(s, queue);
    state.block = true;
    const before = state.calls;
    const pending = s.post(planUrl, { decision: 'approve' }).then((res) => res);
    await vi.waitFor(() => expect(state.calls).toBeGreaterThan(before));
    // The host is being measured: the plan still waits for the owner, nothing was let through.
    expect(runOfTicket(s, one.id)?.status).toBe('PLAN_REVIEW');
    state.block = false;
    for (const release of state.releases.splice(0)) release();
    const done = await pending;
    expect(done.status, JSON.stringify(done.body).slice(0, 300)).toBe(200);
    expect(runOfTicket(s, one.id)?.status).not.toBe('PLAN_REVIEW');
  });

  it('reuses facts within their cache time', async () => {
    const { state, probe } = counting();
    const { s, queue, planUrl } = await fullWithOneWaiting({ probe, factsTtlMs: 60_000 });
    await settled(s, queue);
    const warm = state.calls;
    // The machine is full: the action waits, on the measure the queue already has.
    expect((await s.post(planUrl, { decision: 'approve' })).status).toBe(202);
    expect(state.calls).toBe(warm);
  });

  it('measures again when the facts are older than their cache time', async () => {
    const { state, probe } = counting();
    const { s, queue, planUrl } = await fullWithOneWaiting({ probe, factsTtlMs: 0 });
    await settled(s, queue);
    const before = state.calls;
    expect((await s.post(planUrl, { decision: 'approve' })).status).toBe(202);
    expect(state.calls).toBeGreaterThan(before);
  });
});

describe('a message to an idle worker takes a slot (N2)', () => {
  it('refuses the owner’s message with 409 no_slot while the machine is full, as the lead’s message_agent is', async () => {
    const { s, queue, one, two } = await fullWithOneWaiting();
    const run = runOfTicket(s, one.id);
    const planner = s.control.peek(run?.id ?? '')?.agents.find((a) => a.kind === 'planner');
    if (run === undefined || planner === undefined) throw new Error('no run or planner');
    const url = `/api/runs/${run.id}/agents/${planner.id}/message`;
    const refused = await s.post(url, { text: 'Please look again.' });
    expect(refused.status).toBe(409);
    expect(ErrorDtoSchema.parse(refused.body).error.code).toBe('no_slot');
    expect(s.lead.resumes.queuedOnMachine()).toEqual([]);

    // With a slot free the gate lets it through (the engine may still refuse its own reasons).
    expect((await s.post(`/api/runs/${runOfTicket(s, two.id)?.id ?? ''}/stop`)).status).toBe(200);
    await settled(s, queue);
    const after = await s.post(url, { text: 'Please look again.' });
    const code = after.status === 200 ? 'ok' : ErrorDtoSchema.parse(after.body).error.code;
    expect(code).not.toBe('no_slot');
  });
});

describe('merging and discarding need no slot, a rework does (N3)', () => {
  it('answers a rework as queued when the machine is full, and lets merge, merge anyway and discard through to their own checks', async () => {
    const { s, one } = await fullWithOneWaiting();
    const run = runOfTicket(s, one.id);
    if (run === undefined) throw new Error('no run');
    const url = `/api/runs/${run.id}/review`;
    const base = { agentRunId: 'no-such-agent' };

    const rework = await s.post(url, { ...base, action: 'rework', comment: 'Again, smaller.' });
    expect(rework.status, JSON.stringify(rework.body).slice(0, 300)).toBe(202);
    ResumeQueuedDtoSchema.parse(rework.body);

    // Never queued, never `no_slot`: the change's own checks answer (no such change here).
    for (const body of [
      { ...base, action: 'discard' },
      { ...base, action: 'merge' },
      { ...base, action: 'merge-anyway', reason: 'The check is flaky.' },
    ]) {
      const res = await s.post(url, body);
      expect(res.status, JSON.stringify(body)).not.toBe(202);
      if (res.status !== 200) {
        expect(ErrorDtoSchema.parse(res.body).error.code).not.toBe('no_slot');
      }
    }
    expect(s.lead.resumes.queuedOnMachine()).toHaveLength(1);
  });
});

describe('a waiting action blocked by its own project reserves nothing (N4)', () => {
  it('lets the action behind it carry on, and leaves the machine’s slot to the others', async () => {
    const { s, queue, leadId } = await board();
    const orch = createOrchestrationRepositories(s.db);
    const action = { type: 'plan', planId: 'plan-x', decision: 'approve' } as const;
    const budget = { maxTokensPerAgent: 500_000, softCostUsdPerRun: null };

    // Project Q has a 1-slot VM: its run Q1 works and holds the slot, Q2 waits for the owner.
    const other = s.repos.projects.insert({ name: 'api', rootPath: join(s.dataDir, 'other') });
    s.workspace.projectSetup.upsert({
      ...(await s.board.getSetup(s.project.id)),
      projectId: other.id,
      projectKey: 'API',
    });
    s.workspace.projectVm.insert({
      projectId: other.id,
      name: `acp-p-${other.id}`,
      memoryMiB: 4096,
      workspace: join(s.dataDir, 'other-vm'),
    });
    const otherLead = s.lead.leads.ensure(other.id);
    const run = (projectId: string, title: string, status: 'RUNNING' | 'PLAN_REVIEW') => {
      const ticket = s.workspace.tickets.insert({ projectId, title });
      const made = orch.runs.insert({ projectId, ticketId: ticket.id, title, budget, status });
      return { ticket, run: made };
    };
    run(other.id, 'Q1', 'RUNNING');
    const q2 = run(other.id, 'Q2', 'PLAN_REVIEW');
    // This project (three VM slots): its run P1 waits for the owner too.
    const p1 = run(s.project.id, 'P1', 'PLAN_REVIEW');

    // Q2's action is the older one; its project's cap blocks it. P1's action is behind it.
    const blocked = s.lead.resumes.enqueue(otherLead.id, q2.run.id, q2.ticket.id, action);
    const behind = s.lead.resumes.enqueue(leadId, p1.run.id, p1.ticket.id, action);

    // Only P1's action reserves a machine slot (Q2's cannot run), so one fewer slot is free.
    const dto = await capacity(s);
    expect(dto.resumesWaiting).toBe(2);
    const roomLeft = dto.ceiling - dto.usedOnMachine;
    const projectRoom = (dto.projectCap ?? Number.POSITIVE_INFINITY) - dto.usedInProject;
    expect(dto.free).toBe(Math.min(roomLeft - 1, projectRoom - 1));

    // The queue goes past the blocked action and carries P1's out (the service refuses it: no
    // plan was made, so it ends with its reason), while Q2's keeps waiting.
    await queue.poke();
    await settled(s, queue);
    expect(s.lead.resumes.get(otherLead.id, blocked.id)?.state).toBe('queued');
    expect(s.lead.resumes.get(leadId, behind.id)).toMatchObject({
      state: 'cancelled',
      reason: expect.stringContaining('could not be carried out') as unknown,
    });
  });
});
