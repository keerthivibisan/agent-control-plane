import { DEFAULT_APPROVAL_MODE } from '../../workspace.js';
import { DEFAULT_MAX_REWORK_ROUNDS, defaultProjectWorkflow } from '../../workflow.js';
import type {
  AgentNode,
  WorkflowEdgeTypeV3,
  WorkflowEdgeV3,
  WorkflowGraphV3,
  WorkflowNodeId,
  WorkflowNodeV3,
  WorkflowTemplateId,
} from '../../workflow-graph.js';
import { DEFAULT_LABELS, GATE_IDS, STAGE_NODE_IDS } from '../build.js';
import type { WorkflowTemplateOptions } from '../templates.js';
import { migrateWorkflowV1ToV3 } from './migrate.js';

/** Small constructors for version 3 graphs: templates and the test generators. Internal. */

/** A deterministic arrow id from its ends: `<type>-<from>-<to>`, cut to the 40-character limit. */
export function arrowIdFor(
  type: WorkflowEdgeTypeV3,
  from: WorkflowNodeId,
  to: WorkflowNodeId,
): string {
  return `${type}-${from}-${to}`.slice(0, 40).replace(/-+$/, '');
}

export function arrow(
  type: Exclude<WorkflowEdgeTypeV3, 'rework' | 'when'>,
  from: WorkflowNodeId,
  to: WorkflowNodeId,
  id: string = arrowIdFor(type, from, to),
): WorkflowEdgeV3 {
  return { type, id, from, to };
}

export function reworkArrow(
  from: WorkflowNodeId,
  to: WorkflowNodeId,
  maxRounds: number,
  id: string = arrowIdFor('rework', from, to),
): WorkflowEdgeV3 {
  return { type: 'rework', id, from, to, maxRounds };
}

/** The six gates with their default ids and labels; the plan gate asks unless `planAuto`. */
export function gateNodesV3(planAuto: boolean) {
  return {
    ticket: { type: 'ticket', id: GATE_IDS.ticket, label: DEFAULT_LABELS.ticket },
    planApproval: {
      type: 'plan-approval',
      id: GATE_IDS.planApproval,
      label: DEFAULT_LABELS.planApproval,
      auto: planAuto,
    },
    checks: { type: 'checks', id: GATE_IDS.checks, label: DEFAULT_LABELS.checks },
    ticketMerge: {
      type: 'ticket-merge',
      id: GATE_IDS.ticketMerge,
      label: DEFAULT_LABELS.ticketMerge,
    },
    ownerMerge: { type: 'owner-merge', id: GATE_IDS.ownerMerge, label: DEFAULT_LABELS.ownerMerge },
    done: { type: 'done', id: GATE_IDS.done, label: DEFAULT_LABELS.done },
  } satisfies Record<string, WorkflowNodeV3>;
}

function agent(
  id: string,
  label: string,
  extra: Omit<Partial<AgentNode>, 'type' | 'id' | 'label'> = {},
): AgentNode {
  return { type: 'agent', id, label, model: null, skills: [], agent: null, ...extra };
}

/** Ticket, planner or lead, plan gate, lead, pool and the gates every template shares. */
function base(planner: boolean): {
  nodes: WorkflowNodeV3[];
  edges: WorkflowEdgeV3[];
  tail: WorkflowNodeV3[];
} {
  const gates = gateNodesV3(false);
  const ids = STAGE_NODE_IDS;
  const nodes: WorkflowNodeV3[] = [gates.ticket];
  if (planner) nodes.push(agent(ids.planner, DEFAULT_LABELS.planner));
  nodes.push(
    gates.planApproval,
    {
      type: 'lead',
      id: ids.lead,
      label: DEFAULT_LABELS.lead,
      model: null,
      skills: [],
      agent: null,
    },
    agent(ids.pool, DEFAULT_LABELS.pool, { approvalMode: null, canStartHelpers: true, pool: true }),
  );
  const plan: WorkflowEdgeV3[] = planner
    ? [
        arrow('flow', GATE_IDS.ticket, ids.planner),
        arrow('plan', ids.planner, GATE_IDS.planApproval),
        arrow('flow', GATE_IDS.planApproval, ids.lead),
      ]
    : [arrow('flow', GATE_IDS.ticket, ids.lead), arrow('flow', ids.lead, GATE_IDS.planApproval)];
  return {
    nodes,
    edges: [...plan, arrow('implement', ids.lead, ids.pool)],
    tail: [gates.checks, gates.ticketMerge, gates.ownerMerge, gates.done],
  };
}

function mergeArrows(): WorkflowEdgeV3[] {
  return [
    arrow('merge', STAGE_NODE_IDS.lead, GATE_IDS.checks),
    arrow('flow', GATE_IDS.checks, GATE_IDS.ticketMerge),
    arrow('flow', GATE_IDS.ticketMerge, GATE_IDS.ownerMerge),
    arrow('flow', GATE_IDS.ownerMerge, GATE_IDS.done),
  ];
}

