import { describe, expect, it } from 'vitest';
import {
  DecisionReasonSchema,
  LeadToolInputs,
  MAX_OPEN_ADDED_BLOCKS,
  WorkflowGraphV3Schema,
  agentRoleKeys,
  compileWorkflowV3,
  composeOpenTeam,
  deriveRoles,
  floorIssues,
  isRequiredBlock,
  leadMayDecide,
  managedToolNames,
  requiredRoleKeys,
  skipBlocks,
  standingLeadToolsFor,
  validateWorkflowGraphV3,
  workflowTemplateV3,
  type AgentNode,
  type CompileContext,
  type WorkflowGraphV3,
  type WorkflowNodeV3,
} from '../src/index.js';

/*
 * ADR-0046 §3 to §8 (step D): requirements, the floor, skipping blocks, Open mode's team, the
 * tool lists by mode. Pure functions only; the engine and the server have their own tests.
 */

const ctx: CompileContext = {
  projectMode: 'auto-edits',
  approvalCeilings: [],
  maxConcurrentHelpers: 3,
};
const errorsOf = (g: WorkflowGraphV3) =>
  validateWorkflowGraphV3(g, { projectMode: 'auto-edits' }).filter((i) => i.severity === 'error');
const todays = () => workflowTemplateV3('todays-setup');

function patch(
  g: WorkflowGraphV3,
  fn: (n: WorkflowNodeV3) => WorkflowNodeV3 | null,
): WorkflowGraphV3 {
  return WorkflowGraphV3Schema.parse({
    ...g,
    nodes: g.nodes.flatMap((n) => {
      const out = fn(n);
      return out === null ? [] : [out];
    }),
  });
}
const withAgent = (g: WorkflowGraphV3, id: string, extra: Partial<AgentNode>) =>
  patch(g, (n) => (n.type === 'agent' && n.id === id ? { ...n, ...extra } : n));

describe('required and optional blocks (ADR-0046 §4.1)', () => {
  it('makes the change reviewer required by default and a helper optional', () => {
    const g = todays();
    expect(isRequiredBlock(g, 'review')).toBe(true);
    expect(isRequiredBlock(g, 'helpers')).toBe(false);
    expect([...requiredRoleKeys(g)]).toEqual(['reviewer:change']);
  });

  it("takes the block's own flag over the role default, both ways", () => {
    const g = todays();
    expect(isRequiredBlock(withAgent(g, 'review', { requirement: 'optional' }), 'review')).toBe(
      false,
    );
    expect(isRequiredBlock(withAgent(g, 'helpers', { requirement: 'required' }), 'helpers')).toBe(
      true,
    );
  });

  it('is false for a block that does not exist or is not an Agent block', () => {
    const g = todays();
    expect(isRequiredBlock(g, 'nope')).toBe(false);
    expect(isRequiredBlock(g, 'checks')).toBe(false);
  });
});

