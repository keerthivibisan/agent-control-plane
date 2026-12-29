import {
  DEFAULT_MANAGED_PROVIDER,
  DEFAULT_PLAYBOOK_NAME,
  approvalsOf,
  isGraphRunnable,
  migrateWorkflowV1ToV3,
  toWorkflowGraphV3,
  validateWorkflowGraphV3,
  type GraphIssue,
  type ProjectAgentSetup,
  type ProjectWorkflow,
  type WorkflowGraphV3,
} from '@acp/core';
import {
  UpdateWorkflowGraphRequestSchema,
  UpdateWorkflowRequestSchema,
  type ProjectWorkflowDto,
  type StreamNoticeDto,
  type ValidateWorkflowGraphResultDto,
  type WorkflowGraphDto,
} from '@acp/core/api';
import {
  WorkflowStoredAsGraphError,
  createRedesignRepositories,
  type AcpDatabase,
  type Repositories,
} from '@acp/db';
import { HttpError, notFound } from '../errors.js';
import { createAgentProfiles } from './agent-profile.js';
import { isAgentNodeV3, type EffectiveWorkflow } from './graph.js';
import { createPlaybookService, type PlaybookService } from './playbooks.js';
import { defaultWorkflow } from './resolve.js';
import {
  listProjectAgentNames,
  listProjectSkillNames,
  type SkillListingOptions,
} from './skill-names.js';

/**
 * A project's workflow (docs/history/redesign/README.md §4.2, ADR-0019; ADR-0023 graphs).
 *
 * - **The graph** (`/workflow-graph`, version 3 since ADR-0037): the stored graph (a version 2 one
 *   migrated), or the version 1 workflow (stored or the default) migrated with the project's
 *   approval mode. A PUT takes version 3, or version 2 from an older client (migrated first); it
 *   is validated with `validateWorkflowGraphV3` (the same function the editor and the run start
 *   use) and stored as version 3 only without errors (422 `workflow_invalid` otherwise).
 * - **Version 1** (`/workflow`, until WG-V removes it): which optional stages run, and each agent
 *   stage's model and skill. It answers 409 `workflow_is_graph` once the project stores a graph
 *   or a playbook, so an older page can never silently overwrite one.
 * - **Playbooks** (ADR-0046 §11): the graph routes are now the project's default playbook. A
 *   stored version 2 or 3 graph became it on first read; a version 1 workflow or none is computed
 *   as before until the first save, and a `PUT` on either route is that first save. Once a
 *   playbook exists, the graph `PUT` edits the default playbook and `project_workflow` is never
 *   written again; both version 1 routes answer 409 `workflow_is_graph`, as over a graph in 0.5.0.
 *
 * Limits and the allowlist stay in the agent setup (one source for each value), so the DTOs carry
 * the setup alongside, plus the project's skill (and agent file) names so the page can offer them
 * and flag one that no longer exists. A missing skill or agent file never blocks a run: the agent
 * starts without it (ADR-0019 §4), and the graph validator only warns.
 */
export interface WorkflowService {
  get(projectId: string): Promise<ProjectWorkflowDto>;
  /** Replaces the stage configuration (`UpdateWorkflowRequest`). */
  put(projectId: string, body: unknown): Promise<ProjectWorkflowDto>;
  /** The project's graph, how it is stored, and its issues (`WorkflowGraphDto`). */
  getGraph(projectId: string): Promise<WorkflowGraphDto>;
  /** Validates and stores a graph (`UpdateWorkflowGraphRequest`); 422 when it has an error. */
  putGraph(projectId: string, body: unknown): Promise<WorkflowGraphDto>;
  /** Validates a graph without saving it (`ValidateWorkflowGraphResultDto`). */
  validateGraph(projectId: string, body: unknown): Promise<ValidateWorkflowGraphResultDto>;
  /** The graph a new run of this project follows, with the version 1 workflow it came from. */
  effective(projectId: string): Promise<EffectiveWorkflow>;
  /** The project's playbooks (ADR-0046): the library behind the Workflow page. */
  playbooks: PlaybookService;
}

export interface WorkflowServiceDeps {
  db: AcpDatabase;
  repos: Repositories;
  /** The board's setup lookup, which creates the default setup row on first use. */
  setupFor: (projectId: string) => Promise<ProjectAgentSetup>;
  now: () => Date;
  publish: (notice: StreamNoticeDto) => void;
  skills?: SkillListingOptions;
}

/** A version 1 request for a project that stores a graph (ADR-0023 §9). */
export function workflowIsGraph(): HttpError {
  return new HttpError(
    409,
    'workflow_is_graph',
    'This project’s workflow is a graph now; open it on the Workflow page to change it',
  );
}

