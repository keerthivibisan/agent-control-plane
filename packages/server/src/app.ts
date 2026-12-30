import express, { type Express } from 'express';
import type { ServerConfig } from './config.js';
import { requireCsrf } from './control/csrf.js';
import { localOnlyGuard } from './http/guard.js';
import { errorHandler, notFoundHandler, requestId } from './http/middleware.js';
import type { Logger } from './logger.js';
import { createHookRouter, type HookDeps } from './hooks/receiver.js';
import { createApiRouter } from './routes/api.js';
import { createBoardRouter } from './routes/board.js';
import { createControlRouter } from './routes/control.js';
import { createStreamRouter, type StreamDeps } from './routes/stream.js';
import { createTokensRouter } from './routes/tokens.js';
import { createWorkflowRouter } from './routes/workflow.js';
import { createSkillsRouter, type SkillsRouterDeps } from './routes/skills.js';
import { createAgentsRouter, type AgentsRouterDeps } from './routes/agents.js';
import { createCodeMapRouter } from './routes/code-map.js';
import { createLeadChatRouter } from './routes/lead-chat.js';
import { createProjectRemovalRouter } from './routes/project-removal.js';
import { createProjectPolicyRouter } from './routes/project-policy.js';
import { createProjectVmRouter } from './routes/project-vm.js';
import { createProjectLeadRouter } from './routes/project-lead.js';
import { createStartQueueRouter } from './routes/start-queue.js';
import type { StartQueue } from './lead/start-queue.js';
import { createIssuesRouter } from './routes/issues.js';
import type { ProjectIssues } from './code-host/issues.js';
import type { ProjectLeadStore } from './lead/project-lead-store.js';
import type { ProjectPolicyService } from './vm/project-policy-service.js';
import type { ProjectVmService } from './vm/types.js';
import type { ProjectRemovalService } from './projects/removal.js';
import type { LeadChatService } from './lead-chat/index.js';
import type { CodeMapService } from './codemap/service.js';
import type { BoardService } from './board/service.js';
import type { ControlService } from './control/service.js';
import type { Services } from './services/index.js';
import type { TokensService } from './tokens/service.js';
import type { WorkflowService } from './workflow/service.js';
import { mountStatic } from './static.js';

/** The Vite dev server proxies to this server, so its origin is also a legitimate caller. */
export const WEB_DEV_PORT = 5173;

export interface AppDeps {
  config: ServerConfig;
  logger: Logger;
  services: Services;
  stream: StreamDeps;
  hooks: HookDeps;
  /** The control panel's run service (Phase 3). Omitted: the control routes are not mounted. */
  control?: ControlService;
  /** The Agent Workspace board (Phase 4); mounted with the control panel, which owns the CSRF token. */
  board?: BoardService;
  /** Project workflows (redesign, R-G); mounted with the board, under the same CSRF token. */
  workflow?: WorkflowService;
  /** The project Tokens page (redesign, R-F). Read-only, so it needs no control panel or CSRF. */
  tokens?: TokensService;
  /** Project skills (redesign, R-D; ADR-0018); mounted with the board, under the same CSRF token. */
  skills?: Omit<SkillsRouterDeps, 'csrfToken'>;
  /** Project agent definitions (R-D; ADR-0018 amendment); mounted like the skills routes. */
  agents?: Omit<AgentsRouterDeps, 'csrfToken'>;
  /**
   * The project code map (ADR-0034). Reads are always mounted with it; the refresh POST only with
   * the control panel, which owns the CSRF token.
   */
  codeMap?: CodeMapService;
  /**
   * The project assistant (ADR-0035); mounted with the control panel, which owns the CSRF token.
   */
  assistant?: LeadChatService;
  /** Removing a project from ACP (ADR-0036); mounted with the control panel (CSRF token). */
  projectRemoval?: ProjectRemovalService;
  /** The project's VM (ADR-0043, proposed); mounted with the control panel (CSRF token). */
  projectVm?: ProjectVmService;
  /** ADR-0044 (proposed): the standing project lead's stored state. Absent in demo mode. */
  projectLead?: ProjectLeadStore;
  /** ADR-0048: the capacity and the start queue; mounted with the control panel (CSRF token). */
  startQueue?: { queue: StartQueue; projectExists: (projectId: string) => boolean };
  /** ADR-0048 §5: GitHub issues as a ticket source; mounted with the control panel. */
  issues?: ProjectIssues;
  /**
   * The project's saved policy (ADR-0043 §7, proposed); mounted with the control panel (CSRF
   * token). Present in demo mode too: it only stores the policy.
   */
  projectPolicy?: ProjectPolicyService;
  /** Built web UI directory; omitted in tests and when the web package has not been built. */
  staticDir?: string;
}

/** Builds the Express app without listening, so tests can drive it with supertest. */
export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestId);
  app.use('/api', localOnlyGuard([deps.config.port, WEB_DEV_PORT]));
  app.use('/api', createStreamRouter(deps.stream));
  app.use('/api', createHookRouter(deps.hooks));
  app.use(
    '/api',
    createApiRouter(
      deps.services,
      deps.control === undefined ? {} : { csrf: requireCsrf(deps.control.csrfToken) },
    ),
  );
  if (deps.tokens !== undefined) app.use('/api', createTokensRouter(deps.tokens));
  if (deps.control !== undefined) app.use('/api', createControlRouter(deps.control));
  if (deps.codeMap !== undefined) {
    app.use('/api', createCodeMapRouter(deps.codeMap, deps.control?.csrfToken));
  }
  if (deps.control !== undefined && deps.board !== undefined) {
    app.use('/api', createBoardRouter(deps.board, deps.control.csrfToken));
    if (deps.workflow !== undefined) {
      app.use('/api', createWorkflowRouter(deps.workflow, deps.control.csrfToken));
    }
    if (deps.skills !== undefined) {
      app.use('/api', createSkillsRouter({ ...deps.skills, csrfToken: deps.control.csrfToken }));
    }
    if (deps.agents !== undefined) {
      app.use('/api', createAgentsRouter({ ...deps.agents, csrfToken: deps.control.csrfToken }));
    }
  }
  if (deps.control !== undefined && deps.projectRemoval !== undefined) {
    app.use('/api', createProjectRemovalRouter(deps.projectRemoval, deps.control.csrfToken));
  }
  if (deps.control !== undefined && deps.projectVm !== undefined) {
    app.use('/api', createProjectVmRouter(deps.projectVm, deps.control.csrfToken));
  }
  if (deps.control !== undefined && deps.projectLead !== undefined) {
    app.use('/api', createProjectLeadRouter(deps.projectLead, deps.control.csrfToken));
  }
  if (deps.control !== undefined && deps.startQueue !== undefined) {
    const { queue, projectExists } = deps.startQueue;
    app.use('/api', createStartQueueRouter(queue, projectExists, deps.control.csrfToken));
  }
  if (deps.control !== undefined && deps.issues !== undefined) {
    app.use('/api', createIssuesRouter(deps.issues, deps.control.csrfToken));
  }
  if (deps.control !== undefined && deps.projectPolicy !== undefined) {
    app.use('/api', createProjectPolicyRouter(deps.projectPolicy, deps.control.csrfToken));
  }
  if (deps.control !== undefined && deps.assistant !== undefined) {
    app.use(
      '/api',
      createLeadChatRouter({ assistant: deps.assistant, csrfToken: deps.control.csrfToken }),
    );
  }
  app.use('/api', notFoundHandler);
  if (deps.staticDir !== undefined) mountStatic(app, deps.staticDir);
  app.use(errorHandler(deps.logger));
  return app;
}