describe('the floor (ADR-0046 §4.4)', () => {
  it('has no issue against itself, and none for a playbook that only adds', () => {
    const g = todays();
    expect(floorIssues(g, g, 'auto-edits')).toEqual([]);
  });

  it('names a missing required role', () => {
    const issues = floorIssues(todays(), workflowTemplateV3('lead-only'), 'auto-edits');
    expect(issues.map((i) => i.part)).toContain('required-role');
  });

  it('names a Checks block with another command set or place', () => {
    const floor = patch(todays(), (n) =>
      n.type === 'checks' ? { ...n, select: { kind: 'labels', labels: ['unit'] } } : n,
    );
    const same = todays();
    expect(floorIssues(floor, same, 'auto-edits').map((i) => i.part)).toContain('checks');
    const other = patch(todays(), (n) =>
      n.type === 'checks' ? { ...n, select: { kind: 'labels', labels: ['lint'] } } : n,
    );
    expect(floorIssues(floor, other, 'auto-edits').map((i) => i.part)).toContain('checks');
    expect(floorIssues(floor, floor, 'auto-edits')).toEqual([]);
    const elsewhere = patch(todays(), (n) =>
      n.type === 'checks'
        ? { ...n, select: { kind: 'labels', labels: ['unit'] }, place: 'change' }
        : n,
    );
    expect(floorIssues(floor, elsewhere, 'auto-edits').map((i) => i.part)).toContain('checks');
  });

  it("names a Checks block whose failures go to another route than the floor's", () => {
    const route = (r: 'owner' | 'lead') =>
      patch(todays(), (n) => (n.type === 'checks' ? { ...n, onFailure: r } : n));
    expect(floorIssues(route('owner'), route('lead'), 'auto-edits').map((i) => i.part)).toContain(
      'checks',
    );
    expect(floorIssues(route('owner'), route('owner'), 'auto-edits')).toEqual([]);
    // Only the route differs: the message says so and names the floor's route, not "lacks".
    const [issue] = floorIssues(route('owner'), route('lead'), 'auto-edits');
    expect(issue?.message).toContain('failures going to the owner');
    expect(issue?.message).not.toContain('lacks');
    // A block with other checks, or elsewhere, still reads as lacking.
    const other = patch(todays(), (n) =>
      n.type === 'checks' ? { ...n, select: { kind: 'labels', labels: ['lint'] } } : n,
    );
    expect(floorIssues(route('owner'), other, 'auto-edits')[0]?.message).toContain('lacks');
  });

  it('names a plan gate that approves by itself where the floor asks the owner', () => {
    const auto = (on: boolean) =>
      patch(todays(), (n) => (n.type === 'plan-approval' ? { ...n, auto: on } : n));
    const issues = floorIssues(auto(false), auto(true), 'auto-edits');
    expect(issues.map((i) => i.part)).toEqual(['gate']);
    expect(floorIssues(auto(true), auto(false), 'auto-edits')).toEqual([]);
    expect(floorIssues(auto(true), auto(true), 'auto-edits')).toEqual([]);
  });

  it('names a missing Author block', () => {
    const floor = workflowTemplateV3('bdd');
    const chosen = patch(floor, (n) => (n.type === 'author' ? null : n));
    // The When arrow into the Author goes with it, as a graph cannot keep a dangling arrow.
    const clean = WorkflowGraphV3Schema.parse({
      ...chosen,
      edges: chosen.edges.filter((e) => e.to !== 'author'),
    });
    expect(floorIssues(floor, clean, 'auto-edits').map((i) => i.part)).toContain('author');
  });

  it('names a missing gate', () => {
    const floor = todays();
    const chosen = WorkflowGraphV3Schema.parse({
      ...floor,
      nodes: floor.nodes.filter((n) => n.type !== 'plan-approval'),
      edges: floor.edges.filter((e) => e.from !== 'plan-approval' && e.to !== 'plan-approval'),
    });
    expect(floorIssues(floor, chosen, 'auto-edits').map((i) => i.part)).toContain('gate');
  });

  it("names an editing block that asks for less approval than the floor's strictest of its role", () => {
    const floor = withAgent(todays(), 'helpers', { approvalMode: 'manual' });
    const looser = withAgent(todays(), 'helpers', { approvalMode: 'auto-edits' });
    expect(floorIssues(floor, looser, 'auto-edits').map((i) => i.part)).toEqual(['approval']);
    const same = withAgent(todays(), 'helpers', { approvalMode: 'manual' });
    expect(floorIssues(floor, same, 'auto-edits')).toEqual([]);
    // A project default counts as the block's mode when it sets none.
    expect(floorIssues(floor, todays(), 'auto-edits').map((i) => i.part)).toEqual(['approval']);
    expect(floorIssues(todays(), floor, 'auto-edits')).toEqual([]);
  });

  it('holds each role to its own strictest mode, not to the strictest of all editing roles', () => {
    // A helper that asks for manual approval and a tester that asks for auto-edits: the same flow
    // chosen again is within its own floor.
    const bdd = workflowTemplateV3('bdd');
    const keys = agentRoleKeys(bdd);
    const mixed = patch(bdd, (n) => {
      if (n.type !== 'agent') return n;
      const key = keys.get(n.id);
      if (key === 'worker') return { ...n, approvalMode: 'manual' };
      return key === 'tester' ? { ...n, approvalMode: 'auto-edits' } : n;
    });
    expect(floorIssues(mixed, mixed, 'auto-edits')).toEqual([]);
  });

  it("holds a role the floor lacks to the floor's strictest editing block", () => {
    const floor = withAgent(todays(), 'helpers', { approvalMode: 'manual' });
    const bdd = workflowTemplateV3('bdd');
    const looseBdd = patch(bdd, (n) =>
      n.type === 'agent' && n.id === 'unit-tests' ? { ...n, approvalMode: 'auto-edits' } : n,
    );
    const issues = floorIssues(floor, looseBdd, 'auto-edits').filter((i) => i.part === 'approval');
    expect(issues.length).toBeGreaterThan(0);
  });
});

