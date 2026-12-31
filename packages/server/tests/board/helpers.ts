import { join } from 'node:path';
import request from 'supertest';
import { afterEach, expect } from 'vitest';
import { CSRF_HEADER, type TicketDetailDto, type TicketDto } from '@acp/core/api';
import {
  createQueries,
  createRepositories,
  createHarnessRepositories,
  createOrchestrationRepositories,
  createProjectLeadRepositories,
  createRedesignRepositories,
  createReviewLoopRepositories,
  createWorkspaceRepositories,
  openDatabase,
  type AcpDatabase,
} from '@acp/db';
import { createApp } from '../../src/app.js';
import { createCheckService, type CheckService } from '../../src/board/checks.js';
import { createLeadFlowIssues } from '../../src/lead/flow-issues.js';
import { createStandingLead } from '../../src/lead/standing-lead.js';
import {
  createStartQueue,
  OPEN_RUN_STATUSES,
  runHoldsSlot,
  type StartQueue,
} from '../../src/lead/start-queue.js';
import type { HostFacts } from '@acp/core';
import { createResumeReplay } from '../../src/lead/resume-replay.js';
import { createProjectHarness } from '../../src/board/harness.js';
import { createBoardService } from '../../src/board/service.js';
import { createWorkflowService } from '../../src/workflow/service.js';
import { createSkillsPlugins } from '../../src/workflow/skills-plugin.js';
import { createAgentProfiles } from '../../src/workflow/agent-profile.js';
import {
  createControlService,
  type ControlService,
  type ControlServiceDeps,
  type ControlWorkspaceHooks,
} from '../../src/control/service.js';
import { createCheckRunner, createMainChecks, type DockerClient } from '../../src/harness/index.js';
import type { CodeHostService } from '../../src/code-host/index.js';
import type { Logger } from '../../src/logger.js';
import {
  createGitRunner,
  createWorkspaceManager,
  type GitRunner,
} from '../../src/workspace/index.js';
import {
  createProjectRemovalService,
  type ProjectRemovalDeps,
} from '../../src/projects/removal.js';
import { createFakeManagedAdapter, type FakeAdapterOptions } from '../control/fake-adapter.js';
import { roomySessions } from '../control/roomy-sessions.js';
import type { FakeVmRuntime } from '../control/vm-helpers.js';
import { setupApp } from '../helpers.js';
import { GIT_TEST_ENV, makeRepo, tempDir } from '../workspace/helpers.js';
import { emulatedVm } from '../workspace/vm-reach.js';

/**
 * The full app with the Phase 4 board wired as `startServer` wires it: a temp-file database, the
 * control service over the scripted fake managed adapter (never the Agent SDK), a real workspace
 * manager and real check runner over a throwaway git repository (isolated from the user's git
 * config). Checks are tiny `node` scripts in the repo.
 */

export const BOARD_NOW = new Date('2026-10-16T09:00:00.000Z');

/** A harness whose one required check passes once `fixed.txt` exists in the checkout. */
export const PASSING_WHEN_FIXED = {
  '.acp/harness.json': JSON.stringify({
    version: 1,
    checks: [
      {
        id: 'test',
        name: 'Unit tests',
        argv: ['node', 'check.mjs'],
        timeoutSec: 30,
        required: true,
      },
    ],
  }),
  'check.mjs':
    "import { existsSync } from 'node:fs';\nprocess.exit(existsSync('fixed.txt') ? 0 : 1);\n",
};

const open: { control: ControlService; checks: CheckService }[] = [];
/** Databases opened again by restart tests; closed after their services. */
const reopened: AcpDatabase[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) {
    await o.checks.close();
    await o.control.close();
  }
  for (const db of reopened.splice(0)) db.close();
});

