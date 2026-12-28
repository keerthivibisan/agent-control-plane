// Synthetic data only (ADR-0046 step F, §6.4): who set a ticket's type, and classify_ticket.
import { describe, expect, it } from 'vitest';
import { CreateTicketRequestSchema } from '../src/api/workspace.js';
import { LeadToolInputs } from '../src/orchestration/orchestration.js';
import { StandingLeadToolInputs } from '../src/orchestration/standing-lead-tools.js';
import {
  TICKET_TYPE_REASON_MAX,
  TicketSchema,
  TicketTypeSourceSchema,
} from '../src/workspace/workspace.js';

const ticket = {
  id: 't-1',
  projectId: 'p-1',
  key: 'WEB-1',
  title: 'Dark mode',
  description: '',
  type: 'feature',
  priority: 'medium',
  labels: [],
  status: 'BACKLOG',
  currentRunId: null,
  createdAt: '2026-12-28T10:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z',
};

describe("a ticket's type source", () => {
  it('is owner, default or lead, and a ticket always has one', () => {
    expect(TicketTypeSourceSchema.options).toEqual(['owner', 'default', 'lead']);
    expect(TicketSchema.safeParse({ ...ticket, typeSource: 'lead' }).success).toBe(true);
    expect(TicketSchema.safeParse(ticket).success).toBe(false);
    expect(TicketSchema.safeParse({ ...ticket, typeSource: 'system' }).success).toBe(false);
  });

  it("keeps the lead's reason to 300 characters", () => {
    const at = (typeReason: string) =>
      TicketSchema.safeParse({ ...ticket, typeSource: 'lead', typeReason }).success;
    expect(at('x'.repeat(TICKET_TYPE_REASON_MAX))).toBe(true);
    expect(at('x'.repeat(TICKET_TYPE_REASON_MAX + 1))).toBe(false);
  });
});

describe('creating a ticket without a type (CreateTicketRequest)', () => {
  it('leaves the type absent: the schema adds no default, so the two cases stay apart', () => {
    const open = CreateTicketRequestSchema.parse({ title: 'T' });
    expect(open.type).toBeUndefined();
    expect('type' in open).toBe(false);
    expect(CreateTicketRequestSchema.parse({ title: 'T', type: 'bug' }).type).toBe('bug');
    expect(CreateTicketRequestSchema.safeParse({ title: 'T', type: 'epic' }).success).toBe(false);
  });
});

describe('classify_ticket (ADR-0046 §6.4)', () => {
  const good = { ticket: 'WEB-1', type: 'bug', reason: 'It fixes a crash.' };
  it('takes a ticket, one of the four types and a reason of 1 to 300 characters', () => {
    expect(LeadToolInputs.classify_ticket.safeParse(good).success).toBe(true);
    expect(LeadToolInputs.classify_ticket.safeParse({ ...good, type: 'epic' }).success).toBe(false);
    expect(LeadToolInputs.classify_ticket.safeParse({ ...good, reason: '' }).success).toBe(false);
    expect(
      LeadToolInputs.classify_ticket.safeParse({ ...good, reason: 'x'.repeat(301) }).success,
    ).toBe(false);
    expect(LeadToolInputs.classify_ticket.safeParse({ ...good, ticket: '' }).success).toBe(false);
    expect(LeadToolInputs.classify_ticket.safeParse({ type: 'bug', reason: 'x' }).success).toBe(
      false,
    );
  });

  it("a standing lead's version carries the run's id", () => {
    expect(
      StandingLeadToolInputs.classify_ticket.safeParse({ ...good, runId: 'r-1' }).success,
    ).toBe(true);
    expect(StandingLeadToolInputs.classify_ticket.safeParse(good).success).toBe(false);
  });
});