describe('skipBlocks (ADR-0046 §6)', () => {
  it('removes the block and its arrows and leaves a graph that validates', () => {
    const r = skipBlocks(todays(), ['helpers']);
    expect(r.removed.map((n) => n.id)).toContain('helpers');
    expect(r.graph.nodes.some((n) => n.id === 'helpers')).toBe(false);
    expect(r.graph.edges.some((e) => e.from === 'helpers' || e.to === 'helpers')).toBe(false);
  });

  it('ignores an id that is not an Agent block', () => {
    const g = todays();
    const r = skipBlocks(g, ['checks', 'orchestrate', 'ticket-merge']);
    expect(r.removed).toEqual([]);
    expect(r.graph.nodes).toEqual(g.nodes);
  });

  it('takes a block that lost its role with it (the cascade a ticket type has)', () => {
    // Without the helper, the change reviewer has nothing to review.
    const r = skipBlocks(todays(), ['helpers']);
    expect(r.removed.map((n) => n.id).sort()).toEqual(['helpers', 'review']);
  });

  it('bridges a tester skipped between two gates and reports no lost gate arrow', () => {
    const r = skipBlocks(workflowTemplateV3('bdd'), ['unit-tests']);
    expect(r.removed.map((n) => n.id)).toContain('unit-tests');
    expect(r.gateArrowsLost).toEqual([]);
    expect(r.graph.edges.some((e) => e.from === 'ticket-merge' && e.to === 'owner-merge')).toBe(
      true,
    );
  });

  it('reports the gate arrow a skipped planner takes away', () => {
    const g = workflowTemplateV3('todays-setup', { planner: true });
    const planner = [...agentRoleKeys(g)].find(([, k]) => k === 'planner');
    expect(planner).toBeDefined();
    const r = skipBlocks(g, [planner![0]]);
    expect(r.planRedrawn).toBe(true);
    expect(r.gateArrowsLost.map((e) => `${e.from}>${e.to}`)).toEqual(['plan-approval>orchestrate']);
  });

  it('reports no gate arrows when a block off the gates goes', () => {
    const r = skipBlocks(workflowTemplateV3('bdd'), ['behaviour']);
    expect(r.gateArrowsLost).toEqual([]);
  });
});

