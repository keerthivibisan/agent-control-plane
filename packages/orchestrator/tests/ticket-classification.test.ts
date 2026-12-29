// Synthetic data only. ADR-0046 step F, §6.4: the engine's side of classify_ticket. The server
// checks the ticket and its source; the engine checks the hold and the mode, and records the
// decision. Nothing else about the run changes: its playbook and its floor are fixed at Start.
import { describe, expect, it } from 'vitest';
import { workflowTemplateV3 } from '@acp/core';
import type { CompileContext, LeadAutonomy, WorkflowGraphV3 } from '@acp/core';
import { chooseRunPlaybook, closeHold, createRun, recordTicketType } from '../src/index.js';
import type { CreateRunInput, RunState } from '../src/index.js';
import { LEAD, PROJECT, REGISTERED, RUN, T0, TICKET, makeCtx, ok, refused } from './helpers.js';
import { KEY, leadTool } from './loop-helpers.js';

const ctx: CompileContext = {
  projectMode: 'auto-edits',
  approvalCeilings: [],
  maxConcurrentHelpers: 3,
};
const todays = () => workflowTemplateV3('todays-setup');
const REASON = 'The ticket repairs a crash.';

function create(o: { autonomy?: LeadAutonomy; hold?: boolean } = {}) {
  const graph: WorkflowGraphV3 = todays();
  const input: CreateRunInput = {
    runId: RUN,
    leadAgentRunId: LEAD,
    projectId: PROJECT,
    title: 'WEB-12 Dark mode',
    budget: { maxTokensPerAgent: 1000, softCostUsdPerRun: null },
    limits: { maxConcurrentHelpers: 3, maxDepth: 1 },
    ticket: {
      ticketId: TICKET,
      leadPrompt: 'Ticket WEB-12: plan first',
      researcherPrompt: 'Ticket WEB-12: dark mode',
    },
    reviewLoop: { ticketKey: KEY, reviewer: 'agent', maxReworkRounds: 2 },
    graph,
    graphContext: ctx,
    leadAutonomy: o.autonomy ?? 'guided',
    ...(o.hold === false ? {} : { hold: { floor: graph } }),
    registeredProjectIds: REGISTERED,
  };
  return createRun(input, makeCtx());
}

const held = (autonomy: LeadAutonomy = 'guided') => ok(create({ autonomy })).state;
const classify = (s: RunState, type: 'bug' | 'chore' = 'bug') =>
  recordTicketType(s, { type, reason: REASON }, makeCtx(1000));

describe("the engine records the lead's proposal for the ticket type (ADR-0046 §6.4)", () => {
  it.each(['guided', 'open'] as const)('records a decision in the hold of a %s run', (mode) => {
    const s = held(mode);
    const r = ok(classify(s));
    expect(r.state.decisions).toEqual([
      {
        seq: 1,
        kind: 'classify',
        by: 'lead',
        subject: { id: 'bug', label: 'Ticket type: bug' },
        reason: REASON,
        at: new Date(T0 + 1000).toISOString(),
      },
    ]);
    expect(r.effects).toEqual([]);
  });

  it('changes nothing else: the hold stays open, the graph and the playbook stay as they were', () => {
    const s = held();
    const r = ok(classify(s, 'chore'));
    expect(r.state.hold).toEqual(s.hold);
    expect(r.state.graph).toEqual(s.graph);
    expect(r.state.playbook).toEqual(s.playbook);
    expect(r.state.run.status).toBe('PLANNING');
    expect(r.state.agents.map((a) => [a.kind, a.status])).toEqual([['lead', 'QUEUED']]);
    expect(r.state.leadAutonomy).toBe(s.leadAutonomy);
  });

  it('the choice that follows still works and keeps the proposal in the list, in order', () => {
    const afterClassify = ok(classify(held())).state;
    const chosen = ok(
      chooseRunPlaybook(
        afterClassify,
        {
          by: 'lead',
          choice: {
            playbook: { id: 'pb-2', name: 'Quick fix', source: 'lead' },
            graph: todays(),
            graphContext: ctx,
            ticket: {
              ticketId: TICKET,
              leadPrompt: 'Ticket WEB-12: plan first',
              researcherPrompt: 'Ticket WEB-12: dark mode',
            },
          },
          reason: 'A small change.',
        },
        makeCtx(2000),
      ),
    ).state;
    expect(chosen.decisions?.map((d) => [d.seq, d.kind])).toEqual([
      [1, 'classify'],
      [2, 'playbook'],
    ]);
  });

  it('refuses once the hold has closed: the time to propose a type is over', () => {
    const closed = ok(closeHold(held(), 'owner', makeCtx(2000))).state;
    const r = classify(closed);
    expect(refused(r)).toBe('invalid-input');
    if (!r.ok) expect(r.refusal.message).toContain('waits for the choice of playbook');
  });

  it('refuses in a run that never had a hold (a strict project, or a run of its own)', () => {
    const noHold = ok(create({ hold: false })).state;
    expect(refused(classify(noHold))).toBe('invalid-input');
    const strict = ok(create({ autonomy: 'strict', hold: false })).state;
    expect(refused(classify(strict))).toBe('invalid-input');
    expect(strict.decisions).toBeUndefined();
  });
});

describe("classify_ticket through the run engine's own lead tool call", () => {
  const call = (s: RunState, input: unknown = { ticket: 'WEB-12', type: 'bug', reason: REASON }) =>
    leadTool(s, 'classify_ticket', input);

  it('is answered by the server, never by the engine: the call is refused here', () => {
    const open = ok(closeHold(held(), 'owner', makeCtx(2000))).state;
    const r = call(open);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.message).toContain('project lead');
    // In the hold the engine admits only the choice and a read, so this is refused there too.
    expect(call(held()).ok).toBe(false);
    expect(held().decisions).toBeUndefined();
  });

  it('refuses input that does not parse', () => {
    const open = ok(closeHold(held(), 'owner', makeCtx(2000))).state;
    expect(refused(call(open, { ticket: 'WEB-12', type: 'epic', reason: REASON }))).toBe(
      'invalid-input',
    );
  });
});
