import {
  type ApprovalMode,
  type LegacyWorkflowV1,
  type WorkflowEdge,
  type WorkflowGraph,
  type WorkflowNode,
} from '@acp/core';
import { templateGraph } from '../editor/templates';
import type { PatternSetup } from './patterns';

const TICKET_MERGE = 'ticket-merge';
const OWNER_MERGE = 'owner-merge';
const CHANGE_REVIEWER = 'review';
const TESTER = 'unit-tests';

function flow(from: string, to: string): WorkflowEdge {
  return { type: 'flow', id: `flow-${from}-${to}`.slice(0, 40).replace(/-+$/, ''), from, to };
}

/**
 * The graph a pattern applies: a core template with the pattern's extra final-stage blocks. The
 * result is saved as `custom`, because the template ids are a stored contract that patterns do
 * not extend. Built on `templateGraph`, so the plan step follows the project's mode.
 */
export function patternGraph(
  setup: PatternSetup,
  opts: { projectMode: ApprovalMode; legacyV1?: LegacyWorkflowV1 | undefined },
): WorkflowGraph {
  const base = templateGraph(setup.base, { planner: setup.planner, ...opts });
  // Keep the pool id so the lead assignment and both review links stay connected.
  const helper = setup.namedHelper;
  if (helper !== undefined) {
    base.nodes = base.nodes.map((node) =>
      node.type === 'helper-pool'
        ? { ...node, type: 'helper', ...helper, maxInstances: 1, canStartHelpers: false }
        : node,
    );
  }
  const finals: WorkflowNode[] = [];
  const edges: WorkflowEdge[] = [...base.edges];

  for (const r of setup.finalReviewers ?? []) {
    finals.push({
      type: 'reviewer',
      id: r.id,
      label: r.label,
      scope: 'final',
      model: null,
      skills: [],
      agent: r.agent,
    });
  }
  if (setup.tester === true) {
    finals.push({
      type: 'tester',
      id: TESTER,
      label: 'Tester',
      model: null,
      skills: [],
      agent: null,
      approvalMode: null,
    });
    // Its change is reviewed like a helper's: sent to the change reviewer, which can send it back.
    edges.push(
      {
        type: 'review',
        id: `review-${TESTER}-${CHANGE_REVIEWER}`,
        from: TESTER,
        to: CHANGE_REVIEWER,
      },
      {
        type: 'rework',
        id: `rework-${CHANGE_REVIEWER}-${TESTER}`,
        from: CHANGE_REVIEWER,
        to: TESTER,
        maxRounds: 2,
      },
    );
  }
  if (finals.length === 0) return { ...base, template: 'custom' };

  // The final stages form one line from the ticket merge to the owner's merge.
  const without = edges.filter(
    (e) => !(e.type === 'flow' && e.from === TICKET_MERGE && e.to === OWNER_MERGE),
  );
  const chain = [TICKET_MERGE, ...finals.map((n) => n.id), OWNER_MERGE];
  for (let i = 0; i + 1 < chain.length; i++) {
    const [from, to] = [chain[i], chain[i + 1]];
    if (from !== undefined && to !== undefined) without.push(flow(from, to));
  }
  const nodes = [...base.nodes];
  const at = nodes.findIndex((n) => n.id === OWNER_MERGE);
  nodes.splice(at < 0 ? nodes.length : at, 0, ...finals);
  return { ...base, template: 'custom', nodes, edges: without };
}