describe('composeOpenTeam (ADR-0046 §8)', () => {
  const pool = workflowTemplateV3('bdd');
  const addOf = (id: string, from: WorkflowGraphV3 = pool, patchNode: Partial<AgentNode> = {}) => {
    const node = from.nodes.find((n): n is AgentNode => n.type === 'agent' && n.id === id);
    const derived = deriveRoles(from).get(id);
    if (node === undefined || derived === undefined || !derived.ok) throw new Error(id);
    return { node: { ...node, ...patchNode }, role: derived.role };
  };
  const base = () => todays();
  const ok = (r: ReturnType<typeof composeOpenTeam>) => {
    if (!r.ok) throw new Error(r.issues.join('; '));
    return r;
  };

  it('refuses more than four blocks', () => {
    const many = Array.from({ length: MAX_OPEN_ADDED_BLOCKS + 1 }, () => addOf('developer'));
    const r = composeOpenTeam(base(), 'auto-edits', many);
    expect(r).toEqual({ ok: false, issues: ['At most 4 blocks can be added.'] });
  });

  it('refuses a researcher, a planner and a change reviewer', () => {
    const r = composeOpenTeam(base(), 'auto-edits', [addOf('behaviour')]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues[0]).toContain('only those can be added');
  });

  it('adds a helper with an implement arrow from the lead and a review arrow to the change reviewer', () => {
    const r = ok(composeOpenTeam(base(), 'auto-edits', [addOf('developer')]));
    expect(r.added.map((a) => a.label)).toEqual(['Developer']);
    const id = r.added[0]!.id;
    const arrows = r.graph.edges.filter((e) => e.from === id || e.to === id);
    expect(arrows.map((e) => `${e.type}:${e.from}>${e.to}`).sort()).toEqual(
      [`implement:orchestrate>${id}`, `review:${id}>review`].sort(),
    );
    expect(errorsOf(r.graph)).toEqual([]);
    expect(() => compileWorkflowV3(r.graph, ctx)).not.toThrow();
  });

  it('gives a helper to the lead for review when the playbook has no change reviewer', () => {
    const r = ok(
      composeOpenTeam(workflowTemplateV3('lead-only'), 'auto-edits', [addOf('developer')]),
    );
    const id = r.added[0]!.id;
    expect(
      r.graph.edges.some((e) => e.type === 'review' && e.from === id && e.to === 'orchestrate'),
    ).toBe(true);
    expect(errorsOf(r.graph)).toEqual([]);
  });

  it('splices a tester in before the owner merge', () => {
    const r = ok(composeOpenTeam(base(), 'auto-edits', [addOf('unit-tests')]));
    const id = r.added[0]!.id;
    expect(
      r.graph.edges.some((e) => e.type === 'test' && e.from === 'ticket-merge' && e.to === id),
    ).toBe(true);
    expect(
      r.graph.edges.some((e) => e.type === 'flow' && e.from === id && e.to === 'owner-merge'),
    ).toBe(true);
    expect(r.graph.edges.some((e) => e.from === 'ticket-merge' && e.to === 'owner-merge')).toBe(
      false,
    );
    expect(errorsOf(r.graph)).toEqual([]);
    expect(() => compileWorkflowV3(r.graph, ctx)).not.toThrow();
  });

  it("never loosens approval: the stricter of its own and the base's strictest for the role", () => {
    const strictBase = withAgent(base(), 'helpers', { approvalMode: 'manual' });
    const r = ok(
      composeOpenTeam(strictBase, 'auto-edits', [
        addOf('developer', pool, { approvalMode: 'full-auto' }),
      ]),
    );
    const added = r.graph.nodes.find((n) => n.id === r.added[0]!.id) as AgentNode;
    expect(added.approvalMode).toBe('manual');
    // The playbook's own stricter mode stays.
    const r2 = ok(
      composeOpenTeam(withAgent(base(), 'helpers', { approvalMode: 'full-auto' }), 'auto-edits', [
        addOf('developer', pool, { approvalMode: 'manual' }),
      ]),
    );
    expect((r2.graph.nodes.find((n) => n.id === r2.added[0]!.id) as AgentNode).approvalMode).toBe(
      'manual',
    );
  });

  it('holds a role the base lacks to its strictest editing block', () => {
    const strictBase = withAgent(base(), 'helpers', { approvalMode: 'manual' });
    const r = ok(
      composeOpenTeam(strictBase, 'auto-edits', [
        addOf('unit-tests', pool, { approvalMode: 'full-auto' }),
      ]),
    );
    expect((r.graph.nodes.find((n) => n.id === r.added[0]!.id) as AgentNode).approvalMode).toBe(
      'manual',
    );
  });

  it('renames an added block whose id is taken and keeps the arrows unique', () => {
    const r = ok(
      composeOpenTeam(base(), 'auto-edits', [addOf('developer', pool, { id: 'helpers' })]),
    );
    expect(r.added[0]!.id).not.toBe('helpers');
    expect(new Set(r.graph.nodes.map((n) => n.id)).size).toBe(r.graph.nodes.length);
    expect(new Set(r.graph.edges.map((e) => e.id)).size).toBe(r.graph.edges.length);
  });
});

