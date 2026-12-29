import {
  composeOpenTeam,
  deriveRoles,
  isRequiredBlock,
  playbookNameKey,
  roleKeyOf,
  type AgentNode,
  type DerivedRole,
  type LeadAutonomy,
  type OpenAddition,
  type Playbook,
  type RunPlaybook,
  type TicketType,
  type WorkflowGraphV3,
} from '@acp/core';
import type { ApprovalMode } from '@acp/core';
import type { PlaybookChoice } from '@acp/orchestrator';

/**
 * ADR-0046 §6.1, §7, §8: turns the lead's (or the owner's) choice of a playbook into what the
 * engine checks (`chooseRunPlaybook`): the graph, what it compiles with and the briefs. The board
 * makes one per run at Start, with everything the run was built from, and the control service
 * keeps it in memory while the run's hold is open. Nothing here decides the floor or the mode:
 * the engine does, from the run's stored state.
 */

/** What the lead's brief and the run page say of one playbook. Names and ids only: no graph. */
export interface HoldPlaybookInfo {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  ticketTypes: readonly TicketType[];
  selectableByLead: boolean;
  /** The agent blocks, with their id, label, derived role and whether the owner requires them. */
  blocks: readonly { id: string; label: string; role: string; required: boolean }[];
}

export type HoldChoiceResult =
  | { ok: true; choice: PlaybookChoice }
  | {
      ok: false;
      message: string;
      /** No playbook of the project has this name or id. */ unknown?: true;
    };

export interface HoldPlanner {
  /** The playbook the run was created with (null: the computed workflow of a project with none). */
  readonly originalId: string | null;
  /** The project's playbooks, the lead's choices first. */
  playbooks(): readonly HoldPlaybookInfo[];
  /**
   * Resolves a request: the lead's (only a playbook the owner made selectable, and `addBlocks` only
   * in an open project) or the owner's (any playbook of the project, nothing added).
   */
  choose(request: {
    by: 'lead' | 'owner';
    playbook: string;
    addBlocks?: readonly string[] | undefined;
  }): HoldChoiceResult;
}

/** What the board supplies: the run's own inputs, applied to one graph. */
export interface HoldPlannerInput {
  playbooks: () => readonly Playbook[];
  autonomy: LeadAutonomy;
  projectMode: ApprovalMode;
  originalId: string | null;
  /**
   * Builds the choice for `playbook`: the graph specialised for the run's ticket type with
   * `compose` applied to it, compiled with the run's context, with its briefs. A throw with a
   * `message` is a refusal for the model (the playbook does not run for this ticket).
   */
  prepare: (
    playbook: RunPlaybook,
    graph: WorkflowGraphV3,
    compose: (specialised: WorkflowGraphV3) => WorkflowGraphV3,
  ) => PlaybookChoice;
}

const MAX_NAME_ECHO = 60;

function short(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= MAX_NAME_ECHO ? clean : `${clean.slice(0, MAX_NAME_ECHO - 1)}…`;
}

function roleLabel(role: DerivedRole): string {
  const key = roleKeyOf(role);
  return key === 'reviewer:change'
    ? 'change reviewer'
    : key === 'reviewer:final'
      ? 'final reviewer'
      : key;
}

export function infoOf(playbook: Playbook): HoldPlaybookInfo {
  const roles = deriveRoles(playbook.graph);
  const blocks = playbook.graph.nodes.flatMap((n) => {
    if (n.type !== 'agent') return [];
    const derived = roles.get(n.id);
    return [
      {
        id: n.id,
        label: n.label,
        role: derived?.ok === true ? roleLabel(derived.role) : 'unclear',
        required: isRequiredBlock(playbook.graph, n.id),
      },
    ];
  });
  return {
    id: playbook.id,
    name: playbook.name,
    description: playbook.description,
    isDefault: playbook.isDefault,
    ticketTypes: playbook.ticketTypes,
    selectableByLead: playbook.selectableByLead,
    blocks,
  };
}

