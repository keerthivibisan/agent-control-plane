import {
  deriveRoles,
  type AgentEffort,
  type DerivedRole,
  type ManagedProviderId,
  type WorkflowGraphV3,
} from '@acp/core';

/**
 * The wizard's team (ADR-0046 §13): which provider, model and effort each role uses. The choices
 * belong to no setting of their own: they are written into the blocks of the playbooks the wizard
 * makes, which is where a block's provider, model and effort live (ADR-0028, ADR-0031).
 */

export const TEAM_ROLES = ['researcher', 'planner', 'helper', 'reviewer', 'tester'] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export interface RoleChoice {
  /** Null: the project's default provider. */
  provider: ManagedProviderId | null;
  /** As typed; empty is the provider's default model. */
  model: string;
  /** Null: the model's default. */
  effort: AgentEffort | null;
}
export type Team = Record<TeamRole, RoleChoice>;

export const EMPTY_ROLE: RoleChoice = Object.freeze({ provider: null, model: '', effort: null });

export function emptyTeam(): Team {
  return {
    researcher: { ...EMPTY_ROLE },
    planner: { ...EMPTY_ROLE },
    helper: { ...EMPTY_ROLE },
    reviewer: { ...EMPTY_ROLE },
    tester: { ...EMPTY_ROLE },
  };
}

export function isEmptyChoice(choice: RoleChoice): boolean {
  return choice.provider === null && choice.model.trim() === '' && choice.effort === null;
}

/** True when the owner chose nothing for any role: the graphs then keep their own defaults. */
export function isDefaultTeam(team: Team): boolean {
  return TEAM_ROLES.every((r) => isEmptyChoice(team[r]));
}

function teamRoleOf(role: DerivedRole): TeamRole | null {
  switch (role.role) {
    case 'researcher':
      return 'researcher';
    case 'planner':
      return 'planner';
    case 'worker':
      return 'helper';
    case 'reviewer':
      return 'reviewer';
    case 'tester':
      return 'tester';
    case 'lead':
      return null;
  }
}

/**
 * The graph with the team's choices written into its agent blocks, by each block's role (read from
 * its arrows). A role the owner left alone keeps the block as it is, so a default team returns an
 * equal graph. Pure; the input is not changed.
 */
export function applyTeam(graph: WorkflowGraphV3, team: Team): WorkflowGraphV3 {
  if (isDefaultTeam(team)) return graph;
  const roles = deriveRoles(graph);
  return {
    ...graph,
    nodes: graph.nodes.map((node) => {
      if (node.type !== 'agent') return node;
      const derived = roles.get(node.id);
      const role = derived?.ok === true ? teamRoleOf(derived.role) : null;
      if (role === null) return node;
      const choice = team[role];
      const model = choice.model.trim();
      return {
        ...node,
        ...(model !== '' && { model }),
        ...(choice.provider !== null && { provider: choice.provider }),
        ...(choice.effort !== null && { effort: choice.effort }),
      };
    }),
  };
}