/**
 * A template as a version 3 graph (README §1, ADR-0037). The same workflows as version 2's
 * `workflowTemplate`, drawn with the version 3 arrows (the planner's `plan` arrow, the lead's
 * `implement` arrow to the pool), so each compiles to the same program:
 * - `lead-only`: the lead reviews every change of the pool and may send it back (2 rounds);
 * - `todays-setup`: today's default workflow, migrated from version 1;
 * - `reviewer-helper-loop`: a change reviewer reworks the pool's changes directly (2 rounds) and
 *   sends its findings to the lead, which merges;
 * - `bdd` (ADR-0039, version 3 only): `bddTemplate`.
 * - `bug-fix` (ADR-0046 §13, version 3 only): `bugFixTemplate`.
 */
export function workflowTemplateV3(
  id: WorkflowTemplateId,
  opts: WorkflowTemplateOptions = {},
): WorkflowGraphV3 {
  const planner = opts.planner ?? false;
  const ids = STAGE_NODE_IDS;
  switch (id) {
    case 'todays-setup': {
      const v1 = defaultProjectWorkflow('template', '1970-01-01T00:00:00.000Z');
      const graph = migrateWorkflowV1ToV3(
        { plannerMode: planner ? 'separate' : 'lead', stages: v1.stages },
        { projectMode: DEFAULT_APPROVAL_MODE },
      );
      return { version: 3, template: 'todays-setup', nodes: graph.nodes, edges: graph.edges };
    }
    case 'lead-only': {
      const b = base(planner);
      return {
        version: 3,
        template: 'lead-only',
        nodes: [...b.nodes, ...b.tail],
        edges: [
          ...b.edges,
          arrow('review', ids.pool, ids.lead),
          reworkArrow(ids.lead, ids.pool, DEFAULT_MAX_REWORK_ROUNDS),
          ...mergeArrows(),
        ],
      };
    }
    case 'bdd':
      return bddTemplate(planner);
    case 'bug-fix':
      return bugFixTemplate();
    case 'reviewer-helper-loop': {
      const b = base(planner);
      return {
        version: 3,
        template: 'reviewer-helper-loop',
        nodes: [...b.nodes, agent(ids.changeReviewer, DEFAULT_LABELS.changeReviewer), ...b.tail],
        edges: [
          ...b.edges,
          arrow('review', ids.pool, ids.changeReviewer),
          reworkArrow(ids.changeReviewer, ids.pool, DEFAULT_MAX_REWORK_ROUNDS),
          arrow('findings', ids.changeReviewer, ids.lead),
          ...mergeArrows(),
        ],
      };
    }
  }
}

/** The BDD template's blocks (ADR-0039), with ids that never clash with the shared ones. */
export const BDD_NODE_IDS = Object.freeze({
  analyst: 'behaviour',
  scenarioTests: 'scenario-tests',
  developer: 'developer',
  tester: STAGE_NODE_IDS.tester,
  author: 'author',
});

/**
 * Behaviour-driven development (ADR-0039). For a feature ticket a read-only Behaviour analyst
 * writes the scenarios before the plan; the lead then starts Scenario tests and Developer at the
 * same time with the scenarios in their steps, merges both, and the Tester runs the whole suite on
 * the ticket branch; failing tests go to their author (2 rounds, the Tester testing again). The
 * analyst and Scenario tests run only for feature tickets, so a bug, chore or harness ticket runs
 * Lead → Developer → Checks → Tester with the tests it already has.
 */
