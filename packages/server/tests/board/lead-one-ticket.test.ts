import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { workflowTemplateV3 } from '@acp/core';
import { ErrorDtoSchema, TicketDetailDtoSchema } from '@acp/core/api';
import { setupBoard } from './helpers.js';

/*
 * ADR-0044 §8 step 6: the standing lead works one ticket per project at a time. A second Start is
 * refused with a plain sentence, not queued. Synthetic repository; no lead session starts.
 */

type Board = Awaited<ReturnType<typeof setupBoard>>;

/** The project's VM record (the lead works in the VM only); `setupBoard` makes none by itself. */
function giveVm(s: Board) {
  s.workspace.projectVm.insert({
    projectId: s.project.id,
    name: `acp-p-${s.project.id}`,
    memoryMiB: 3072,
    workspace: join(s.dataDir, 'vm-folder'),
  });
}

/** A workflow the standing lead supports (a planner), stored through the API like the owner would. */
async function supportedWorkflow(s: Board, planner = true) {
  const put = await s.send('put', `/api/projects/${s.project.id}/workflow-graph`, {
    graph: workflowTemplateV3('todays-setup', { planner }),
  });
  expect(put.status, JSON.stringify(put.body).slice(0, 300)).toBe(200);
}

/** The lead is on and able to work: a VM and a supported workflow. */
async function leadOn(s: Board) {
  giveVm(s);
  await supportedWorkflow(s);
  s.lead.leads.setEnabled(s.project.id, true);
}

function leadModeOf(s: Board, runId: string | undefined) {
  return s.db.connection
    .prepare('SELECT lead_mode FROM orchestration_runs WHERE id = ?')
    .pluck()
    .get(runId);
}

