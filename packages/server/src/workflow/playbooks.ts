import {
  MAX_PLAYBOOKS,
  isGraphRunnable,
  requiredAgentIds,
  toWorkflowGraphV3,
  type GraphIssue,
  type Playbook,
  type ProjectAgentSetup,
  type WorkflowGraphV3,
} from '@acp/core';
import {
  CreatePlaybookRequestSchema,
  SetPlaybookTypesRequestSchema,
  UpdateWorkflowGraphRequestSchema,
  UpdatePlaybookRequestSchema,
  type PlaybookDto,
  type PlaybookListDto,
  type PlaybookSummaryDto,
  type WorkflowGraphDto,
} from '@acp/core/api';
import { PlaybookConflictError, type RedesignRepositories } from '@acp/db';
import { HttpError } from '../errors.js';
import type { EffectiveWorkflow } from './graph.js';
import { playbookNotFound } from './resolve.js';

/**
 * A project's playbooks (ADR-0046 §1, §11): the library behind the Workflow page. Only the
 * owner's actions reach it (the routes need the CSRF token); no lead tool does. Every graph that
 * is stored passes `validateWorkflowGraphV3` (422 `workflow_invalid`), as the workflow route's.
 */
export interface PlaybookService {
  list(projectId: string): Promise<PlaybookListDto>;
  get(projectId: string, playbookId: string): PlaybookDto;
  /** Makes a playbook; 422 for a graph with an error, 409 for a taken name or the limit. */
  create(projectId: string, body: unknown): Promise<PlaybookDto>;
  update(projectId: string, playbookId: string, body: unknown): PlaybookDto;
  /** 409 `playbook_is_default` for the default one. */
  remove(projectId: string, playbookId: string): void;
  /** Sets the ticket types that map to the playbook; 409 for a type that maps to another. */
  setTypes(projectId: string, playbookId: string, body: unknown): PlaybookDto;
  setDefault(projectId: string, playbookId: string): PlaybookDto;
  /** The playbook's graph for the editor, in the shape of `GET /workflow-graph`. */
  getGraph(projectId: string, playbookId: string): Promise<WorkflowGraphDto>;
  /** Validates and stores the playbook's graph; 422 when it has an error. */
  putGraph(projectId: string, playbookId: string, body: unknown): Promise<WorkflowGraphDto>;
}

interface ProjectFacts {
  setup: ProjectAgentSetup;
  skills: string[];
  agents: string[];
}

export interface PlaybookServiceDeps {
  redesign: Pick<RedesignRepositories, 'workflow' | 'playbooks'>;
  /** Throws 404 for an unknown project. */
  project: (projectId: string) => unknown;
  projectFacts: (projectId: string) => Promise<ProjectFacts>;
  issuesOf: (
    projectId: string,
    graph: WorkflowGraphV3,
    facts: ProjectFacts,
  ) => Promise<GraphIssue[]>;
  effective: (projectId: string) => Promise<EffectiveWorkflow>;
  workflowInvalid: (issues: readonly GraphIssue[]) => HttpError;
  changed: (projectId: string) => void;
}

function summaryOf(p: Playbook): PlaybookSummaryDto {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    ticketTypes: p.ticketTypes,
    isDefault: p.isDefault,
    selectableByLead: p.selectableByLead,
    blockCount: p.graph.nodes.filter((n) => n.type === 'agent').length,
    requiredCount: requiredAgentIds(p.graph).length,
    updatedAt: p.updatedAt,
  };
}

function dtoOf(p: Playbook): PlaybookDto {
  return { ...summaryOf(p), graph: p.graph };
}

/** The repository's refusals as the owner reads them; anything else is not ours to map. */
function conflict(error: unknown, nameOf: (playbookId: string) => string | undefined): unknown {
  if (!(error instanceof PlaybookConflictError)) return error;
  switch (error.reason) {
    case 'name_taken':
      return new HttpError(
        409,
        'playbook_name_taken',
        'Another playbook of this project already has this name',
      );
    case 'limit':
      return new HttpError(
        409,
        'playbook_limit',
        `A project can have at most ${MAX_PLAYBOOKS} playbooks; remove one first`,
      );
    case 'is_default':
      return new HttpError(
        409,
        'playbook_is_default',
        'This is the default playbook; make another one the default before removing it',
      );
    case 'type_mapped': {
      const other = error.otherPlaybookId === null ? undefined : nameOf(error.otherPlaybookId);
      return new HttpError(
        409,
        'ticket_type_mapped',
        `${error.ticketType ?? 'That'} tickets already use ${
          other === undefined ? 'another playbook' : `the playbook “${other}”`
        }; take the type off it first`,
        {
          ...(error.ticketType !== null && { ticketType: error.ticketType }),
          ...(error.otherPlaybookId !== null && { playbookId: error.otherPlaybookId }),
        },
      );
    }
  }
}

