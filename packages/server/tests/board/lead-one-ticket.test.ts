import { describe, expect, it } from 'vitest';
import { ErrorDtoSchema, TicketDetailDtoSchema } from '@acp/core/api';
import { setupBoard } from './helpers.js';

/*
 * ADR-0044 §8 step 6: the standing lead works one ticket per project at a time. A second Start is
 * refused with a plain sentence, not queued. Synthetic repository; no lead session starts.
 */

type Board = Awaited<ReturnType<typeof setupBoard>>;

/** A ticket moved to Ready; `start` is left to the test. */
async function ready(s: Board, title: string) {
  const ticket = await s.createTicket(title);
  expect((await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' })).status).toBe(200);
  return ticket;
}

describe('one ticket per project for the standing lead', () => {
  it('refuses a second Start while the lead works a ticket, and names the first', async () => {
    const s = await setupBoard({ standingLead: true });
    s.lead.leads.setEnabled(s.project.id, true);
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
    s.lead.leads.setEnabled(s.project.id, true);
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
    s.lead.leads.setEnabled(s.project.id, true);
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
    s.lead.leads.setEnabled(s.project.id, true);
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
});
