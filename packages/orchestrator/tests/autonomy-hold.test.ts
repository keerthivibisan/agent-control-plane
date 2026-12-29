// Synthetic data only. ADR-0046 step D, §7 and §8: the playbook hold, the lead's choice, the floor.
import { describe, expect, it } from 'vitest';
import { composeOpenTeam, deriveRoles, workflowTemplate, workflowTemplateV3 } from '@acp/core';
import type {
  AgentNode,
  CompileContext,
  LeadAutonomy,
  WorkflowGraphV3,
  WorkflowNodeV3,
} from '@acp/core';
import {
  chooseRunPlaybook,
  closeHold,
  continueStages,
  createRun,
  isHoldOverdue,
  ownerChat,
  cancelRun,
  completeCancellation,
  recoverAfterRestart,
  runWorkingMs,
} from '../src/index.js';
import type { CreateRunInput, PlaybookChoice, RunState } from '../src/index.js';
import { LEAD, PROJECT, REGISTERED, RUN, T0, TICKET, makeCtx, ok, refused } from './helpers.js';
import { KEY } from './loop-helpers.js';

const ctx: CompileContext = {
  projectMode: 'auto-edits',
  approvalCeilings: [],
  maxConcurrentHelpers: 3,
};
const todays = () => workflowTemplateV3('todays-setup');
const leadOnly = () => workflowTemplateV3('lead-only');
const bdd = () => workflowTemplateV3('bdd');

const TICKET_BRIEF = {
  ticketId: TICKET,
  leadPrompt: 'Ticket WEB-12: plan first',
  researcherPrompt: 'Ticket WEB-12: dark mode',
};

function create(
  graph: WorkflowGraphV3,
  o: { autonomy?: LeadAutonomy; hold?: boolean; floor?: WorkflowGraphV3 } = {},
) {
  const input: CreateRunInput = {
    runId: RUN,
    leadAgentRunId: LEAD,
    projectId: PROJECT,
    title: 'WEB-12 Dark mode',
    budget: { maxTokensPerAgent: 1000, softCostUsdPerRun: null },
    limits: { maxConcurrentHelpers: 3, maxDepth: 1 },
    ticket: TICKET_BRIEF,
    reviewLoop: { ticketKey: KEY, reviewer: 'agent', maxReworkRounds: 2 },
    graph,
    graphContext: ctx,
    leadAutonomy: o.autonomy ?? 'guided',
    ...(o.hold === false ? {} : { hold: { floor: o.floor ?? graph } }),
    registeredProjectIds: REGISTERED,
  };
  return createRun(input, makeCtx());
}

const held = (graph = todays(), o: Parameters<typeof create>[1] = {}) => ok(create(graph, o)).state;

function choice(graph: WorkflowGraphV3, over: Partial<PlaybookChoice> = {}): PlaybookChoice {
  return {
    playbook: { id: 'pb-2', name: 'Quick fix', source: 'lead' },
    graph,
    graphContext: ctx,
    ticket: TICKET_BRIEF,
    ...over,
  };
}

const choose = (s: RunState, graph: WorkflowGraphV3, by: 'lead' | 'owner' = 'lead', at = 1000) =>
  chooseRunPlaybook(s, { by, choice: choice(graph), reason: 'A small change.' }, makeCtx(at));

const message = (r: ReturnType<typeof choose>) => (r.ok ? '' : r.refusal.message);

describe('creating a run with a hold (ADR-0046 §7.1, §7.2)', () => {
  it('starts no agent: the run is PLANNING with only its lead (QUEUED) and the hold open', () => {
    const r = ok(create(todays()));
    expect(r.effects).toEqual([]);
    expect(r.state.run.status).toBe('PLANNING');
    expect(r.state.agents.map((a) => [a.kind, a.status])).toEqual([['lead', 'QUEUED']]);
    expect(r.state.hold).toMatchObject({ openedAt: new Date(T0).toISOString() });
    expect(r.state.leadAutonomy).toBe('guided');
    expect(r.state.decisions).toBeUndefined();
  });

  it('a run without a hold starts as before, and strict stores no mode', () => {
    const r = ok(create(todays(), { hold: false, autonomy: 'strict' }));
    expect(r.state.hold).toBeUndefined();
    expect(r.state.leadAutonomy).toBeUndefined();
    expect(r.effects.some((e) => e.type === 'start-agent')).toBe(true);
  });

  it('refuses a hold in a strict project and one without a version 3 graph', () => {
    expect(refused(create(todays(), { autonomy: 'strict' }))).toBe('invalid-input');
    // A version 2 graph has no version 3 floor to hold a choice to.
    const v2 = createRun(
      {
        runId: RUN,
        leadAgentRunId: LEAD,
        projectId: PROJECT,
        title: 'WEB-12',
        ticket: TICKET_BRIEF,
        graph: workflowTemplate('lead-only'),
        graphContext: ctx,
        leadAutonomy: 'guided',
        hold: { floor: todays() },
        registeredProjectIds: REGISTERED,
      },
      makeCtx(),
    );
    expect(refused(v2)).toBe('invalid-input');
  });

  it('a held run refuses the owner chat with a plain sentence', () => {
    const r = ownerChat(held(), 'hello', makeCtx(500));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.message).toContain('waits for the project lead');
  });
});

