import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import {
  DECISION_REASON_MAX,
  DEFAULT_LEAD_AUTONOMY,
  DecisionReasonSchema,
  LeadAutonomySchema,
  MAX_OPEN_ADDED_BLOCKS,
  PLAYBOOK_HOLD_MS,
  ADDED_BLOCK_REASON,
  type LeadAutonomy,
} from './lead-autonomy.js';
import type { ApprovalMode } from './workspace.js';
import { checkBlockOf } from './graph/check-blocks.js';
import { deriveRoles, type DerivedRole } from './graph/v3/roles.js';
import { arrowIdFor } from './graph/v3/templates.js';
import {
  isModeWithin,
  stricterMode,
  type AgentNode,
  type WorkflowEdgeV3,
  type WorkflowGraphV3,
  type WorkflowNodeV3,
} from './workflow-graph.js';

/**
 * Lead autonomy, the floor and the decisions of a run (ADR-0046 §3 to §9). Pure: no clock, no
 * I/O. The engine and the server call these; the owner's playbooks, mappings, requirements and
 * the autonomy mode are only ever written by the owner's own routes.
 */

export {
  ADDED_BLOCK_REASON,
  DECISION_REASON_MAX,
  DEFAULT_LEAD_AUTONOMY,
  DecisionReasonSchema,
  LeadAutonomySchema,
  MAX_OPEN_ADDED_BLOCKS,
  PLAYBOOK_HOLD_MS,
  type LeadAutonomy,
};

export const RunDecisionKindSchema = z.enum([
  'playbook',
  'skip',
  'repeat',
  'classify',
  'hold-closed',
]);
export type RunDecisionKind = z.infer<typeof RunDecisionKindSchema>;
export const RunDecisionBySchema = z.enum(['lead', 'owner', 'app']);
export type RunDecisionBy = z.infer<typeof RunDecisionBySchema>;
/** What closed a hold when the lead did not (ADR-0046 §7.4; `restart`: the app restarted). */
export const HOLD_CLOSERS = ['owner', 'lead-off', 'timeout', 'restart', 'stopped'] as const;
export type HoldCloser = (typeof HOLD_CLOSERS)[number];

/** One decision of a run, as the owner sees it (ADR-0046 §9). Short text, never a transcript. */
export const RunDecisionSchema = z.object({
  /** The run's running number, from 1. */
  seq: z.number().int().min(1),
  kind: RunDecisionKindSchema,
  by: RunDecisionBySchema,
  /** A playbook, a block, a loop or what closed a hold: its id when it has one, and its name. */
  subject: z.object({
    id: z.string().min(1).max(200).nullable(),
    label: z.string().min(1).max(200),
  }),
  reason: z.string().max(DECISION_REASON_MAX),
  at: IsoTimestampSchema,
});
export type RunDecision = z.infer<typeof RunDecisionSchema>;

// ---------------------------------------------------------------- roles and requirements

/** A role key that tells a change reviewer from a final one: `worker`, `reviewer:change`, … */
export function roleKeyOf(role: DerivedRole): string {
  return role.role === 'reviewer' ? `reviewer:${role.scope}` : role.role;
}

/** The role key of every Agent block of a graph that has one, by node id. */
export function agentRoleKeys(
  graph: Pick<WorkflowGraphV3, 'nodes' | 'edges'>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, result] of deriveRoles(graph)) {
    if (result.ok && result.role.role !== 'lead') out.set(id, roleKeyOf(result.role));
  }
  return out;
}

/**
 * Whether an Agent block is required (ADR-0046 §4.1): its own flag, else the role's default (a
 * change reviewer is required, every other block optional).
 */
export function isRequiredBlock(
  graph: Pick<WorkflowGraphV3, 'nodes' | 'edges'>,
  nodeId: string,
): boolean {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (node === undefined || node.type !== 'agent') return false;
  if (node.requirement !== undefined) return node.requirement === 'required';
  return agentRoleKeys(graph).get(nodeId) === 'reviewer:change';
}