describe("the lead's tool lists by mode (ADR-0046 §6, §16)", () => {
  const lead = { kind: 'lead' as const };
  it("offers neither skip_block nor repeat_loop in strict, nor choose_playbook ever to a run's lead", () => {
    for (const mode of [undefined, 'strict', 'guided', 'open'] as const) {
      expect(managedToolNames({ ...lead, leadAutonomy: mode })).not.toContain('choose_playbook');
    }
    for (const mode of [undefined, 'strict'] as const) {
      const names = managedToolNames({ ...lead, leadAutonomy: mode });
      expect(names).not.toContain('skip_block');
      expect(names).not.toContain('repeat_loop');
    }
    for (const mode of ['guided', 'open'] as const) {
      const names = managedToolNames({ ...lead, leadAutonomy: mode });
      expect(names).toContain('skip_block');
      expect(names).toContain('repeat_loop');
    }
  });

  it('never gives the autonomy tools to another role or a follow-up turn', () => {
    for (const kind of ['planner', 'worker', 'tester', 'reviewer', 'researcher'] as const) {
      expect(managedToolNames({ kind, leadAutonomy: 'open' })).not.toContain('skip_block');
    }
    expect(
      managedToolNames({ kind: 'lead', followUp: { id: 'x' } as never, leadAutonomy: 'open' }),
    ).not.toContain('skip_block');
  });

  it("never offers classify_ticket to a run's own lead, whatever the mode", () => {
    for (const mode of [undefined, 'strict', 'guided', 'open'] as const) {
      expect(managedToolNames({ ...lead, leadAutonomy: mode })).not.toContain('classify_ticket');
    }
    for (const kind of ['planner', 'worker', 'tester', 'reviewer', 'researcher'] as const) {
      expect(managedToolNames({ kind, leadAutonomy: 'open' })).not.toContain('classify_ticket');
    }
  });

  it('offers a standing lead all four tools only in guided and open', () => {
    const all = ['choose_playbook', 'skip_block', 'repeat_loop', 'classify_ticket'];
    for (const mode of [undefined, 'strict'] as const) {
      for (const n of all) expect(standingLeadToolsFor(mode)).not.toContain(n);
    }
    for (const mode of ['guided', 'open'] as const) {
      for (const n of all) expect(standingLeadToolsFor(mode)).toContain(n);
    }
    expect(leadMayDecide('strict')).toBe(false);
    expect(leadMayDecide('open')).toBe(true);
  });
});

describe("the tools' inputs (ADR-0046 §6)", () => {
  const good = { reason: 'The change is small.' };
  it('takes a reason of 1 to 300 characters without control characters', () => {
    expect(DecisionReasonSchema.safeParse('ok').success).toBe(true);
    expect(DecisionReasonSchema.safeParse('').success).toBe(false);
    expect(DecisionReasonSchema.safeParse('x'.repeat(301)).success).toBe(false);
    expect(DecisionReasonSchema.safeParse('a\u0000b').success).toBe(false);
    expect(DecisionReasonSchema.safeParse('a\u001bb').success).toBe(false);
  });
  it("checks each tool's fields", () => {
    expect(LeadToolInputs.skip_block.safeParse({ block: 'helpers', ...good }).success).toBe(true);
    expect(LeadToolInputs.skip_block.safeParse({ block: 'helpers' }).success).toBe(false);
    expect(LeadToolInputs.repeat_loop.safeParse({ loop: 'a', ...good }).success).toBe(true);
    expect(LeadToolInputs.repeat_loop.safeParse({ loop: '', ...good }).success).toBe(false);
    expect(LeadToolInputs.choose_playbook.safeParse({ playbook: 'x', ...good }).success).toBe(true);
    expect(
      LeadToolInputs.choose_playbook.safeParse({
        playbook: 'x',
        ...good,
        addBlocks: ['a', 'b', 'c', 'd', 'e'],
      }).success,
    ).toBe(false);
  });
});

describe('a compiled graph stays valid', () => {
  it('compiles the todays-setup template used above', () => {
    const g = todays();
    expect(errorsOf(g)).toEqual([]);
    expect(() => compileWorkflowV3(g, ctx)).not.toThrow();
  });
});