describe('the lead chooses the playbook (ADR-0046 §6.1)', () => {
  it('replaces the snapshot, records the decision, closes the hold and starts the agents', () => {
    const s = held(todays());
    const r = ok(choose(s, todays()));
    expect(r.state.hold).toBeUndefined();
    expect(r.state.playbook).toEqual({ id: 'pb-2', name: 'Quick fix', source: 'lead' });
    expect(r.state.decisions).toEqual([
      {
        seq: 1,
        kind: 'playbook',
        by: 'lead',
        subject: { id: 'pb-2', label: 'Quick fix' },
        reason: 'A small change.',
        at: new Date(T0 + 1000).toISOString(),
      },
    ]);
    // The agents start now, as they would have at creation.
    expect(r.effects.some((e) => e.type === 'start-agent' && e.agentRunId === LEAD)).toBe(true);
    expect(r.state.agents[0]?.stage).toBe('orchestrate');
  });

  it('follows the graph it was given, not the one the run was created with', () => {
    // The floor is the lead-only flow (no required role), so a richer playbook is allowed.
    const s = held(leadOnly(), { floor: leadOnly() });
    const r = ok(choose(s, todays()));
    expect(r.state.graph).toEqual(todays());
  });

  it("does not count the hold in the run's own time (§7.6)", () => {
    const s = held();
    const closedAt = 5 * 60_000;
    const r = ok(choose(s, todays(), 'lead', closedAt));
    // Six minutes after creation, five of them held: one minute of the run's own time.
    expect(runWorkingMs(r.state, new Date(T0 + 6 * 60_000))).toBe(60_000);
    // While the hold is open the run's time does not run at all.
    expect(runWorkingMs(s, new Date(T0 + 6 * 60_000))).toBe(0);
  });

  it('refuses when no hold is open (a run made without one, or a hold already closed)', () => {
    const plain = ok(create(todays(), { hold: false })).state;
    expect(message(choose(plain, todays()))).toContain('only be chosen while');
    const closed = ok(choose(held(), todays())).state;
    expect(refused(choose(closed, todays()))).toBe('invalid-input');
    expect(closed.decisions).toHaveLength(1);
  });

  it('refuses in a strict run', () => {
    const s = { ...held(), leadAutonomy: 'strict' } as RunState;
    expect(refused(choose(s, todays()))).toBe('not-lead');
  });

  it("refuses a graph that does not compile, and a helper limit that is not the run's", () => {
    const broken: WorkflowGraphV3 = { ...todays(), edges: [] };
    expect(refused(choose(held(), broken))).toBe('invalid-input');
    const r = chooseRunPlaybook(
      held(),
      {
        by: 'lead',
        choice: choice(todays(), { graphContext: { ...ctx, maxConcurrentHelpers: 2 } }),
        reason: 'x',
      },
      makeCtx(10),
    );
    expect(message(r)).toContain('helper limit');
  });

  it('refuses a planner prompt that does not match the playbook', () => {
    const r = chooseRunPlaybook(
      held(),
      {
        by: 'lead',
        choice: choice(todays(), { ticket: { ...TICKET_BRIEF, plannerPrompt: 'Plan it' } }),
        reason: 'x',
      },
      makeCtx(10),
    );
    expect(message(r)).toContain('planner prompt');
  });

  it('a refusal changes nothing: the hold stays open and no decision is kept', () => {
    const s = held();
    const r = choose(s, leadOnly());
    expect(r.ok).toBe(false);
    expect(s.hold).toBeDefined();
    expect(s.decisions).toBeUndefined();
  });
});

