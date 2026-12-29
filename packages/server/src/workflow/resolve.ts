import type { ApprovalMode, RunPlaybook, TicketType } from '@acp/core';
import type { RedesignRepositories } from '@acp/db';
import { HttpError, notFound } from '../errors.js';
import { effectiveWorkflow, type EffectiveWorkflow } from './graph.js';

/**
 * Which workflow a project runs (ADR-0046 §2, §11). One place, so the Workflow page, the run
 * start, the "used by" chips and the standing lead's checks cannot disagree:
 *
 * - a project whose `project_workflow` holds a version 2 or 3 graph gets its default playbook
 *   made from it on first read (`materialiseStored`: idempotent, lossless, never written back);
 * - a project with a default playbook runs that playbook's graph;
 * - a project with none (a version 1 workflow, or nothing stored) is not materialised: its graph
 *   is computed again from the project's approval mode, exactly as 0.5.0 did, until the owner
 *   first saves a playbook.
 */
type Repos = Pick<RedesignRepositories, 'workflow' | 'playbooks'>;

/** The project's default workflow: its default playbook, else the computed one (as before). */
export function defaultWorkflow(
  redesign: Repos,
  projectId: string,
  projectMode: ApprovalMode,
): EffectiveWorkflow | undefined {
  redesign.playbooks.materialiseStored(projectId);
  const def = redesign.playbooks.getDefault(projectId);
  if (def !== undefined) {
    return { stored: 'v3', graph: def.graph, updatedAt: def.updatedAt };
  }
  const stored = redesign.workflow.stored(projectId);
  return stored === undefined ? undefined : effectiveWorkflow(stored, projectMode);
}

export interface ResolvedWorkflow {
  workflow: EffectiveWorkflow;
  /** What the run records: the playbook's id and name now, and who picked it. */
  playbook: RunPlaybook;
}

export function playbookNotFound(playbookId: string): HttpError {
  return new HttpError(404, 'playbook_not_found', `Playbook ${playbookId} not found`);
}

/**
 * The playbook a run of a `ticketType` ticket follows at Start: the owner's pick (`requestedId`),
 * else the one the type maps to, else the project's default; with no playbook at all, the computed
 * workflow (id and name null, source `default`). An unknown or other project's `requestedId` is a
 * 404, and so is one named for a project that has no playbook yet.
 */
export function resolveRunWorkflow(
  redesign: Repos,
  input: {
    projectId: string;
    /** Undefined: the owner set no type, so the default playbook is the floor (ADR-0046 §4.4, §6.4). */
    ticketType: TicketType | undefined;
    projectMode: ApprovalMode;
    requestedId?: string | undefined;
  },
): ResolvedWorkflow {
  const { projectId } = input;
  redesign.playbooks.materialiseStored(projectId);
  const pick = (() => {
    if (input.requestedId !== undefined) {
      const owned = redesign.playbooks.get(projectId, input.requestedId);
      if (owned === undefined) throw playbookNotFound(input.requestedId);
      return { playbook: owned, source: 'owner' as const };
    }
    const mapped =
      input.ticketType === undefined
        ? undefined
        : redesign.playbooks.forType(projectId, input.ticketType);
    if (mapped !== undefined) return { playbook: mapped, source: 'mapping' as const };
    const def = redesign.playbooks.getDefault(projectId);
    return def === undefined ? undefined : { playbook: def, source: 'default' as const };
  })();
  if (pick !== undefined) {
    const { playbook, source } = pick;
    return {
      workflow: { stored: 'v3', graph: playbook.graph, updatedAt: playbook.updatedAt },
      playbook: { id: playbook.id, name: playbook.name, source },
    };
  }
  const stored = redesign.workflow.stored(projectId);
  if (stored === undefined) throw notFound(`Project ${projectId} not found`);
  return {
    workflow: effectiveWorkflow(stored, input.projectMode),
    playbook: { id: null, name: null, source: 'default' },
  };
}