export function createPlaybookService(deps: PlaybookServiceDeps): PlaybookService {
  const repo = deps.redesign.playbooks;

  function nameOf(projectId: string) {
    return (playbookId: string) => repo.get(projectId, playbookId)?.name;
  }

  /** Runs a repository write and gives its refusals their HTTP form. */
  function guarded<T>(projectId: string, write: () => T): T {
    try {
      return write();
    } catch (error) {
      throw conflict(error, nameOf(projectId));
    }
  }

  function playbookOrThrow(projectId: string, playbookId: string): Playbook {
    deps.project(projectId);
    repo.materialiseStored(projectId);
    const found = repo.get(projectId, playbookId);
    if (found === undefined) throw playbookNotFound(playbookId);
    return found;
  }

  function graphDto(
    projectId: string,
    playbook: Playbook,
    facts: ProjectFacts,
    issues: GraphIssue[],
  ): WorkflowGraphDto {
    return {
      graph: playbook.graph,
      stored: 'v3',
      issues,
      ...facts,
      updatedAt: playbook.updatedAt,
    };
  }

  return {
    async list(projectId) {
      deps.project(projectId);
      repo.materialiseStored(projectId);
      const playbooks = repo.list(projectId);
      if (playbooks.length > 0) {
        return { playbooks: playbooks.map(summaryOf), max: MAX_PLAYBOOKS, unsaved: null };
      }
      // No playbook yet: the project's workflow is computed at each Start until the first save.
      const workflow = await deps.effective(projectId);
      return {
        playbooks: [],
        max: MAX_PLAYBOOKS,
        unsaved: { stored: workflow.stored === 'v1' ? 'v1' : 'default' },
      };
    },
    get(projectId, playbookId) {
      return dtoOf(playbookOrThrow(projectId, playbookId));
    },
    async create(projectId, body) {
      deps.project(projectId);
      const input = CreatePlaybookRequestSchema.parse(body);
      const graph = toWorkflowGraphV3(input.graph);
      const facts = await deps.projectFacts(projectId);
      const issues = await deps.issuesOf(projectId, graph, facts);
      if (!isGraphRunnable(issues)) throw deps.workflowInvalid(issues);
      // What the project runs now, kept as its default before a first playbook is added next to it
      // (ADR-0046 §11.2): the new playbook must not become the default by being the first.
      const current = await deps.effective(projectId);
      // One transaction in the repository: a refused create leaves the project with no playbook.
      const made = guarded(projectId, () =>
        repo.createWithComputedDefault(
          {
            projectId,
            name: input.name,
            ...(input.description !== undefined && { description: input.description }),
            graph,
            ...(input.selectableByLead !== undefined && {
              selectableByLead: input.selectableByLead,
            }),
            ...(input.ticketTypes !== undefined && { ticketTypes: input.ticketTypes }),
          },
          current.graph,
        ),
      );
      deps.changed(projectId);
      return dtoOf(made);
    },
    update(projectId, playbookId, body) {
      playbookOrThrow(projectId, playbookId);
      const patch = UpdatePlaybookRequestSchema.parse(body);
      const saved = guarded(projectId, () =>
        repo.update(projectId, playbookId, {
          ...(patch.name !== undefined && { name: patch.name }),
          ...(patch.description !== undefined && { description: patch.description }),
          ...(patch.selectableByLead !== undefined && { selectableByLead: patch.selectableByLead }),
        }),
      );
      if (saved === undefined) throw playbookNotFound(playbookId);
      deps.changed(projectId);
      return dtoOf(saved);
    },
    remove(projectId, playbookId) {
      playbookOrThrow(projectId, playbookId);
      const removed = guarded(projectId, () => repo.remove(projectId, playbookId));
      if (!removed) throw playbookNotFound(playbookId);
      deps.changed(projectId);
    },
    setTypes(projectId, playbookId, body) {
      playbookOrThrow(projectId, playbookId);
      const { ticketTypes } = SetPlaybookTypesRequestSchema.parse(body);
      const saved = guarded(projectId, () => repo.setTypes(projectId, playbookId, ticketTypes));
      if (saved === undefined) throw playbookNotFound(playbookId);
      deps.changed(projectId);
      return dtoOf(saved);
    },
    setDefault(projectId, playbookId) {
      playbookOrThrow(projectId, playbookId);
      const saved = repo.setDefault(projectId, playbookId);
      if (saved === undefined) throw playbookNotFound(playbookId);
      deps.changed(projectId);
      return dtoOf(saved);
    },
    async getGraph(projectId, playbookId) {
      const playbook = playbookOrThrow(projectId, playbookId);
      const facts = await deps.projectFacts(projectId);
      return graphDto(
        projectId,
        playbook,
        facts,
        await deps.issuesOf(projectId, playbook.graph, facts),
      );
    },
    async putGraph(projectId, playbookId, body) {
      playbookOrThrow(projectId, playbookId);
      const graph = toWorkflowGraphV3(UpdateWorkflowGraphRequestSchema.parse(body).graph);
      const facts = await deps.projectFacts(projectId);
      const issues = await deps.issuesOf(projectId, graph, facts);
      if (!isGraphRunnable(issues)) throw deps.workflowInvalid(issues);
      const saved = repo.putGraph(projectId, playbookId, graph);
      if (saved === undefined) throw playbookNotFound(playbookId);
      deps.changed(projectId);
      return graphDto(projectId, saved, facts, issues);
    },
  };
}