/** A ticket moved to Ready; `start` is left to the test. */
async function ready(s: Board, title: string) {
  const ticket = await s.createTicket(title);
  expect((await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' })).status).toBe(200);
  return ticket;
}

describe('one ticket per project for the standing lead', () => {
  it('refuses a second Start while the lead works a ticket, and names the first', async () => {
    const s = await setupBoard({ standingLead: true });
    await leadOn(s);
    const first = await ready(s, 'Dark mode');
    const second = await ready(s, 'Light mode');

    const started = await s.post(`/api/tickets/${first.id}/start`);
    expect(started.status).toBe(200);
    const run = TicketDetailDtoSchema.parse(started.body).currentRun;
    // The run belongs to the standing lead, not to a lead of its own.
    expect(
      s.db.connection
        .prepare('SELECT lead_mode FROM orchestration_runs WHERE id = ?')
        .pluck()
        .get(run?.id),
    ).toBe('standing');
    expect(s.board.standingTicketOf(s.project.id)).toBe(first.id);

    const refused = await s.post(`/api/tickets/${second.id}/start`);
    expect(refused.status).toBe(409);
    const error = ErrorDtoSchema.parse(refused.body).error;
    expect(error.code).toBe('lead_busy');
    expect(error.message).toContain(first.key);
    // Refused means nothing was made: no second run, and the ticket is still Ready.
    expect(s.db.connection.prepare('SELECT COUNT(*) FROM orchestration_runs').pluck().get()).toBe(
      1,
    );
    expect((await s.detail(second.id)).ticket.status).toBe('READY');
  });

  it('lets the next ticket start once the first run is over', async () => {
    const s = await setupBoard({ standingLead: true });
    await leadOn(s);
    const first = await ready(s, 'Dark mode');
    const second = await ready(s, 'Light mode');
    expect((await s.post(`/api/tickets/${first.id}/start`)).status).toBe(200);
    expect((await s.post(`/api/tickets/${second.id}/start`)).status).toBe(409);

    expect((await s.post(`/api/tickets/${first.id}/move`, { status: 'CANCELLED' })).status).toBe(
      200,
    );
    await s.settle();
    expect(s.board.standingTicketOf(s.project.id)).toBeNull();
    expect((await s.post(`/api/tickets/${second.id}/start`)).status).toBe(200);
  });

  it('does not limit a project whose lead is off, nor a server without the standing lead', async () => {
    const off = await setupBoard({ standingLead: true });
    const a = await ready(off, 'Dark mode');
    const b = await ready(off, 'Light mode');
    expect((await off.post(`/api/tickets/${a.id}/start`)).status).toBe(200);
    expect((await off.post(`/api/tickets/${b.id}/start`)).status).toBe(200);
    expect(off.board.standingTicketOf(off.project.id)).toBeNull();

    const none = await setupBoard();
    none.lead.leads.setEnabled(none.project.id, true);
    const c = await ready(none, 'Dark mode');
    const d = await ready(none, 'Light mode');
    expect((await none.post(`/api/tickets/${c.id}/start`)).status).toBe(200);
    expect((await none.post(`/api/tickets/${d.id}/start`)).status).toBe(200);
  });

  it('leaves a run that has its own lead alone when the lead was switched on after it started', async () => {
    const s = await setupBoard({ standingLead: true });
    await supportedWorkflow(s);
    giveVm(s);
    const first = await ready(s, 'Dark mode');
    const second = await ready(s, 'Light mode');
    expect((await s.post(`/api/tickets/${first.id}/start`)).status).toBe(200);
    s.lead.leads.setEnabled(s.project.id, true);
    // The first run keeps its own lead for good (ADR-0044 §6), so it does not hold the standing one.
    expect(s.board.standingTicketOf(s.project.id)).toBeNull();
    expect((await s.post(`/api/tickets/${second.id}/start`)).status).toBe(200);
    expect(s.board.standingTicketOf(s.project.id)).toBe(second.id);
  });

  it('lifts the limit when the lead is switched off while its run is still open', async () => {
    const s = await setupBoard({ standingLead: true });
    await leadOn(s);
    const first = await ready(s, 'Dark mode');
    const second = await ready(s, 'Light mode');
    expect((await s.post(`/api/tickets/${first.id}/start`)).status).toBe(200);
    expect((await s.post(`/api/tickets/${second.id}/start`)).status).toBe(409);
    // The first run is still a standing run and still open; with the lead off nobody serves it.
    s.lead.leads.setEnabled(s.project.id, false);
    expect(s.board.standingTicketOf(s.project.id)).toBe(first.id);
    expect((await s.post(`/api/tickets/${second.id}/start`)).status).toBe(200);
  });

  it('does not count a standing run that is over, though its ticket is still active', async () => {
    const s = await setupBoard({ standingLead: true });
    await leadOn(s);
    const first = await ready(s, 'Dark mode');
    const second = await ready(s, 'Light mode');
    const started = await s.post(`/api/tickets/${first.id}/start`);
    const runId = TicketDetailDtoSchema.parse(started.body).currentRun?.id ?? '';
    s.control.stopRun(runId);
    await s.settle();
    // A stopped run leaves the card in place (its ticket is not cancelled): the run is over.
    expect((await s.detail(first.id)).currentRun?.status).toMatch(/CANCEL/);
    expect(s.board.standingTicketOf(s.project.id)).toBeNull();
    expect((await s.post(`/api/tickets/${second.id}/start`)).status).toBe(200);
  });

  // Review fix (P2): the start awaits the git checks, so two Starts can both pass the first look.
  it('lets only one of two Starts that overlap work with the standing lead', async () => {
    const s = await setupBoard({ standingLead: true });
    await leadOn(s);
    const first = await ready(s, 'Dark mode');
    const second = await ready(s, 'Light mode');

    // Straight to the service, so both calls pass their first look before either one has awaited.
    const results = await Promise.allSettled([
      s.board.startTicket(first.id, {}),
      s.board.startTicket(second.id, {}),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refusal = results.find((r) => r.status === 'rejected');
    expect(refusal?.status === 'rejected' && refusal.reason).toMatchObject({
      status: 409,
      code: 'lead_busy',
    });
    const standing = s.db.connection
      .prepare("SELECT COUNT(*) FROM orchestration_runs WHERE lead_mode = 'standing'")
      .pluck()
      .get();
    expect(standing).toBe(1);
    expect(s.db.connection.prepare('SELECT COUNT(*) FROM orchestration_runs').pluck().get()).toBe(
      1,
    );
  });

  // Review fix (P2): a lead that is on but cannot work must not take a run it cannot serve.
  it('gives a run its own lead when the project has lost its VM', async () => {
    const s = await setupBoard({ standingLead: true });
    await leadOn(s);
    expect(s.workspace.projectVm.remove(s.project.id)).toBe(true);
    const first = await ready(s, 'Dark mode');
    const second = await ready(s, 'Light mode');

    const started = await s.post(`/api/tickets/${first.id}/start`);
    expect(started.status).toBe(200);
    const run = TicketDetailDtoSchema.parse(started.body).currentRun;
    expect(leadModeOf(s, run?.id)).not.toBe('standing');
    // Nothing standing, so a second Start is not held back either.
    expect(s.board.standingTicketOf(s.project.id)).toBeNull();
    expect((await s.post(`/api/tickets/${second.id}/start`)).status).toBe(200);
  });

  it('still serves a run when the owner edits the workflow after switching the lead on (ADR-0046 step B)', async () => {
    const s = await setupBoard({ standingLead: true });
    await leadOn(s);
    // The planner goes: that used to send the run to a lead of its own; the standing lead now
    // writes the plan itself. The flow-issue fallback is covered in tests/lead/flow-issues.test.ts.
    await supportedWorkflow(s, false);
    const first = await ready(s, 'Dark mode');

    const started = await s.post(`/api/tickets/${first.id}/start`);
    expect(started.status).toBe(200);
    const run = TicketDetailDtoSchema.parse(started.body).currentRun;
    expect(leadModeOf(s, run?.id)).toBe('standing');
    expect(s.board.standingTicketOf(s.project.id)).toBe(first.id);
  });

  // Review fix (P3): a cancelled ticket's run is still open until the stop is confirmed.
  it("keeps the limit while a cancelled ticket's run is still winding down", async () => {
    const s = await setupBoard({ standingLead: true });
    await leadOn(s);
    const first = await ready(s, 'Dark mode');
    const second = await ready(s, 'Light mode');
    const started = await s.post(`/api/tickets/${first.id}/start`);
    const runId = TicketDetailDtoSchema.parse(started.body).currentRun?.id ?? '';

    expect((await s.post(`/api/tickets/${first.id}/move`, { status: 'CANCELLED' })).status).toBe(
      200,
    );
    // The fake agents stop at once, but the stop settles asynchronously: wait for it, so it cannot
    // overwrite the state set below on a slow machine.
    await vi.waitFor(() => {
      const row = s.db.connection
        .prepare('SELECT status FROM orchestration_runs WHERE id = ?')
        .get(runId) as { status: string } | undefined;
      expect(row?.status).toBe('CANCELLED');
    });
    // Put the run back in the state a real stop passes through, with
    // its ticket already cancelled and the agents' exit not yet confirmed.
    s.db.connection
      .prepare("UPDATE orchestration_runs SET status = 'CANCELLING' WHERE id = ?")
      .run(runId);
    expect((await s.detail(first.id)).ticket.status).toBe('CANCELLED');
    const refused = await s.post(`/api/tickets/${second.id}/start`);
    expect(refused.status).toBe(409);
    expect(ErrorDtoSchema.parse(refused.body).error.code).toBe('lead_busy');

    s.db.connection
      .prepare("UPDATE orchestration_runs SET status = 'CANCELLED' WHERE id = ?")
      .run(runId);
    expect((await s.post(`/api/tickets/${second.id}/start`)).status).toBe(200);
  });
});