export interface BoardSetupOptions {
  files?: Record<string, string>;
  logger?: Logger;
  enabled?: boolean;
  /** Restart tests: a second server over the first one's database, data dir and repository. */
  reopen?: { dbPath: string; dataDir: string; repo: string };
  /**
   * Start ticket runs without the review loop, as before ADR-0021 (the legacy flow those runs
   * keep: the owner merges each change into the base branch). Default: the review loop.
   */
  legacyRuns?: boolean;
  /** ADR-0025: the code host (a fake `gh` over a local bare remote); omitted, none. */
  codeHost?: CodeHostService;
  /**
   * ADR-0031 (CX-4): also register a scripted Codex adapter (`codex` in the result), with these
   * options. Omitted: the server has the Claude fake only.
   */
  codex?: Omit<FakeAdapterOptions, 'provider'>;
  /** ADR-0033 §6: the merge's wait for its checks, in milliseconds (tests: a short one). */
  mergeTimeoutMs?: number;
  /** Changes the board's control hooks once they are wired (a test's own merge gate, …). */
  patchHooks?: (hooks: ControlWorkspaceHooks) => void;
  /** Extra control service deps (CM-2: the code map source and its wait window). */
  control?: Partial<ControlServiceDeps>;
  /** ADR-0036: the assistant and code map the project removal service stops first. */
  removal?: Pick<ProjectRemovalDeps, 'assistant' | 'codeMap' | 'depCache'>;
  /** ADR-0041/0045: the Docker client the harness status asks for a project on the docker backend. */
  harnessDocker?: DockerClient;
  /**
   * ADR-0043: a fake VM runtime. The control service and its workspace manager then see the
   * projects the test gives a VM (`enableVm`); the fake Claude adapter can run in a VM unless
   * `claudeProjectVm` is false (a provider without the capability).
   */
  vm?: FakeVmRuntime;
  claudeProjectVm?: boolean;
  /**
   * ADR-0044: the real standing lead (dispatch on) over this database, so a project whose lead is
   * on gets standing runs. No lead session starts: there is no wake loop. The repositories are in
   * the result as `lead`.
   */
  standingLead?: boolean;
  /**
   * ADR-0048: the start queue over fixed host facts (`facts`, changed through the result's
   * `hostFacts`) and the board's clock. Only with `standingLead`. No timer fires by itself: the
   * test calls `queue.poke()`.
   */
  startQueue?: {
    facts?: Omit<HostFacts, 'measuredAt'>;
    /** How long facts are reused; 0 (each look measures) unless a test asks. */
    factsTtlMs?: number;
    /** A probe of the test's own (it counts its calls); default the fixed facts above. */
    probe?: () => Promise<HostFacts>;
  };
}

const GIB = 1024 ** 3;
/** A 16 GiB, 8-core machine with plenty of disk, idle: synthetic facts, never measured. */
export const FACTS_16_GIB: Omit<HostFacts, 'measuredAt'> = {
  totalMemoryBytes: 16 * GIB,
  availableMemoryBytes: 12 * GIB,
  cpuCount: 8,
  cpuSpeedMhz: 3200,
  load1: 0.5,
  freeDiskBytes: 200 * GIB,
};