/** The playbook a request names: by id, else by name ignoring case. */
function find(list: readonly Playbook[], named: string): Playbook | undefined {
  const text = named.trim();
  return (
    list.find((p) => p.id === text) ??
    list.find((p) => playbookNameKey(p.name) === playbookNameKey(text))
  );
}

/**
 * The blocks a request adds (Open mode): `playbookId/blockId`, or a bare block id that exists in
 * exactly one other playbook. Only blocks of the project's other playbooks, never of the chosen one.
 */
function additionsOf(
  tokens: readonly string[],
  others: readonly Playbook[],
): { ok: true; additions: OpenAddition[] } | { ok: false; message: string } {
  const additions: OpenAddition[] = [];
  for (const raw of tokens) {
    const token = raw.trim();
    const matches: { playbook: Playbook; node: AgentNode }[] = [];
    for (const playbook of others) {
      for (const node of playbook.graph.nodes) {
        if (node.type !== 'agent') continue;
        if (token === `${playbook.id}/${node.id}` || token === node.id) {
          matches.push({ playbook, node });
        }
      }
    }
    const [only, ...rest] = matches;
    if (only === undefined) {
      return {
        ok: false,
        message: `No agent block "${short(token)}" in the project's other playbooks. Name it as playbookId/blockId.`,
      };
    }
    if (rest.length > 0 && token === only.node.id) {
      return {
        ok: false,
        message: `More than one other playbook has a block "${short(token)}". Name it as playbookId/blockId.`,
      };
    }
    const role = deriveRoles(only.playbook.graph).get(only.node.id);
    if (role === undefined || !role.ok) {
      return {
        ok: false,
        message: `"${short(only.node.label)}" has no clear role in its playbook.`,
      };
    }
    additions.push({ node: only.node, role: role.role });
  }
  return { ok: true, additions };
}

export function createHoldPlanner(input: HoldPlannerInput): HoldPlanner {
  return {
    originalId: input.originalId,
    playbooks() {
      const all = input.playbooks().map(infoOf);
      return [...all.filter((p) => p.selectableByLead), ...all.filter((p) => !p.selectableByLead)];
    },
    choose(request) {
      const list = input.playbooks();
      const target = find(list, request.playbook);
      if (target === undefined) {
        return {
          ok: false,
          unknown: true,
          message: `This project has no playbook "${short(request.playbook)}".`,
        };
      }
      if (request.by === 'lead' && !target.selectableByLead) {
        return {
          ok: false,
          message: `The owner has not made "${target.name}" a playbook you may choose.`,
        };
      }
      const tokens = request.addBlocks ?? [];
      if (request.by === 'owner' && tokens.length > 0) {
        return { ok: false, message: 'The owner starts a playbook as it is; nothing is added.' };
      }
      if (tokens.length > 0 && input.autonomy !== 'open') {
        return { ok: false, message: 'Only an open project lets the lead add blocks.' };
      }
      let additions: OpenAddition[] = [];
      if (tokens.length > 0) {
        const parsed = additionsOf(
          tokens,
          list.filter((p) => p.id !== target.id),
        );
        if (!parsed.ok) return parsed;
        additions = parsed.additions;
      }
      let added: { id: string; label: string }[] = [];
      try {
        const choice = input.prepare(
          { id: target.id, name: target.name, source: request.by === 'lead' ? 'lead' : 'owner' },
          target.graph,
          (specialised) => {
            if (additions.length === 0) return specialised;
            const team = composeOpenTeam(specialised, input.projectMode, additions);
            if (!team.ok) throw new HoldRefusal(team.issues.slice(0, 3).join(' '));
            added = team.added;
            return team.graph;
          },
        );
        return { ok: true, choice: added.length === 0 ? choice : { ...choice, added } };
      } catch (error) {
        if (error instanceof HoldRefusal) return { ok: false, message: error.message };
        throw error;
      }
    },
  };
}

/** A refusal with a sentence for the model or the owner; thrown by `prepare` and `compose`. */
export class HoldRefusal extends Error {}