/** The role keys that have at least one required block in the graph. */
export function requiredRoleKeys(graph: Pick<WorkflowGraphV3, 'nodes' | 'edges'>): Set<string> {
  const keys = agentRoleKeys(graph);
  const out = new Set<string>();
  for (const node of graph.nodes) {
    if (node.type !== 'agent' || !isRequiredBlock(graph, node.id)) continue;
    const key = keys.get(node.id);
    if (key !== undefined) out.add(key);
  }
  return out;
}

// ---------------------------------------------------------------- the floor

/** The parts of the floor (ADR-0046 §4.4): one refusal test each. */
export type FloorPart = 'required-role' | 'checks' | 'author' | 'gate' | 'approval';
export interface FloorIssue {
  part: FloorPart;
  message: string;
}

const GATE_TYPES = ['ticket', 'plan-approval', 'ticket-merge', 'owner-merge', 'done'] as const;
const EDITING_ROLE_KEYS = ['worker', 'tester'];

/**
 * A Checks block's identity for the floor: where it runs, which checks (the command set) and where
 * a failure goes. The route is part of it: a failed check that goes to the lead where the floor
 * sends it to the owner takes the owner's decision away.
 */
function checksKey(node: Extract<WorkflowNodeV3, { type: 'checks' }>): string {
  return `${checksBase(node)}|${checkBlockOf(node).onFailure}`;
}

/** The same without the failure route: where it runs and which checks. */
function checksBase(node: Extract<WorkflowNodeV3, { type: 'checks' }>): string {
  const { place, select } = checkBlockOf(node);
  const names =
    select.kind === 'required' ? [] : select.kind === 'ids' ? [...select.ids] : [...select.labels];
  return `${place}|${select.kind}|${names.sort().join(',')}`;
}

const ROUTE_WORDS: Record<string, string> = {
  owner: 'the owner',
  lead: 'the lead',
  helper: 'the helper that wrote the change',
};

function effectiveMode(node: AgentNode, projectMode: ApprovalMode): ApprovalMode {
  return node.approvalMode ?? projectMode;
}

/**
 * ADR-0046 §4.4: what makes `chosen` weaker than `floor`. Empty: no weaker. The caller has
 * already compared the owner's `selectableByLead` flag. Pure; compares derived roles, not ids.
 * - every role the floor requires stays a required block;
 * - every Checks block of the floor: the same command set at the same place, with the same
 *   failure route;
 * - the Author block, when the floor has one;
 * - every gate the floor has;
 * - approval modes no looser, role by role: every editing block (helper, tester) of `chosen` is
 *   as strict as the strictest floor block of its role; a role the floor lacks must be as strict
 *   as the strictest editing block of the floor.
 */
export function floorIssues(
  floor: WorkflowGraphV3,
  chosen: WorkflowGraphV3,
  projectMode: ApprovalMode,
): FloorIssue[] {
  const issues: FloorIssue[] = [];
  const have = requiredRoleKeys(chosen);
  for (const key of [...requiredRoleKeys(floor)].sort()) {
    if (!have.has(key)) {
      issues.push({
        part: 'required-role',
        message: `The playbook has no required ${roleName(key)} block, and the project's own flow does.`,
      });
    }
  }
  const chosenChecks = new Set<string>();
  const chosenBases = new Set<string>();
  for (const node of chosen.nodes) {
    if (node.type !== 'checks') continue;
    chosenChecks.add(checksKey(node));
    chosenBases.add(checksBase(node));
  }
  for (const node of floor.nodes) {
    if (node.type === 'checks' && !chosenChecks.has(checksKey(node))) {
      // Only the route differs: say so, or the owner reads "lacks" about a block the playbook has.
      const route = checkBlockOf(node).onFailure;
      issues.push({
        part: 'checks',
        message: chosenBases.has(checksBase(node))
          ? `The playbook has the Checks block "${node.label}" but not with failures going to ${ROUTE_WORDS[route] ?? route}, as in the project's own flow.`
          : `The playbook lacks the Checks block "${node.label}" (the same checks at the same place).`,
      });
    }
  }
  if (
    floor.nodes.some((n) => n.type === 'author') &&
    !chosen.nodes.some((n) => n.type === 'author')
  ) {
    issues.push({
      part: 'author',
      message: 'The playbook has no Author block, and the project’s own flow does.',
    });
  }
  for (const gate of GATE_TYPES) {
    if (floor.nodes.some((n) => n.type === gate) && !chosen.nodes.some((n) => n.type === gate)) {
      issues.push({ part: 'gate', message: `The playbook lacks the ${gate} gate.` });
    }
  }
  // The plan gate asks the owner unless it is automatic: an automatic one in the choice, where the
  // floor asks, would approve every plan for the owner (in Full auto, at once).
  const floorAsks = floor.nodes.some((n) => n.type === 'plan-approval' && !n.auto);
  const chosenAuto = chosen.nodes.some((n) => n.type === 'plan-approval' && n.auto);
  if (floorAsks && chosenAuto) {
    issues.push({
      part: 'gate',
      message:
        'The playbook approves plans by itself, and the project’s own flow asks you to approve each plan.',
    });
  }
  issues.push(...approvalIssues(floor, chosen, projectMode));
  return issues;
}