/** The 422 for a graph with errors: a short plain summary; the issues come from `/validate`. */
function workflowInvalid(issues: readonly GraphIssue[]): HttpError {
  const errors = issues.filter((i) => i.severity === 'error');
  const first = errors[0]?.message ?? '';
  const more = errors.length > 1 ? ` (and ${errors.length - 1} more)` : '';
  const count = `${errors.length} problem${errors.length === 1 ? '' : 's'}`;
  return new HttpError(
    422,
    'workflow_invalid',
    `The workflow was not saved: it has ${count}. ${first}${more}`.trim(),
  );
}

export function createWorkflowService(deps: WorkflowServiceDeps): WorkflowService {
  const redesign = createRedesignRepositories(deps.db, { now: deps.now });
  const agentProfiles = createAgentProfiles(
    deps.skills?.homeDir !== undefined ? { homeDir: deps.skills.homeDir } : {},
  );

  function project(projectId: string) {
    const p = deps.repos.projects.getById(projectId);
    if (p === undefined) throw notFound(`Project ${projectId} not found`);
    return p;
  }

  function v1Workflow(projectId: string): ProjectWorkflow {
    redesign.playbooks.materialiseStored(projectId);
    // ADR-0046 §11.3: once the project has a playbook, the version 1 setup is a graph as in 0.5.0
    // (ADR-0023 §9): 409, so an older page can never read a stale setup or overwrite the graph.
    if (redesign.playbooks.count(projectId) > 0) throw workflowIsGraph();
    let workflow: ProjectWorkflow | undefined;
    try {
      workflow = redesign.workflow.get(projectId);
    } catch (error) {
      if (error instanceof WorkflowStoredAsGraphError) throw workflowIsGraph();
      throw error;
    }
    if (workflow === undefined) throw notFound(`Project ${projectId} not found`);
    return workflow;
  }

  async function effective(projectId: string): Promise<EffectiveWorkflow> {
    project(projectId);
    const setup = await deps.setupFor(projectId);
    // The default playbook, else the computed workflow (ADR-0046 §11): one reader for every caller.
    const workflow = defaultWorkflow(redesign, projectId, approvalsOf(setup).mode);
    if (workflow === undefined) throw notFound(`Project ${projectId} not found`);
    return workflow;
  }

  function changed(projectId: string): void {
    deps.publish({
      kind: 'projects-changed',
      lastEventId: deps.repos.events.maxId() ?? 0,
      sessionIds: [],
      projectIds: [projectId],
    });
  }

  async function dto(projectId: string, workflow: ProjectWorkflow): Promise<ProjectWorkflowDto> {
    const p = project(projectId);
    const [setup, skills] = await Promise.all([
      deps.setupFor(projectId),
      listProjectSkillNames(p.rootPath, deps.skills),
    ]);
    return { workflow, setup, skills };
  }

  /** What the validator checks besides the graph: the project's files, helper limit and mode. */
  async function projectFacts(projectId: string) {
    const p = project(projectId);
    const [setup, skills, agents] = await Promise.all([
      deps.setupFor(projectId),
      listProjectSkillNames(p.rootPath, deps.skills),
      listProjectAgentNames(p.rootPath, deps.skills),
    ]);
    return { setup, skills, agents };
  }

  /**
   * CX-4: the agent files used by Codex nodes whose `tools` narrow the role, read from the
   * project's checkout. A file that cannot be read is left out: the run start reads it again.
   */
  async function toolNarrowingAgents(
    projectId: string,
    graph: WorkflowGraphV3,
    facts: { setup: ProjectAgentSetup; agents: readonly string[] },
  ): Promise<string[]> {
    const names = new Set<string>();
    for (const node of graph.nodes) {
      if (!isAgentNodeV3(node) || node.agent === null || !facts.agents.includes(node.agent))
        continue;
      const provider = node.provider ?? facts.setup.provider ?? DEFAULT_MANAGED_PROVIDER;
      if (provider === 'codex') names.add(node.agent);
    }
    if (names.size === 0) return [];
    const root = project(projectId).rootPath;
    const narrowing: string[] = [];
    for (const name of names) {
      const read = await agentProfiles.read(root, name).catch(() => null);
      if (read?.ok === true && read.profile.tools !== null) narrowing.push(name);
    }
    return narrowing;
  }

  async function issuesOf(
    projectId: string,
    graph: WorkflowGraphV3,
    facts: { setup: ProjectAgentSetup; skills: readonly string[]; agents: readonly string[] },
  ): Promise<GraphIssue[]> {
    return validateWorkflowGraphV3(graph, {
      skills: facts.skills,
      agents: facts.agents,
      maxConcurrentHelpers: facts.setup.maxConcurrentHelpers,
      projectMode: approvalsOf(facts.setup).mode,
      // ADR-0031: agent nodes without a provider take the project's default.
      ...(facts.setup.provider !== undefined && { projectProvider: facts.setup.provider }),
      toolNarrowingAgents: await toolNarrowingAgents(projectId, graph, facts),
    });
  }

  /**
   * Writes the default playbook: the existing one's graph, or, for a project with none, the first
   * playbook "Default workflow" (the first becomes the default). `project_workflow` is not written.
   */
  function saveDefault(projectId: string, graph: WorkflowGraphV3) {
    redesign.playbooks.materialiseStored(projectId);
    const current = redesign.playbooks.getDefault(projectId);
    const saved =
      current === undefined
        ? redesign.playbooks.create({ projectId, name: DEFAULT_PLAYBOOK_NAME, graph })
        : redesign.playbooks.putGraph(projectId, current.id, graph);
    if (saved === undefined) throw notFound(`Project ${projectId} not found`);
    return saved;
  }

  /**
   * The version 1 PUT's write: the first playbook only, never over one. The check and the insert
   * run with no await between them, so a graph PUT or a first playbook made while the PUT read
   * its facts is never overwritten (ADR-0023 §9): the PUT answers 409 instead.
   */
  function saveFirst(projectId: string, graph: WorkflowGraphV3) {
    redesign.playbooks.materialiseStored(projectId);
    if (redesign.playbooks.count(projectId) > 0) throw workflowIsGraph();
    const saved = redesign.playbooks.create({ projectId, name: DEFAULT_PLAYBOOK_NAME, graph });
    if (saved === undefined) throw notFound(`Project ${projectId} not found`);
    return saved;
  }

  const playbooks = createPlaybookService({
    redesign,
    project,
    projectFacts,
    issuesOf,
    effective,
    workflowInvalid,
    changed,
  });

  return {
    playbooks,
    async get(projectId) {
      project(projectId);
      return dto(projectId, v1Workflow(projectId));
    },
    async put(projectId, body) {
      project(projectId);
      const input = UpdateWorkflowRequestSchema.parse(body);
      // ADR-0046 §11.3: only before the first playbook. The stages become a graph with the
      // project's mode now (`migrateWorkflowV1ToV3`, as every Start did) and that graph is the
      // first playbook (the default); `project_workflow` is not written. Over a playbook it is a
      // 409, as over a graph in 0.5.0 (ADR-0023 §9).
      redesign.playbooks.materialiseStored(projectId);
      if (redesign.playbooks.count(projectId) > 0) throw workflowIsGraph();
      const saved: ProjectWorkflow = {
        projectId,
        ...input,
        updatedAt: deps.now().toISOString(),
      };
      const setup = await deps.setupFor(projectId);
      const graph = migrateWorkflowV1ToV3(saved, { projectMode: approvalsOf(setup).mode });
      const facts = await projectFacts(projectId);
      const issues = await issuesOf(projectId, graph, facts);
      if (!isGraphRunnable(issues)) throw workflowInvalid(issues);
      saveFirst(projectId, graph);
      changed(projectId);
      return dto(projectId, saved);
    },
    async getGraph(projectId) {
      const workflow = await effective(projectId);
      const facts = await projectFacts(projectId);
      return {
        graph: workflow.graph,
        stored: workflow.stored,
        issues: await issuesOf(projectId, workflow.graph, facts),
        ...facts,
        updatedAt: workflow.updatedAt,
      };
    },
    async putGraph(projectId, body) {
      project(projectId);
      // An older client's version 2 graph is migrated first (lossless) and stored as version 3.
      const graph = toWorkflowGraphV3(UpdateWorkflowGraphRequestSchema.parse(body).graph);
      const facts = await projectFacts(projectId);
      const issues = await issuesOf(projectId, graph, facts);
      if (!isGraphRunnable(issues)) throw workflowInvalid(issues);
      const saved = saveDefault(projectId, graph);
      changed(projectId);
      return { graph: saved.graph, stored: 'v3', issues, ...facts, updatedAt: saved.updatedAt };
    },
    async validateGraph(projectId, body) {
      project(projectId);
      const graph = toWorkflowGraphV3(UpdateWorkflowGraphRequestSchema.parse(body).graph);
      const issues = await issuesOf(projectId, graph, await projectFacts(projectId));
      return { ok: isGraphRunnable(issues), issues };
    },
    effective,
  };
}