describe('the floor (ADR-0046 §4.4), refusal by part', () => {
  const swap = (
    g: WorkflowGraphV3,
    fn: (n: WorkflowNodeV3) => WorkflowNodeV3,
  ): WorkflowGraphV3 => ({
    ...g,
    nodes: g.nodes.map(fn),
  });
  const refusedFor = (floor: WorkflowGraphV3, chosen: WorkflowGraphV3) =>
    message(choose(held(floor, { floor }), chosen));

  it('a required role missing', () => {
    expect(refusedFor(todays(), leadOnly())).toContain('no required change reviewer');
  });

  it('a Checks block with other checks', () => {
    const floor = swap(todays(), (n) =>
      n.type === 'checks' ? { ...n, select: { kind: 'labels', labels: ['unit'] } } : n,
    );
    expect(refusedFor(floor, todays())).toContain('lacks the Checks block');
  });

  it('the Author block missing', () => {
    const chosen: WorkflowGraphV3 = {
      ...bdd(),
      nodes: bdd().nodes.filter((n) => n.type !== 'author'),
      edges: bdd().edges.filter((e) => e.to !== 'author'),
    };
    expect(refusedFor(bdd(), chosen)).toContain('no Author block');
  });

  it('a gate missing', () => {
    const chosen: WorkflowGraphV3 = {
      ...todays(),
      nodes: todays().nodes.filter((n) => n.type !== 'plan-approval'),
      edges: todays().edges.filter((e) => e.from !== 'plan-approval' && e.to !== 'plan-approval'),
    };
    expect(refusedFor(todays(), chosen)).toContain('plan-approval gate');
  });

  it('a looser approval mode on one role', () => {
    const strict = swap(todays(), (n) =>
      n.type === 'agent' && n.id === 'helpers' ? { ...n, approvalMode: 'manual' } : n,
    );
    const loose = swap(todays(), (n) =>
      n.type === 'agent' && n.id === 'helpers' ? { ...n, approvalMode: 'auto' } : n,
    );
    expect(refusedFor(strict, loose)).toContain('asks for less approval');
  });

  it('a plan gate that approves by itself, where the floor asks the owner', () => {
    const auto = swap(todays(), (n) => (n.type === 'plan-approval' ? { ...n, auto: true } : n));
    const asks = swap(todays(), (n) => (n.type === 'plan-approval' ? { ...n, auto: false } : n));
    expect(refusedFor(asks, auto)).toContain('approves plans by itself');
    // The other way round (the floor is automatic) is no weaker.
    expect(ok(choose(held(auto, { floor: auto }), asks)).state.hold).toBeUndefined();
  });

  it('a Checks block whose failures go to the lead, where the floor sends them to the owner', () => {
    const route = (r: 'owner' | 'lead') =>
      swap(todays(), (n) => (n.type === 'checks' ? { ...n, onFailure: r } : n));
    expect(refusedFor(route('owner'), route('lead'))).toContain('failures going to the owner');
  });

  it("the owner's own start is not held to the floor", () => {
    const s = held(todays(), { floor: todays() });
    const r = ok(choose(s, leadOnly(), 'owner'));
    expect(r.state.decisions?.[0]).toMatchObject({ kind: 'playbook', by: 'owner' });
  });

  it('a playbook that only adds to the floor is accepted', () => {
    const floor = leadOnly();
    expect(ok(choose(held(floor, { floor }), todays())).state.hold).toBeUndefined();
  });
});

describe('Open mode (ADR-0046 §8)', () => {
  const pool = bdd();
  const addOf = (id: string, over: Partial<AgentNode> = {}) => {
    const node = pool.nodes.find((n): n is AgentNode => n.type === 'agent' && n.id === id);
    const derived = deriveRoles(pool).get(id);
    if (node === undefined || derived === undefined || !derived.ok) throw new Error(id);
    return { node: { ...node, ...over }, role: derived.role };
  };

  it('accepts a team built by the engine and records each added block', () => {
    const team = composeOpenTeam(todays(), 'auto-edits', [addOf('developer')]);
    if (!team.ok) throw new Error(team.issues.join());
    const s = held(todays(), { autonomy: 'open' });
    const r = ok(
      chooseRunPlaybook(
        s,
        { by: 'lead', choice: choice(team.graph, { added: team.added }), reason: 'More hands.' },
        makeCtx(10),
      ),
    );
    expect(r.state.decisions?.map((d) => [d.kind, d.subject.label])).toEqual([
      ['playbook', 'Quick fix'],
      ['playbook', 'Developer'],
    ]);
    expect(r.state.graph?.nodes.some((n) => n.id === team.added[0]?.id)).toBe(true);
  });

  it('refuses added blocks in a guided project', () => {
    const team = composeOpenTeam(todays(), 'auto-edits', [addOf('developer')]);
    if (!team.ok) throw new Error(team.issues.join());
    const r = chooseRunPlaybook(
      held(todays(), { autonomy: 'guided' }),
      { by: 'lead', choice: choice(team.graph, { added: team.added }), reason: 'x' },
      makeCtx(10),
    );
    expect(message(r)).toContain('open project');
  });

  it('refuses more than four added blocks', () => {
    const added = Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, label: `A${i}` }));
    const r = chooseRunPlaybook(
      held(todays(), { autonomy: 'open' }),
      { by: 'lead', choice: choice(todays(), { added }), reason: 'x' },
      makeCtx(10),
    );
    expect(message(r)).toContain('At most 4');
  });

  it('keeps the floor: an added team on a weaker base is still refused', () => {
    const team = composeOpenTeam(leadOnly(), 'auto-edits', [addOf('developer')]);
    if (!team.ok) throw new Error(team.issues.join());
    const floor = todays();
    const r = chooseRunPlaybook(
      held(floor, { autonomy: 'open', floor }),
      { by: 'lead', choice: choice(team.graph, { added: team.added }), reason: 'x' },
      makeCtx(10),
    );
    expect(message(r)).toContain('weaker than the project');
  });
});