function bddTemplate(planner: boolean): WorkflowGraphV3 {
  const gates = gateNodesV3(false);
  const ids = STAGE_NODE_IDS;
  const bdd = BDD_NODE_IDS;
  const feature = { ticketTypes: ['feature' as const] };
  const helper = { approvalMode: null, maxInstances: 1 };
  const plans = planner ? ids.planner : ids.lead;
  const nodes: WorkflowNodeV3[] = [
    gates.ticket,
    ...(planner ? [agent(ids.planner, DEFAULT_LABELS.planner)] : []),
    agent(bdd.analyst, 'Behaviour analyst', feature),
    gates.planApproval,
    {
      type: 'lead',
      id: ids.lead,
      label: DEFAULT_LABELS.lead,
      model: null,
      skills: [],
      agent: null,
    },
    agent(bdd.scenarioTests, 'Scenario tests', {
      ...helper,
      ...feature,
      description: 'Writes the scenarios as automated tests',
    }),
    agent(bdd.developer, 'Developer', {
      ...helper,
      description: 'Builds the behaviour or the fix',
    }),
    gates.checks,
    gates.ticketMerge,
    agent(bdd.tester, DEFAULT_LABELS.tester, { approvalMode: null }),
    { type: 'author', id: bdd.author, label: 'Author' },
    gates.ownerMerge,
    gates.done,
  ];
  const plan: WorkflowEdgeV3[] = planner
    ? [
        arrow('flow', GATE_IDS.ticket, ids.planner),
        arrow('plan', ids.planner, GATE_IDS.planApproval),
        arrow('flow', GATE_IDS.planApproval, ids.lead),
      ]
    : [arrow('flow', GATE_IDS.ticket, ids.lead), arrow('flow', ids.lead, GATE_IDS.planApproval)];
  const edges: WorkflowEdgeV3[] = [
    ...plan,
    {
      ...arrow('research', bdd.analyst, plans),
      purpose:
        'Write the behaviour as Given/When/Then scenarios with their acceptance criteria, for the plan to hand to Scenario tests and Developer',
    },
    {
      ...arrow('implement', ids.lead, bdd.scenarioTests),
      purpose:
        'Turn the scenarios into automated tests that fail until the behaviour exists; don’t change product code',
    },
    {
      ...arrow('implement', ids.lead, bdd.developer),
      purpose:
        'Build what the scenarios describe (on a bug ticket: fix it), without writing the scenario tests',
    },
    arrow('review', bdd.scenarioTests, ids.lead),
    arrow('review', bdd.developer, ids.lead),
    reworkArrow(ids.lead, bdd.scenarioTests, DEFAULT_MAX_REWORK_ROUNDS),
    reworkArrow(ids.lead, bdd.developer, DEFAULT_MAX_REWORK_ROUNDS),
    arrow('merge', ids.lead, GATE_IDS.checks),
    arrow('flow', GATE_IDS.checks, GATE_IDS.ticketMerge),
    {
      ...arrow('test', GATE_IDS.ticketMerge, bdd.tester),
      purpose: 'Run the whole test suite on the merged work, the new scenario tests included',
    },
    arrow('review', bdd.tester, ids.lead),
    arrow('flow', bdd.tester, GATE_IDS.ownerMerge),
    arrow('flow', GATE_IDS.ownerMerge, GATE_IDS.done),
    {
      type: 'when',
      id: arrowIdFor('when', bdd.tester, bdd.author),
      from: bdd.tester,
      to: bdd.author,
      on: ['tests-failed'],
      maxRounds: DEFAULT_MAX_REWORK_ROUNDS,
      purpose: 'Fix the code the failing tests point at; change a test only when it is wrong',
    },
  ];
  return { version: 3, template: 'bdd', nodes, edges };
}

/**
 * The bug flow (ADR-0046 §13): Planner → Helpers → Change reviewer → Tester. The planner always
 * writes the plan (the `planner` option is ignored: a bug needs its cause named first). The
 * change reviewer sends each change back to the helpers until it is right (2 rounds) and reports
 * to the lead, which merges; after Checks and the ticket branch the Tester runs the tests, and
 * failing tests go back to the helpers by a When arrow (2 rounds, the Tester testing again).
 */
function bugFixTemplate(): WorkflowGraphV3 {
  const ids = STAGE_NODE_IDS;
  const b = base(true);
  const nodes: WorkflowNodeV3[] = [
    ...b.nodes,
    agent(ids.changeReviewer, DEFAULT_LABELS.changeReviewer),
    agent(ids.tester, DEFAULT_LABELS.tester, { approvalMode: null }),
    ...b.tail,
  ];
  const edges: WorkflowEdgeV3[] = [
    ...b.edges,
    arrow('review', ids.pool, ids.changeReviewer),
    reworkArrow(ids.changeReviewer, ids.pool, DEFAULT_MAX_REWORK_ROUNDS),
    arrow('findings', ids.changeReviewer, ids.lead),
    arrow('merge', ids.lead, GATE_IDS.checks),
    arrow('flow', GATE_IDS.checks, GATE_IDS.ticketMerge),
    {
      ...arrow('test', GATE_IDS.ticketMerge, ids.tester),
      purpose: 'Run the tests on the merged fix, the test that shows the bug included',
    },
    arrow('review', ids.tester, ids.changeReviewer),
    arrow('flow', ids.tester, GATE_IDS.ownerMerge),
    arrow('flow', GATE_IDS.ownerMerge, GATE_IDS.done),
    {
      type: 'when',
      id: arrowIdFor('when', ids.tester, ids.pool),
      from: ids.tester,
      to: ids.pool,
      on: ['tests-failed'],
      maxRounds: DEFAULT_MAX_REWORK_ROUNDS,
      purpose: 'Fix the code the failing tests point at; change a test only when it is wrong',
    },
  ];
  return { version: 3, template: 'bug-fix', nodes, edges };
}