export async function setupBoard(options: BoardSetupOptions = {}) {
  const logger = options.logger ?? { log() {} };
  const base = await setupApp({ ingestDemo: false, logger });
  const reopen = options.reopen;
  const db = reopen === undefined ? base.db : openDatabase(reopen.dbPath);
  if (reopen !== undefined) reopened.push(db);
  const dbPath = reopen?.dbPath ?? base.dbPath;
  const repos = reopen === undefined ? base.repos : createRepositories(db);
  const queries = reopen === undefined ? base.queries : createQueries(db);
  const repo =
    reopen?.repo ??
    makeRepo(options.files ?? { 'README.md': 'hello\n', 'src/app.ts': 'export {};\n' });
  const project =
    repos.projects.getByRootPath(repo) ??
    repos.projects.insert({ name: 'web-app', rootPath: repo });
  const dataDir = reopen?.dataDir ?? tempDir('acp-board-data-');
  const realGit = createGitRunner({ env: GIT_TEST_ENV });
  /** Every git command the server ran, with its working directory (ADR-0036 tests). */
  const gitCalls: {
    args: readonly string[];
    cwd: string;
    env: Readonly<Record<string, string>> | undefined;
  }[] = [];
  const git: GitRunner = (args, runOptions) => {
    gitCalls.push({ args, cwd: runOptions.cwd, env: runOptions.env });
    return realGit(args, runOptions);
  };
  const vm = options.vm;
  const fake = createFakeManagedAdapter(
    vm !== undefined && options.claudeProjectVm !== false ? { projectVm: true } : {},
  );
  const codex =
    options.codex === undefined
      ? undefined
      : createFakeManagedAdapter({ ...options.codex, provider: 'codex' });
  const clock = { now: BOARD_NOW };
  const now = () => clock.now;
  const hooks: ControlWorkspaceHooks = {};
  // The owner's home is a temp directory, so the real ~/.claude is never listed or copied.
  const homeDir = tempDir('acp-board-home-');
  // ADR-0043 §6: the VM side of the VM folder, emulated on the host (tests/workspace/vm-reach.ts).
  const vmReach = vm === undefined ? undefined : emulatedVm(vm.projectRootOf);
  const workspaces = createWorkspaceManager({
    dataDir,
    git,
    ...(vm !== undefined && { projectRootOf: vm.projectRootOf, vmReach }),
    // ADR-0043: the same gate the app gives the manager's start-up cleanup of VM folders.
    ...(options.control?.vmSweep !== undefined && {
      vmSweepable: (projectId: string) => options.control?.vmSweep?.sweepable(projectId) === true,
    }),
  });
  const leadRepos = createProjectLeadRepositories(db, { now });
  const standingLead =
    options.standingLead === true
      ? createStandingLead({
          repos: leadRepos,
          modeOf: (runId) => createOrchestrationRepositories(db).runs.getLeadMode(runId),
          // As bootstrap wires them: the project's VM row and its workflow, read now.
          vmOf: (projectId) =>
            createWorkspaceRepositories(db).projectVm.get(projectId) !== undefined,
          flowIssuesOf: createLeadFlowIssues({
            workflow: createRedesignRepositories(db, { now }).workflow,
            playbooks: createRedesignRepositories(db, { now }).playbooks,
            setup: createWorkspaceRepositories(db, { now }).projectSetup,
            logger,
          }),
          dispatch: () => true,
          logger,
        })
      : undefined;
  const control = createControlService({
    db,
    repos,
    ...(standingLead !== undefined && {
      standingLead,
      isStandingRun: (runId: string) => standingLead.isStanding(runId),
      slotGate: () => queueRef.current,
    }),
    adapters: new Map([
      [fake.adapter.provider, fake.adapter],
      ...(codex !== undefined ? ([[codex.adapter.provider, codex.adapter]] as const) : []),
    ]),
    // ADR-0032 §5: Codex usage goes through the same pipeline as the app's.
    ingestManaged: (events) => {
      base.pipeline.ingestEvents(events);
    },
    workspaces,
    ...(vm !== undefined && { vmRuntime: vm, projectRootOf: vm.projectRootOf, vmReach }),
    git,
    dataDir,
    enabled: options.enabled ?? true,
    logger,
    now,
    publish: base.publish,
    sweepIntervalMs: null,
    // The machine's cap of three is tested in tests/control/session-slots.test.ts.
    sessions: roomySessions(),
    skillsPlugins: createSkillsPlugins({ dataDir, skills: { homeDir } }),
    agentProfiles: createAgentProfiles({ homeDir }),
    // Full auto's deny-read list (ADR-0022) is built from this temp home, never the real one.
    homeDir,
    claudeDir: join(homeDir, '.claude'),
    workspace: hooks,
    ...(options.codeHost !== undefined && { codeHost: options.codeHost }),
    ...(options.mergeTimeoutMs !== undefined && { mergeTimeoutMs: options.mergeTimeoutMs }),
    ...options.control,
  });
  const workspace = createWorkspaceRepositories(db, { now });
  const harness = createProjectHarness({
    repos,
    workspace,
    now,
    logger,
    // The stored setting, as the app reads it: the host for every project that has none.
    execution: (projectId) => workspace.projectExecution.get(projectId).settings,
    ...(options.harnessDocker !== undefined && { docker: options.harnessDocker }),
  });
  const runner = createCheckRunner({ now });
  const mainChecks = createMainChecks({ dataDir, runner, git, now });
  const checks = createCheckService({
    repos,
    workspace,
    reviewLoop: createReviewLoopRepositories(db, { now }),
    harnessRepos: createHarnessRepositories(db, { now }),
    checkouts: workspaces,
    control,
    runner,
    mainChecks,
    harness,
    publish: base.publish,
    logger,
    ...(vm !== undefined && { usesVm: (id: string) => vm.projectRootOf(id) !== undefined }),
  });
  open.push({ control, checks });
  const queueRef: { current: StartQueue | undefined } = { current: undefined };
  const board = createBoardService({
    startQueue: () => queueRef.current,
    db,
    repos,
    queries,
    projects: base.services.projects,
    control,
    harness,
    checks,
    git,
    ticketBranches: workspaces,
    ...(options.codeHost !== undefined && { codeHost: options.codeHost }),
    now,
    publish: base.publish,
    logger,
    ...(options.legacyRuns === true && { legacyTicketRuns: true }),
    ...(standingLead !== undefined && { standingLead }),
  });
  Object.assign(hooks, board.controlHooks());
  options.patchHooks?.(hooks);
  const hostFacts = { current: options.startQueue?.facts ?? FACTS_16_GIB };
  const orchRepos = createOrchestrationRepositories(db);
  // As bootstrap wires it (src/bootstrap.ts), over fake facts and no timer.
  const queue =
    options.startQueue === undefined || standingLead === undefined
      ? undefined
      : createStartQueue({
          repos: leadRepos,
          probe: () => Promise.resolve({ ...hostFacts.current, measuredAt: now().toISOString() }),
          backendOf: (projectId) => {
            const vmRow = workspace.projectVm.get(projectId);
            return vmRow === undefined
              ? { backend: 'host', vmMemoryBytes: null }
              : { backend: 'vm', vmMemoryBytes: vmRow.memoryMiB * 1024 * 1024 };
          },
          setupOf: (projectId) => workspace.projectSetup.get(projectId),
          openTicketRuns: () =>
            orchRepos.runs.listByStatus(OPEN_RUN_STATUSES).map((run) => {
              const state = control.peek(run.id);
              return {
                runId: run.id,
                projectId: run.projectId,
                ticketId: run.ticketId ?? null,
                status: state?.run.status ?? run.status,
                standing: orchRepos.runs.getLeadMode(run.id) === 'standing',
                holdsSlot: runHoldsSlot(
                  state === undefined
                    ? { status: run.status }
                    : { status: state.run.status, hold: state.hold, agents: state.agents },
                ),
                createdAt: run.createdAt,
              };
            }),
          runStatus: (runId) => orchRepos.runs.getById(runId)?.status,
          ticketOf: (ticketId) => workspace.tickets.getById(ticketId),
          startRun: (input, guard) => board.admitRun(input, guard),
          replayResume: createResumeReplay({
            decidePlan: (ticketId, planId, body) => board.decidePlan(ticketId, planId, body),
            decidePlanOption: (ticketId, body) => board.decidePlanOption(ticketId, body),
            reviewAction: (runId, body) => control.reviewAction(runId, body),
            continueRun: (runId) => control.continueRun(runId),
          }),
          serves: (projectId) => standingLead.serves(projectId),
          now,
          logger,
          factsTtlMs: options.startQueue.factsTtlMs ?? 0,
          ...(options.startQueue.probe !== undefined && { probe: options.startQueue.probe }),
          timers: { set: () => undefined, clear: () => undefined },
        });
  queueRef.current = queue;
  const workflow = createWorkflowService({
    db,
    repos,
    setupFor: (projectId) => board.getSetup(projectId),
    now,
    publish: base.publish,
    skills: { homeDir },
  });
  await control.start();
  const projectRemoval = createProjectRemovalService({
    db,
    repos,
    control,
    checks,
    ...options.removal,
    dataDir,
    logger,
    publish: base.publish,
  });
  const app = createApp({
    config: base.config,
    logger,
    services: base.services,
    stream: { repos, notifier: base.notifier, heartbeatMs: 20 },
    hooks: {
      token: base.hookToken,
      adapter: undefined,
      pipeline: base.pipeline,
      hookState: base.hookState,
      requestPoll: () => {},
      logger,
      now,
    },
    control,
    board,
    workflow,
    projectRemoval,
    ...(queue !== undefined && {
      startQueue: {
        queue,
        projectExists: (projectId: string) => repos.projects.getById(projectId) !== undefined,
      },
    }),
  });
  const token = control.csrfToken;
  const send = (method: 'post' | 'put' | 'patch' | 'delete', path: string, body?: unknown) => {
    const r = request(app)[method](path).set(CSRF_HEADER, token);
    return body === undefined ? r : r.send(body as object);
  };
  const post = (path: string, body: unknown = {}) => send('post', path, body);
  const get = (path: string) => request(app).get(path);

  async function settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await control.idle();
      await checks.idle();
    }
  }

  async function createTicket(title = 'Add dark mode', extra: object = {}): Promise<TicketDto> {
    const res = await post(`/api/projects/${project.id}/tickets`, { title, ...extra });
    expect(res.status).toBe(201);
    return res.body as TicketDto;
  }

  /** A ticket moved to Ready and started: its run is PLANNING and the lead is running. */
  async function startTicket(
    title?: string,
  ): Promise<{ ticket: TicketDto; detail: TicketDetailDto }> {
    const ticket = await createTicket(title);
    expect((await post(`/api/tickets/${ticket.id}/move`, { status: 'READY' })).status).toBe(200);
    const started = await post(`/api/tickets/${ticket.id}/start`);
    expect(started.status).toBe(200);
    await settle();
    fake.lead().started();
    await settle();
    return { ticket, detail: started.body as TicketDetailDto };
  }

  async function detail(ticketId: string): Promise<TicketDetailDto> {
    await settle();
    const res = await get(`/api/tickets/${ticketId}`);
    expect(res.status).toBe(200);
    return res.body as TicketDetailDto;
  }

  /** The lead submits a plan with one helper step. */
  async function submitPlan(summary = 'Add a theme toggle') {
    const reply = await fake.lead().callLead('submit_plan', {
      summary,
      steps: [{ title: 'Build the toggle', role: 'Builder', detail: 'In settings' }],
    });
    await settle();
    return reply;
  }

  return {
    ...base,
    db,
    dbPath,
    repos,
    queries,
    app,
    control,
    board,
    workflow,
    /** The standing project lead's repositories (any setup; the lead is on only if a test says so). */
    lead: leadRepos,
    /** ADR-0048: the start queue (with `startQueue`), and the host facts it measures. */
    queue,
    hostFacts,
    /** The real standing lead when `standingLead: true` (its `serves` is the board's own test). */
    standingLead,
    homeDir,
    checks,
    fake,
    codex,
    repo,
    project,
    dataDir,
    git,
    gitCalls,
    clock,
    token,
    workspace,
    workspaces,
    /** ADR-0043 §6: the emulated VM side of the VM folder (undefined without a VM runtime). */
    vmReach,
    /** ADR-0043: gives the project a VM (its folder); returns the folder. */
    enableVm: (): string => {
      if (vm === undefined) throw new Error('setupBoard was called without a VM runtime');
      return vm.enable(project.id, dataDir);
    },
    send,
    post,
    get,
    settle,
    createTicket,
    startTicket,
    detail,
    submitPlan,
    worktree: (runId: string, agentId: string) => join(dataDir, 'worktrees', runId, agentId),
  };
}