describe('the hold closes without a choice (ADR-0046 §7.4)', () => {
  it.each([
    ['owner', 'owner'],
    ['lead-off', 'app'],
    ['timeout', 'app'],
  ] as const)('%s: the run proceeds with its own playbook and says who closed it', (closer, by) => {
    const s = held();
    const r = ok(closeHold(s, closer, makeCtx(2000)));
    expect(r.state.hold).toBeUndefined();
    expect(r.state.graph).toEqual(s.graph);
    expect(r.state.playbook).toBeUndefined();
    expect(r.state.decisions).toEqual([
      expect.objectContaining({
        kind: 'hold-closed',
        by,
        subject: { id: null, label: closer },
        reason: '',
      }),
    ]);
    expect(r.effects.some((e) => e.type === 'start-agent')).toBe(true);
  });

  it('refuses when there is no hold', () => {
    expect(
      refused(closeHold(ok(create(todays(), { hold: false })).state, 'timeout', makeCtx())),
    ).toBe('invalid-input');
  });

  it('knows when the limit has passed', () => {
    const s = held();
    expect(isHoldOverdue(s, new Date(T0 + 599_999), 600_000)).toBe(false);
    expect(isHoldOverdue(s, new Date(T0 + 600_000), 600_000)).toBe(true);
    expect(
      isHoldOverdue(ok(closeHold(s, 'timeout', makeCtx(1))).state, new Date(T0 + 9e9), 600_000),
    ).toBe(false);
  });

  it('a restart during the hold keeps it, marked recovered, and starts nothing', () => {
    const r = ok(recoverAfterRestart(held(), makeCtx(3000)));
    expect(r.state.hold).toMatchObject({ recovered: true, ticket: TICKET_BRIEF });
    expect(r.state.run.status).toBe('PLANNING');
    expect(r.effects).toEqual([]);
    expect(r.state.agents.map((a) => [a.kind, a.status])).toEqual([['lead', 'QUEUED']]);
    expect(r.state.decisions?.map((d) => [d.kind, d.subject.label])).toEqual([
      ['hold-closed', 'restart'],
    ]);
  });

  it('a recovered hold takes no choice from the lead and no limit or closer from the app', () => {
    const r = ok(recoverAfterRestart(held(), makeCtx(3000)));
    expect(message(choose(r.state, leadOnly()))).toContain('that time is over');
    expect(refused(closeHold(r.state, 'timeout', makeCtx(4000)))).toBe('invalid-input');
    expect(isHoldOverdue(r.state, new Date(T0 + 9e9), 600_000)).toBe(false);
  });

  it("the owner's Continue starts the playbook in the snapshot after a restart", () => {
    const recovered = ok(recoverAfterRestart(held(), makeCtx(3000))).state;
    // A second restart records nothing more and keeps the hold.
    const again = ok(recoverAfterRestart(recovered, makeCtx(3500))).state;
    expect(again.decisions).toHaveLength(1);
    const r = ok(continueStages(again, makeCtx(4000)));
    expect(r.state.hold).toBeUndefined();
    expect(r.state.run.status).toBe('PLANNING');
    expect(r.state.graph).toEqual(held().graph);
    expect(r.effects.some((e) => e.type === 'start-agent')).toBe(true);
    // It is the same start a run without a hold makes.
    const plain = ok(create(todays(), { hold: false }));
    expect(r.effects.map((e) => e.type).sort()).toEqual(plain.effects.map((e) => e.type).sort());
    expect(r.state.agents.map((a) => a.kind).sort()).toEqual(
      plain.state.agents.map((a) => a.kind).sort(),
    );
  });

  it('Continue refuses a hold that is still open (nothing was recovered)', () => {
    expect(refused(continueStages(held(), makeCtx(4000)))).toBe('run-not-active');
  });
});