function approvalIssues(
  floor: WorkflowGraphV3,
  chosen: WorkflowGraphV3,
  projectMode: ApprovalMode,
): FloorIssue[] {
  const floorKeys = agentRoleKeys(floor);
  const strictestByRole = new Map<string, ApprovalMode>();
  let strictestEditing: ApprovalMode | undefined;
  for (const node of floor.nodes) {
    if (node.type !== 'agent') continue;
    const key = floorKeys.get(node.id);
    if (key === undefined || !EDITING_ROLE_KEYS.includes(key)) continue;
    const mode = effectiveMode(node, projectMode);
    const prev = strictestByRole.get(key);
    strictestByRole.set(key, prev === undefined ? mode : stricterMode(prev, mode));
    strictestEditing = strictestEditing === undefined ? mode : stricterMode(strictestEditing, mode);
  }
  const issues: FloorIssue[] = [];
  const chosenKeys = agentRoleKeys(chosen);
  for (const node of chosen.nodes) {
    if (node.type !== 'agent') continue;
    const key = chosenKeys.get(node.id);
    if (key === undefined || !EDITING_ROLE_KEYS.includes(key)) continue;
    const limit = strictestByRole.get(key) ?? strictestEditing;
    if (limit === undefined) continue;
    if (!isModeWithin(effectiveMode(node, projectMode), limit)) {
      issues.push({
        part: 'approval',
        message: `"${node.label}" asks for less approval than the project's own flow does for a ${roleName(key)}.`,
      });
    }
  }
  return issues;
}

function roleName(key: string): string {
  switch (key) {
    case 'worker':
      return 'helper';
    case 'reviewer:change':
      return 'change reviewer';
    case 'reviewer:final':
      return 'final reviewer';
    default:
      return key;
  }
}

// ---------------------------------------------------------------- Open mode

/** A block the lead asks to add in Open mode: the node and the role its own playbook gives it. */
export interface OpenAddition {
  node: AgentNode;
  role: DerivedRole;
}

export type OpenTeamResult =
  | { ok: true; graph: WorkflowGraphV3; added: { id: string; label: string }[] }
  | { ok: false; issues: string[] };

const OPEN_ROLES = new Set(['worker', 'tester', 'reviewer:final']);

function freshId(base: string, used: Set<string>, max = 40): string {
  let id = base.slice(0, max);
  for (let n = 2; used.has(id); n += 1) id = `${base.slice(0, max - String(n).length - 1)}-${n}`;
  used.add(id);
  return id;
}

/**
 * ADR-0046 §8: the run's team in Open mode. Only helper, tester and final reviewer blocks can be
 * added (at most 4); the arrows are the engine's own, never the lead's:
 * - a helper: an `implement` arrow from the lead and a `review` arrow to the playbook's change
 *   reviewer (the lead reviews when the playbook has none);
 * - a tester: a `test` arrow at the end of the final chain, before the owner merge, and a
 *   `review` arrow to the lead;
 * - a final reviewer: a `flow` arrow at the end of the final chain.
 * An added block keeps its own settings. Its approval mode (an editing role's) is the stricter of
 * its own and the strictest mode `base` has for its role, else for its editing blocks, so an
 * added block never loosens the run. The result is only built here: the caller validates and
 * compiles it like any graph and checks the floor.
 */