/** The run with its hold's lead brief replaced (an older version kept none). */
function withLeadBrief(state: RunState, leadPrompt: string, recovered = false): RunState {
  const hold = state.hold;
  if (hold === undefined) throw new Error('the run has no hold');
  return {
    ...state,
    hold: {
      ...hold,
      ...(recovered && { recovered: true as const }),
      ticket: { ticketId: TICKET, leadPrompt },
    },
  };
}
const withoutBrief = (recovered = false): RunState => withLeadBrief(held(), '', recovered);

describe('Stop on a run that waits for the playbook (ADR-0046 §7)', () => {
  it('Stop in the hold clears it and records why; nothing can start the run afterwards', () => {
    const r = ok(cancelRun(held(), makeCtx(2000)));
    expect(r.state.hold).toBeUndefined();
    expect(r.state.run.status).toBe('CANCELLING');
    expect(r.state.decisions?.map((d) => [d.kind, d.by, d.subject.label])).toEqual([
      ['hold-closed', 'app', 'stopped'],
    ]);
    expect(r.effects.some((e) => e.type === 'start-agent')).toBe(false);
    expect(refused(choose(r.state, todays()))).toBe('invalid-input');
    expect(refused(closeHold(r.state, 'owner', makeCtx(3000)))).toBe('invalid-input');
    // The stop ends; the run stays stopped.
    const ended = ok(completeCancellation(r.state, makeCtx(4000))).state;
    expect(ended.run.status).toBe('CANCELLED');
    expect(refused(choose(ended, todays()))).toBe('invalid-input');
    expect(refused(closeHold(ended, 'timeout', makeCtx(5000)))).toBe('invalid-input');
  });

  it('Stop on a recovered hold clears it too, after the restart record', () => {
    const recovered = ok(recoverAfterRestart(held(), makeCtx(3000))).state;
    const r = ok(cancelRun(recovered, makeCtx(4000)));
    expect(r.state.hold).toBeUndefined();
    expect(r.state.decisions?.map((d) => d.subject.label)).toEqual(['restart', 'stopped']);
    expect(refused(continueStages(r.state, makeCtx(5000)))).toBe('run-cancelling');
  });

  it('a choice and a close refuse a stopping or ended run on their own, whatever the hold says', () => {
    for (const status of ['CANCELLING', 'CANCELLED', 'FAILED'] as const) {
      const s = { ...held(), run: { ...held().run, status } };
      expect(s.hold).toBeDefined();
      expect(message(choose(s, todays()))).toContain('that time is over');
      expect(message(choose(s, todays(), 'owner'))).toContain('that time is over');
      expect(refused(closeHold(s, 'owner', makeCtx(3000)))).toBe('invalid-input');
      expect(refused(closeHold(s, 'timeout', makeCtx(3000)))).toBe('invalid-input');
    }
  });
});

describe('a stored hold without its briefs (ADR-0046 §7.5)', () => {
  it('a restart drops it as it would any interrupted run, and records the restart', () => {
    const r = ok(recoverAfterRestart(withoutBrief(), makeCtx(3000)));
    expect(r.state.hold).toBeUndefined();
    expect(r.state.run.status).toBe('NEEDS_REVIEW');
    expect(r.state.decisions?.map((d) => [d.kind, d.subject.label])).toEqual([
      ['hold-closed', 'restart'],
    ]);
    expect(r.effects).toEqual([]);
  });

  it('one already marked recovered is dropped without a second record', () => {
    const first = ok(recoverAfterRestart(held(), makeCtx(3000))).state;
    const legacy = withLeadBrief(first, '');
    const r = ok(recoverAfterRestart(legacy, makeCtx(3500)));
    expect(r.state.hold).toBeUndefined();
    expect(r.state.decisions).toHaveLength(1);
  });

  it('Continue refuses a recovered hold with an empty lead brief and starts nothing', () => {
    const s = withoutBrief(true);
    const r = continueStages(s, makeCtx(4000));
    expect(refused(r)).toBe('invalid-input');
    expect(s.hold).toBeDefined();
    expect(s.agents.map((a) => a.kind)).toEqual(['lead']);
    // A blank brief is no brief.
    const blank = withLeadBrief(s, '  ', true);
    expect(refused(continueStages(blank, makeCtx(4000)))).toBe('invalid-input');
  });
});