export function composeOpenTeam(
  base: WorkflowGraphV3,
  projectMode: ApprovalMode,
  additions: readonly OpenAddition[],
): OpenTeamResult {
  if (additions.length > MAX_OPEN_ADDED_BLOCKS) {
    return { ok: false, issues: [`At most ${MAX_OPEN_ADDED_BLOCKS} blocks can be added.`] };
  }
  const issues: string[] = [];
  for (const add of additions) {
    if (!OPEN_ROLES.has(roleKeyOf(add.role))) {
      issues.push(
        `"${add.node.label}" is not a helper, tester or final reviewer; only those can be added.`,
      );
    }
  }
  const lead = base.nodes.find((n) => n.type === 'lead');
  const ownerMerge = base.nodes.find((n) => n.type === 'owner-merge');
  if (lead === undefined) issues.push('The playbook has no lead block.');
  if (issues.length > 0 || lead === undefined) return { ok: false, issues };

  const baseKeys = agentRoleKeys(base);
  const strictestByRole = new Map<string, ApprovalMode>();
  let strictestEditing: ApprovalMode | undefined;
  for (const node of base.nodes) {
    if (node.type !== 'agent') continue;
    const key = baseKeys.get(node.id);
    if (key === undefined || !EDITING_ROLE_KEYS.includes(key)) continue;
    const mode = effectiveMode(node, projectMode);
    const prev = strictestByRole.get(key);
    strictestByRole.set(key, prev === undefined ? mode : stricterMode(prev, mode));
    strictestEditing = strictestEditing === undefined ? mode : stricterMode(strictestEditing, mode);
  }
  const reviewer = base.nodes.find(
    (n) => n.type === 'agent' && baseKeys.get(n.id) === 'reviewer:change',
  );

  const nodes: WorkflowNodeV3[] = [...base.nodes];
  let edges: WorkflowEdgeV3[] = [...base.edges];
  const usedNodeIds = new Set(nodes.map((n) => n.id));
  const usedEdgeIds = new Set(edges.map((e) => e.id));
  const added: { id: string; label: string }[] = [];
  const edge = (
    type: Exclude<WorkflowEdgeV3['type'], 'rework' | 'when'>,
    from: string,
    to: string,
  ) => {
    const id = freshId(arrowIdFor(type, from, to), usedEdgeIds);
    edges.push({ type, id, from, to });
  };
  /** The chain's end: the node with a `flow` or `test` arrow into the owner merge. */
  const chainEnd = (): { from: string; edge: WorkflowEdgeV3 } | undefined => {
    if (ownerMerge === undefined) return undefined;
    const last = edges.find(
      (e) => (e.type === 'flow' || e.type === 'test') && e.to === ownerMerge.id,
    );
    return last === undefined ? undefined : { from: last.from, edge: last };
  };

  for (const add of additions) {
    const key = roleKeyOf(add.role);
    const id = freshId(add.node.id, usedNodeIds);
    let node: AgentNode = { ...add.node, id };
    delete node.ticketTypes;
    if (EDITING_ROLE_KEYS.includes(key)) {
      const limit = strictestByRole.get(key) ?? strictestEditing;
      const own = effectiveMode(node, projectMode);
      node = { ...node, approvalMode: limit === undefined ? own : stricterMode(own, limit) };
    } else {
      delete node.approvalMode;
    }
    nodes.push(node);
    added.push({ id, label: node.label });
    if (key === 'worker') {
      edge('implement', lead.id, id);
      edge('review', id, reviewer?.id ?? lead.id);
      continue;
    }
    const end = chainEnd();
    if (end === undefined || ownerMerge === undefined) {
      return { ok: false, issues: ['The playbook has no final chain to add a block to.'] };
    }
    // Splice the block in just before the owner merge: end -> block -> owner merge.
    edges = edges.filter((e) => e.id !== end.edge.id);
    edge(key === 'tester' ? 'test' : 'flow', end.from, id);
    edge('flow', id, ownerMerge.id);
    // A tester's changes are reviewed like a helper's: by the lead, which the workflow always has.
    if (key === 'tester') edge('review', id, lead.id);
  }
  return { ok: true, graph: { ...base, nodes, edges }, added };
}
