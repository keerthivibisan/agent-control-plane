import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import {
  createClaudeCodeAdapter,
  createManagedClaudeCode,
  type VmSpawner,
} from '@acp/adapter-claude-code';
import { createManagedCodex } from '@acp/adapter-codex';
import { createDemoAdapter } from '@acp/adapter-demo';
import type { ManagedExecutionAdapter, ManagedProviderId, ObservationAdapter } from '@acp/core';
import {
  createQueries,
  createCodeMapRepositories,
  createOrchestrationRepositories,
  createProjectLeadRepositories,
  createRedesignRepositories,
  createRepositories,
  createHarnessRepositories,
  createReviewLoopRepositories,
  createWorkspaceRepositories,
  openDatabase,
} from '@acp/db';
import { createApp } from './app.js';
import { createCheckService } from './board/checks.js';
import { createProjectHarness } from './board/harness.js';
import { createBoardService } from './board/service.js';
import { createLeadFlowIssues } from './lead/flow-issues.js';
import { createWorkflowService } from './workflow/service.js';
import { createTokensService } from './tokens/service.js';
import { createCodeMapService } from './codemap/service.js';
import { createAgentsService, createSkillsService } from './skills/index.js';
import { createLeadChatService, type LeadChatService } from './lead-chat/index.js';
import { createProjectRemovalService } from './projects/removal.js';
import { fullAutoDenyRead } from './control/full-auto.js';
import type { ServerConfig } from './config.js';
import { HttpError } from './errors.js';
import { ensureHookToken } from './hooks/token.js';
import { workflowWords } from '@acp/orchestrator';
import { createLogger, errorFields, type Logger } from './logger.js';
import { createNotifier } from './notifier.js';
import { createPipeline } from './pipeline/ingest.js';
import { createScheduler } from './scheduler.js';
import { createServices } from './services/index.js';
import { createTurnUsage } from './lead/turn-usage.js';
import { managedAgentEnv } from './control/env.js';
import {
  createControlService,
  type ControlService,
  type ControlWorkspaceHooks,
} from './control/service.js';
import {
  createCheckRunner,
  createDepCacheUse,
  createDockerClient,
  createMainChecks,
  type CheckRunner,
} from './harness/index.js';
import { createCodeHostService, createProjectIssues, type CliRunner } from './code-host/index.js';
import {
  createGitRunner,
  createWorkspaceManager,
  vmConfinedRoots,
  type GitRunner,
} from './workspace/index.js';
import { createSbxClient } from './vm/sbx-client.js';
import { createVmStartupSweep } from './vm/startup-sweep.js';
import { createPolicyEnforcer } from './vm/policy-enforcer.js';
import { createProjectPolicyService } from './vm/project-policy-service.js';
import { createProjectVmService } from './vm/project-vm-service.js';
import { createProjectLeadStore } from './lead/project-lead-store.js';
import { createStandingLead } from './lead/standing-lead.js';
import { createLeadWakeLoop } from './lead/wake-loop.js';
import { createResumeReplay } from './lead/resume-replay.js';
import { createHostProbe } from './lead/host-probe.js';
import {
  createStartQueue,
  OPEN_RUN_STATUSES,
  runHoldsSlot,
  type StartQueue,
} from './lead/start-queue.js';
import { createSessionScheduler } from './control/session-scheduler.js';
import { VM_ARGV, createVmExec, createVmGateway } from './vm/vm-exec.js';
import { createVmAgentRuntime } from './vm/agent-runtime.js';

/** The demo projects live only in the separate demo database (AGENTS.md §3.9). */
const DEMO_PROJECTS = [
  { name: 'demo-api', rootPath: '/home/user/demo-api' },
  { name: 'demo-web', rootPath: '/home/user/demo-web' },
];
/** Demo records become visible as their fixture time passes; start part-way in so there is data. */
const DEMO_HEAD_START_MS = 20 * 60 * 1000;

export interface StartOptions {
  config: ServerConfig;
  logger?: Logger;
  /** Overrides `config.port` (tests use 0 for an ephemeral port). */
  port?: number;
  /** Built web UI to serve; omitted means API only. */
  staticDir?: string;
  now?: () => Date;
  /** Demo fixtures start `DEMO_HEAD_START_MS` before this instant. */
  demoBaseTime?: Date;
  /** Tests only: fixture roots like `/home/user/project` do not exist on the test machine. */
  normalizeRoot?: (rootPath: string) => Promise<string>;
  /**
   * A managed adapter to use instead of the Agent SDK (tests and the P3-F e2e inject a scripted
   * fake). With one injected, managed execution defaults to on in demo mode too.
   */
  managedAdapter?: ManagedExecutionAdapter;
  /**
   * Several injected managed adapters (tests of mixed-provider runs, ADR-0031): each is registered
   * under its own `provider`, after `managedAdapter`. Either one injected replaces the real ones.
   */
  managedAdapters?: readonly ManagedExecutionAdapter[];
  /** Tests: git for the workspace manager (isolated from the user's git config). */
  git?: GitRunner;
  /** Tests and the e2e: the harness check runner (default: the real one, ADR-0017). */
  checkRunner?: CheckRunner;
  /** Tests: control-service timing overrides. */
  control?: { approvalTimeoutMs?: number; sweepIntervalMs?: number | null; cancelGraceMs?: number };
  /**
   * Tests only: start ticket runs without the review loop (ADR-0021), as runs started before it
   * did, so the verification of that legacy flow keeps running against the real composition.
   */
  board?: { legacyTicketRuns?: boolean };
  /**
   * Tests and the e2e (ADR-0025): the code host CLI runner or command (a fake `gh`), so nothing
   * reaches GitHub. Default: the real `gh` on the PATH, run only on the owner's request.
   */
  codeHost?: { cli?: CliRunner; ghCommand?: string };
  /**
   * ADR-0044 §8 steps 4 and 6: the dispatch switch of the standing project lead. A server-internal
   * flag, not an environment variable, a setting or an owner action. Default: on for a live
   * server, off in demo mode; tests pass it explicitly. On, nothing changes for a project until
   * its owner switches that project's lead on (VM projects only); off, no lead event is recorded,
   * no lead turn starts and every run keeps its own lead, exactly as before.
   */
  leadDispatch?: boolean;
}

export interface RunningServer {
  port: number;
  /** Whether the control-panel routes are on. */
  managed: boolean;
  close(): Promise<void>;
}

function packageVersion(): string {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const parsed: unknown = JSON.parse(raw);
  const version = (parsed as { version?: unknown }).version;
  return typeof version === 'string' ? version : '0.0.0';
}

/** Live: the root must be an existing directory; store its canonical path. */
async function normalizeLiveRoot(rootPath: string): Promise<string> {
  try {
    const real = await realpath(rootPath);
    if (!(await stat(real)).isDirectory()) {
      throw new HttpError(400, 'invalid_root', 'Root path is not a directory');
    }
    return real;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'invalid_root', 'Root path does not exist or is not readable');
  }
}

/** The managed adapters by provider (ADR-0031 §2): one per provider, never a fallback. */
export type ManagedAdapterRegistry = ReadonlyMap<ManagedProviderId, ManagedExecutionAdapter>;

/**
 * Managed execution (Phase 3, ADR-0031): injected adapters (tests, e2e) are used whenever managed
 * is not `off`, each under its own provider. Otherwise the real adapters run only in live mode,
 * never in demo mode: the Agent SDK with the filtered environment (no ACP_* or GIT_* variables;
 * ADR-0012), and Codex's app-server, whose adapter filters the environment the same way.
 */
export function resolveManagedAdapters(
  config: ServerConfig,
  injected: { single?: ManagedExecutionAdapter; many?: readonly ManagedExecutionAdapter[] },
  /** ADR-0043: how Claude Code's agents are started inside a project VM; omitted: never. */
  vmSpawner?: VmSpawner,
): ManagedAdapterRegistry {
  const registry = new Map<ManagedProviderId, ManagedExecutionAdapter>();
  if (config.managed === 'off') return registry;
  const given = [
    ...(injected.single !== undefined ? [injected.single] : []),
    ...(injected.many ?? []),
  ];
  if (given.length > 0) {
    for (const adapter of given) registry.set(adapter.provider, adapter);
    return registry;
  }
  if (config.mode === 'demo') return registry;
  registry.set(
    'claude-code',
    createManagedClaudeCode({
      env: managedAgentEnv(process.env),
      ...(vmSpawner !== undefined && { vmSpawner }),
    }),
  );
  registry.set(
    'codex',
    createManagedCodex({ env: managedAgentEnv(process.env), bin: config.codexBin }),
  );
  return registry;
}

export async function startServer(options: StartOptions): Promise<RunningServer> {
  const { config } = options;
  const logger = options.logger ?? createLogger();
  const now = options.now ?? (() => new Date());

  const adapters: ObservationAdapter[] = [];
  if (config.mode === 'demo') {
    // Demo data is replayed from fixtures into its own file, rebuilt on every start.
    for (const suffix of ['', '-wal', '-shm'])
      rmSync(`${config.databasePath}${suffix}`, { force: true });
    const base = (options.demoBaseTime ?? now()).getTime() - DEMO_HEAD_START_MS;
    adapters.push(createDemoAdapter({ baseTime: new Date(base), now }));
  } else {
    // Read-only: only allowlisted files under <claudeDir>/projects inside registered roots.
    // ADR-0043 §6: never the config folders of the project VMs' agents (the host reads no file in
    // a VM folder); their usage comes from the managed stream instead.
    adapters.push(createClaudeCodeAdapter({ claudeDir: config.claudeDir, now }));
  }

  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  // An existing database with pending migrations is backed up first (never demo mode's, which is
  // rebuilt on every start). A failed backup throws before anything is migrated.
  const db = openDatabase(
    config.databasePath,
    config.mode === 'demo'
      ? {}
      : {
          backup: {
            dir: join(config.dataDir, 'backups'),
            now,
            // Path and size only, never anything read from the database.
            onBackup: ({ path, sizeBytes, removed }) =>
              logger.log('info', 'database backed up before migration', {
                path,
                sizeBytes,
                removed,
              }),
          },
        },
  );
  const repos = createRepositories(db);
  const queries = createQueries(db);
  if (config.mode === 'demo') {
    for (const p of DEMO_PROJECTS) {
      if (repos.projects.getByRootPath(p.rootPath) === undefined) repos.projects.insert(p);
    }
  }

  const notifier = createNotifier();
  // Set below; the pipeline and scheduler only call it once polling starts.
  const controlRef: { current?: ControlService } = {};
  const assistantRef: { current?: LeadChatService } = {};
  const extraRoots = () => controlRef.current?.extraRoots() ?? [];
  const pipeline = createPipeline({
    db,
    repos,
    logger,
    now,
    publish: (n) => notifier.publish(n),
    extraRoots,
  });
  const scheduler = createScheduler({
    adapters,
    repos,
    pipeline,
    logger,
    now,
    intervalMs: config.pollIntervalMs,
    extraRoots,
  });

  const workspaceRepos = createWorkspaceRepositories(db, { now });
  // ADR-0043 (proposed): one Docker Sandboxes VM per project. `sbx` runs only on the owner's
  // action, on removing a project, in the reconcile after start, and to start, prepare and stop
  // the agents of a project that has a VM. In demo mode there is no service at all: no VM routes,
  // no removal step, no reconcile, no agent runtime, so demo data never makes a VM.
  // The control service and the assistant are made below; `inUse` reads them when it is called.
  const sbxClient = config.mode === 'demo' ? undefined : createSbxClient({ logger });
  const policyEnforcer =
    sbxClient === undefined
      ? undefined
      : createPolicyEnforcer({
          vms: workspaceRepos.projectVm,
          policies: workspaceRepos.projectPolicy,
          applyState: workspaceRepos.projectPolicyApply,
          sbx: sbxClient,
          logger,
        });
  const projectVm =
    sbxClient === undefined
      ? undefined
      : createProjectVmService({
          ...(policyEnforcer !== undefined && { policy: policyEnforcer }),
          repo: workspaceRepos.projectVm,
          projects: repos.projects,
          sbx: sbxClient,
          dataDir: config.dataDir,
          logger,
          now,
          // Another project's VM start never stops a VM whose agents are running.
          inUse: (projectId) =>
            controlRef.current?.vmInUse(projectId) === true ||
            assistantRef.current?.vmInUse(projectId) === true,
        });
  // Every agent of a project that has a VM starts through this runtime, never on the host.
  // ADR-0043 §6: the one gateway of every `sbx exec` (agents, their scripts, the VM folder's files).
  const vmGateway =
    projectVm === undefined ? undefined : createVmGateway({ lock: projectVm, logger });
  const vmRuntime =
    projectVm === undefined || vmGateway === undefined
      ? undefined
      : createVmAgentRuntime({
          service: projectVm,
          repo: workspaceRepos.projectVm,
          gateway: vmGateway,
          logger,
        });
  // ADR-0043 §6: the only way the host writes, removes or reads in a project's VM folder.
  const vmReach =
    projectVm === undefined || vmGateway === undefined
      ? undefined
      : {
          exec: createVmExec({
            service: projectVm,
            repo: workspaceRepos.projectVm,
            gateway: vmGateway,
            logger,
          }),
          argv: VM_ARGV,
        };

  const managedAdapters = resolveManagedAdapters(
    config,
    {
      ...(options.managedAdapter !== undefined && { single: options.managedAdapter }),
      ...(options.managedAdapters !== undefined && { many: options.managedAdapters }),
    },
    vmRuntime?.spawn,
  );
  // ADR-0043: git never discovers a repository inside a project's VM folder (agents can forge it).
  const git = options.git ?? createGitRunner({ confinedRoots: vmConfinedRoots(config.dataDir) });
  // Filled in by the board service below; the control service reads it at call time.
  const workspaceHooks: ControlWorkspaceHooks = {};
  // ADR-0043: a project with a VM keeps its agent folders inside its VM folder. `workspaceRepos`
  // is made below, before any of this is called.
  const projectRootOf = (projectId: string): string | undefined =>
    workspaceRepos.projectVm.get(projectId)?.workspace;
  // ADR-0043: start-up sweeps enter only the folders where no VM can run: project VMs stopped
  // first, and folders with neither a VM record nor a sandbox in `sbx ls` (an agent from before a
  // crash may still run).
  const vmSweep = createVmStartupSweep({
    dataDir: config.dataDir,
    repo: workspaceRepos.projectVm,
    service: projectVm,
    sbx: sbxClient,
    logger,
  });
  const workspaceManager = createWorkspaceManager({
    dataDir: config.dataDir,
    git,
    logger,
    projectRootOf,
    ownerRootOf: (projectId) => repos.projects.getById(projectId)?.rootPath,
    vmSweepable: vmSweep.sweepable,
    ...(vmReach !== undefined && { vmReach }),
  });
  // ADR-0025: GitHub through the owner's `gh` login; pushes with the same git runner.
  const codeHost = createCodeHostService({
    git,
    logger,
    ...(options.codeHost?.cli !== undefined && { cli: options.codeHost.cli }),
    ...(options.codeHost?.ghCommand !== undefined && { ghCommand: options.codeHost.ghCommand }),
  });
  // ADR-0034: built on the owner's refresh (CM-1) and, for a ticket run's base commit, when the
  // run starts (CM-2: the control service calls ensureForCommit; agents read the map).
  const codeMap = createCodeMapService({
    repo: createCodeMapRepositories(db).codeMap,
    projectOf: (projectId) => repos.projects.getById(projectId),
    git,
    logger,
    now,
  });
  // ADR-0044 §8 step 3: every managed session of the machine, a run's agents and the assistant's
  // chats, takes a slot here. One slot is held back while any project has its lead on.
  const projectLeadRepos = createProjectLeadRepositories(db, { now });
  // ADR-0044 §8 step 6: on for a live server, off in demo mode, and explicit in tests. On, it
  // still does nothing for a project until its owner switches that project's lead on, which the
  // store allows for a VM project only; hosts and projects not opted in behave as before.
  const leadDispatch = options.leadDispatch ?? config.mode !== 'demo';
  const orchestrationRepos = createOrchestrationRepositories(db);
  // The wake loop is made below (it needs the control service); events poke it through this.
  const wakeLead = { current: (): Promise<void> => Promise.resolve() };
  // ADR-0048: the start queue is made after the board (it starts runs through it); the turns and
  // the tool bridge, made before, reach it through this.
  const startQueueRef: { current: StartQueue | undefined } = { current: undefined };
  // An accepted `yield_lead` tells the loop, which is made after the control service.
  const leadYielded = { current: (_turnId: string, _generation: number): void => undefined };
  const redesignRepos = createRedesignRepositories(db, { now });
  // ADR-0046 §11.2: a project that stores a version 2 or 3 workflow graph gets its default
  // playbook now (and again on its first read, so a project added later is covered too). A
  // version 1 workflow or none is left to be computed at each Start until the owner first saves.
  const materialised = redesignRepos.playbooks.materialiseStored();
  if (materialised.made.length > 0 || materialised.failed.length > 0) {
    logger.log(materialised.failed.length > 0 ? 'warn' : 'info', 'default playbooks materialised', {
      made: materialised.made.length,
      failed: materialised.failed.length,
    });
  }
  const leadFlowIssues = createLeadFlowIssues({
    workflow: redesignRepos.workflow,
    playbooks: redesignRepos.playbooks,
    setup: workspaceRepos.projectSetup,
    logger,
  });
  const standingLead = leadDispatch
    ? createStandingLead({
        repos: projectLeadRepos,
        modeOf: (runId) => orchestrationRepos.runs.getLeadMode(runId),
        vmOf: (projectId) => workspaceRepos.projectVm.get(projectId) !== undefined,
        flowIssuesOf: (projectId) => leadFlowIssues(projectId),
        dispatch: () => leadDispatch,
        onRecorded: () => void wakeLead.current(),
        logger,
      })
    : undefined;
  const sessions = createSessionScheduler({
    leadOn: () => projectLeadRepos.leads.anyEnabled(),
    cap: config.maxSessions,
    logger,
  });
  const controlService = createControlService({
    db,
    sessions,
    ...(standingLead !== undefined && { standingLead }),
    // Always wired, with dispatch off too: a stored standing run never gets a lead of its own.
    isStandingRun: (runId) => orchestrationRepos.runs.getLeadMode(runId) === 'standing',
    // ADR-0048 §2: an action on a run that waits for the owner takes a slot from the start queue.
    slotGate: () => startQueueRef.current,
    // ADR-0044 §5: the standing lead's tools exist only behind the dispatch switch.
    ...(leadDispatch && {
      leadTurnTools: {
        repos: projectLeadRepos,
        onYielded: (turnId: string, generation: number) => leadYielded.current(turnId, generation),
        startTicket: (projectId: string, input: unknown) =>
          startQueueRef.current?.startTicketTool(projectId, input) ??
          Promise.reject(new Error('The start queue is not available.')),
      },
    }),
    repos,
    adapters: managedAdapters,
    workspaces: workspaceManager,
    projectRootOf,
    ...(vmReach !== undefined && { vmReach }),
    vmSweep,
    ...(vmRuntime !== undefined && { vmRuntime }),
    git,
    dataDir: config.dataDir,
    homeDir: config.homeDir,
    claudeDir: config.claudeDir,
    codexHome: config.codexHome,
    enabled: managedAdapters.size > 0,
    logger,
    now,
    publish: (n) => notifier.publish(n),
    runTimeoutMs: config.runTimeoutMs,
    flushIngestion: () => scheduler.pollNow(),
    // ADR-0032 §5: managed usage of a provider ACP does not observe (Codex) is ingested here.
    ingestManaged: (events) => {
      pipeline.ingestEvents(events);
    },
    workspace: workspaceHooks,
    codeHost,
    // CM-5: with ACP_CODE_MAP=off the runs get no map source; `code_map` then refuses.
    ...(config.codeMap === 'on' && { codeMap }),
    ...options.control,
  });
  controlRef.current = controlService;
  // ADR-0044 §8 step 4: the wake loop, only behind the dispatch switch. After a restart no turn
  // survives: active ones become interrupted and their lead waits for Continue (§6).
  const leadWake = leadDispatch
    ? createLeadWakeLoop({
        repos: projectLeadRepos,
        sessions,
        launcher: { start: (input) => controlService.startLeadTurn(input) },
        dispatch: () => leadDispatch,
        // ADR-0046 §12: the brief names the run's workflow, as a run's own lead is told it.
        workflowOf: (runId) => {
          const state = controlService.peek(runId);
          return state === undefined || state.run.ticketId === null
            ? undefined
            : workflowWords(state);
        },
        autonomyOf: (runId) => controlService.autonomyBrief(runId),
        startQueue: {
          brief: (projectId) => startQueueRef.current?.brief(projectId),
          startTicketModeOf: (projectId) => startQueueRef.current?.startTicketModeOf(projectId),
        },
        ticketOf: (ticketId) => {
          const ticket = workspaceRepos.tickets.getById(ticketId);
          if (ticket === undefined) return undefined;
          const source = workspaceRepos.ticketSources.getByTicket(ticketId);
          return {
            key: ticket.key,
            title: ticket.title,
            description: ticket.description,
            ...(source !== undefined && { source: { repo: source.repo, number: source.number } }),
          };
        },
        logger,
      })
    : undefined;
  if (leadWake !== undefined) {
    wakeLead.current = () => leadWake.wake();
    leadYielded.current = (turnId, generation) => {
      leadWake.yielded(turnId, generation);
    };
    leadWake.recover();
    // A lead that was not interrupted may have events queued before the stop: look once.
    leadWake.wake().catch((error: unknown) => {
      logger.log('error', 'lead wake failed', errorFields(error));
    });
  }
  logger.log('info', 'managed agents', { enabled: controlService.enabled });
  const requestPoll = () => {
    void scheduler.pollNow();
  };
  const hookState = { receivedAny: false };
  const token = await ensureHookToken(config.hookTokenPath);

  const services = createServices({
    db,
    repos,
    queries,
    adapters,
    now,
    thresholds: config.statusThresholds,
    mode: config.mode,
    version: packageVersion(),
    hookReceiverUrl: `http://${config.host}:${options.port ?? config.port}/api/hooks/claude-code`,
    hookState,
    claudeDir: config.claudeDir,
    ingestionStats: () => ({ pipeline: pipeline.counters(), scheduler: scheduler.stats() }),
    normalizeRoot:
      options.normalizeRoot ??
      (config.mode === 'demo' ? (p) => Promise.resolve(p) : normalizeLiveRoot),
    publish: (n) => notifier.publish(n),
    requestPoll,
    isManagedPath: (cwd) => controlService.isManagedPath(cwd),
    managedProviders: () => controlService.providerAvailability(),
    // A folder change waits for runs and checks, like removal does (ADR-0036); they work in
    // worktrees of the repository at the old folder. Closures: `checks` and `assistant` come later.
    rootChangeBlocker: (projectId) =>
      controlService.activeRuns(projectId).length > 0
        ? 'active-runs'
        : checks.projectBusy(projectId)
          ? 'checks-running'
          : undefined,
    onRootChanged: (projectId) => {
      // Builds and an open chat still read the old folder; both are dropped (a chat ends, as in removal).
      codeMap.forget(projectId);
      try {
        assistant.end(projectId);
      } catch (error) {
        // No open chat is the usual case (404); anything else is logged, never blocking.
        if (!(error instanceof HttpError && error.status === 404)) {
          logger.log('warn', 'assistant not ended after a folder change', errorFields(error));
        }
      }
    },
  });
  // Phase 4 board: one shared check runner for the whole server (ADR-0017: one check at a time).
  // ADR-0041: one Docker client for the runner and the harness status.
  const docker = createDockerClient({ logger });
  const executionOf = (projectId: string) =>
    workspaceRepos.projectExecution.get(projectId).settings;
  // ADR-0045: when each dependency cache volume was last used; kept beside the database, not in it.
  const depCacheUse = createDepCacheUse({
    file: join(config.dataDir, 'dep-cache-use.json'),
    now,
    logger,
  });
  const projectHarness = createProjectHarness({
    repos,
    workspace: workspaceRepos,
    now,
    logger,
    docker,
    execution: executionOf,
  });
  const checkRunner =
    options.checkRunner ??
    createCheckRunner({
      logger,
      now,
      docker,
      execution: executionOf,
      depCacheUse,
    });
  const mainChecks = createMainChecks({
    dataDir: config.dataDir,
    runner: checkRunner,
    git,
    now,
    logger,
  });
  const checks = createCheckService({
    repos,
    workspace: workspaceRepos,
    reviewLoop: createReviewLoopRepositories(db, { now }),
    harnessRepos: createHarnessRepositories(db, { now }),
    checkouts: workspaceManager,
    control: controlService,
    runner: checkRunner,
    mainChecks,
    harness: projectHarness,
    publish: (n) => notifier.publish(n),
    logger,
    // ADR-0043: setup and checks of a VM project never run in a folder its VM can write.
    usesVm: (projectId) => projectRootOf(projectId) !== undefined,
  });
  const board = createBoardService({
    db,
    repos,
    queries,
    projects: services.projects,
    control: controlService,
    harness: projectHarness,
    checks,
    git,
    ticketBranches: workspaceManager,
    codeHost,
    now,
    publish: (n) => notifier.publish(n),
    logger,
    ...(options.board?.legacyTicketRuns === true && { legacyTicketRuns: true }),
    ...(standingLead !== undefined && { standingLead }),
    startQueue: () => startQueueRef.current,
  });
  Object.assign(workspaceHooks, board.controlHooks());
  // ADR-0048 §1 to §3: the start queue, admitted within the machine's capacity. Only behind the
  // standing lead's dispatch switch; without it a Start makes the run at once as before.
  const startQueue =
    standingLead === undefined
      ? undefined
      : createStartQueue({
          repos: projectLeadRepos,
          probe: createHostProbe({
            dataDir: config.dataDir,
            now,
            count: (name) => controlService.countDiagnostic(name),
          }),
          backendOf: (projectId) => {
            const vm = workspaceRepos.projectVm.get(projectId);
            if (vm !== undefined) {
              return { backend: 'vm', vmMemoryBytes: vm.memoryMiB * 1024 * 1024 };
            }
            const docker = executionOf(projectId).backend === 'docker';
            return { backend: docker ? 'docker' : 'host', vmMemoryBytes: null };
          },
          setupOf: (projectId) => workspaceRepos.projectSetup.get(projectId),
          // Every open run on the machine (P5 review, finding 2): standing or not, any project.
          openTicketRuns: () =>
            orchestrationRepos.runs.listByStatus(OPEN_RUN_STATUSES).map((run) => {
              const state = controlService.peek(run.id);
              return {
                runId: run.id,
                projectId: run.projectId,
                ticketId: run.ticketId ?? null,
                status: state?.run.status ?? run.status,
                standing: orchestrationRepos.runs.getLeadMode(run.id) === 'standing',
                holdsSlot: runHoldsSlot(
                  state === undefined
                    ? { status: run.status }
                    : { status: state.run.status, hold: state.hold, agents: state.agents },
                ),
                createdAt: run.createdAt,
              };
            }),
          runStatus: (runId) => orchestrationRepos.runs.getById(runId)?.status,
          ticketOf: (ticketId) => workspaceRepos.tickets.getById(ticketId),
          startRun: (input, guard) => board.admitRun(input, guard),
          replayResume: createResumeReplay({
            decidePlan: (ticketId, planId, body) => board.decidePlan(ticketId, planId, body),
            decidePlanOption: (ticketId, body) => board.decidePlanOption(ticketId, body),
            reviewAction: (runId, body) => controlService.reviewAction(runId, body),
            continueRun: (runId) => controlService.continueRun(runId),
          }),
          count: (name) => controlService.countDiagnostic(name),
          serves: (projectId) => standingLead.serves(projectId),
          onRecorded: () => void wakeLead.current(),
          onChanged: (projectId) =>
            notifier.publish({
              kind: 'tickets-changed',
              lastEventId: repos.events.maxId() ?? 0,
              sessionIds: [],
              projectIds: [projectId],
            }),
          now,
          logger,
        });
  startQueueRef.current = startQueue;
  if (startQueue !== undefined) {
    // ADR-0044 §6: after a restart a queue admits nothing until the owner continues.
    startQueue.recover();
    const wakeTurns = wakeLead.current;
    wakeLead.current = () => Promise.all([wakeTurns(), startQueue.poke()]).then(() => undefined);
    void startQueue.poke();
  }

  // ADR-0048 §5: GitHub issues as a ticket source (reads through the owner's `gh`; no timer here).
  const issues = createProjectIssues({
    codeHost,
    projectRootOf: (projectId) => repos.projects.getById(projectId)?.rootPath,
    tickets: {
      create: (projectId, body) => board.createTicket(projectId, body),
      find: (ticketId) => workspaceRepos.tickets.getById(ticketId),
    },
    sources: workspaceRepos.ticketSources,
    logger,
  });
  const workflow = createWorkflowService({
    db,
    repos,
    setupFor: (projectId) => board.getSetup(projectId),
    now,
    publish: (n) => notifier.publish(n),
  });
  // ADR-0044 (proposed): the standing lead's stored state, for VM projects only (so never in demo
  // mode). It stores and shows; nothing schedules or launches a lead session yet.
  const projectLead =
    projectVm === undefined
      ? undefined
      : createProjectLeadStore({
          repos: projectLeadRepos,
          dispatch: () => leadDispatch,
          onRecorded: () => void wakeLead.current(),
          workingTicketOf: (projectId) => board.standingTicketOf(projectId),
          usageOf: createTurnUsage({ sessions: repos.sessions, queries }),
          // A turn that is running when the owner switches the lead off ends at once, so its
          // session stops and the project is no longer in use.
          onSwitchedOff: (projectId) => {
            leadWake?.interruptProject(projectId, 'lead-off');
          },
          // The reserved slot appears or goes with the switch.
          onSwitch: () => {
            sessions.poke();
            void leadWake?.wake();
          },
          vm: workspaceRepos.projectVm,
          projects: repos.projects,
          workflowOf: (projectId) => workflow.effective(projectId),
          // ADR-0046 step B: "Use a lead-ready template" stores a supported graph, never mid-run.
          applyGraph: (projectId, graph) => workflow.putGraph(projectId, { graph }),
          hasOpenRun: (projectId) => controlService.activeRuns(projectId).length > 0,
          logger,
        });
  // Project skills (ADR-0018): "used by" and the delete guard follow the project's workflow graph
  // (ADR-0023), or its version 1 workflow when it has no graph yet.
  const skills = createSkillsService({
    git,
    now,
    logger,
    workflowOf: (projectId) => workflow.effective(projectId),
  });
  // Agent files (ADR-0018 amendment): a file a node uses can't be deleted either.
  const agents = createAgentsService({
    git,
    logger,
    workflowOf: (projectId) => workflow.effective(projectId),
  });

  // ADR-0047 (ADR-0035 folded in): the project lead's chat, a read-only session per project, in
  // memory only; its notes go through the lead's repositories.
  const assistant = createLeadChatService({
    sessions,
    attachmentsDir: join(config.dataDir, 'lead-chat'),
    lead: projectLeadRepos,
    // ADR-0047 §4, §5: the chat's board tools. An Approve is a plain Start while the standing lead
    // does not serve the project, and a start request while it does. `serves` is the board's own
    // test (on, dispatch on, a VM, no flow issues), so an Approve never queues what no lead admits.
    playbooksOf: (projectId) => redesignRepos.playbooks.list(projectId),
    leadActive: (projectId) => standingLead?.serves(projectId) === true,
    // ADR-0048 §1: the start queue's request (origin `chat`, the column the ticket came from).
    queueStart: (projectId, ticketId) => {
      const queue = startQueueRef.current;
      const ticket = workspaceRepos.tickets.getById(ticketId);
      if (queue === undefined || ticket === undefined || ticket.projectId !== projectId) {
        throw new HttpError(409, 'start_queue_unavailable', 'The start queue is not available.');
      }
      return queue.queueNow(ticket, {}, 'chat');
    },
    capacityWords: (projectId) => startQueueRef.current?.capacityWords(projectId) ?? null,
    adapters: managedAdapters,
    checkProvider: (provider) => controlService.checkProvider(provider),
    projectOf: (projectId) => repos.projects.getById(projectId),
    board,
    workflowOf: (projectId) => workflow.effective(projectId),
    skills,
    agents,
    ...(config.codeMap === 'on' && { codeMap }),
    // CX-3b: the same deny-read list as the run's agents (the home secrets, the data folder,
    // Claude's and Codex's config).
    denyRead: () =>
      fullAutoDenyRead({
        homeDir: config.homeDir,
        dataDir: config.dataDir,
        claudeDir: config.claudeDir,
        codexHome: config.codexHome,
      }),
    ingestManaged: (events) => {
      pipeline.ingestEvents(events);
    },
    // ADR-0043: a chat of a project with a VM runs in it, in a read checkout of the project's
    // HEAD inside its VM folder.
    ...(vmRuntime !== undefined && {
      vm: {
        runtime: vmRuntime,
        checkout: async (project: { id: string; rootPath: string }) => {
          const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
            cwd: project.rootPath,
          });
          const checkout = await workspaceManager.assistantCheckout({
            projectId: project.id,
            projectRoot: project.rootPath,
            commit: head.stdout.trim(),
          });
          return { cwd: checkout.cwd };
        },
        dropCheckout: (project: { id: string; rootPath: string }) =>
          workspaceManager.dropReadCheckout({
            projectId: project.id,
            projectRoot: project.rootPath,
            runId: 'assistant',
          }),
      },
    }),
    now,
    logger,
  });
  assistantRef.current = assistant;

  // ADR-0036: removing a project from ACP (its records and ACP's own folders, never the repo).
  const removal = createProjectRemovalService({
    db,
    repos,
    control: controlService,
    checks,
    assistant,
    codeMap,
    ...(projectVm !== undefined && { projectVm }),
    depCache: {
      // A setting that cannot be read may still have had volumes: ask Docker.
      mayHaveVolumes: (projectId) => {
        try {
          return executionOf(projectId).backend === 'docker' || depCacheUse.hasProject(projectId);
        } catch {
          return true;
        }
      },
      removeForProject: async (projectId) => {
        const result = await docker.removeDepVolumes(projectId);
        depCacheUse.forget(result.removed);
      },
    },
    dataDir: config.dataDir,
    logger,
    publish: (n) => notifier.publish(n),
  });
  const projectRemoval: typeof removal = {
    preview: (projectId) => removal.preview(projectId),
    // A removed project's lead no longer holds a slot back.
    remove: async (projectId) => {
      try {
        const result = await removal.remove(projectId);
        // The project's lead rows went with it; nothing of its turn stays in memory.
        leadWake?.forgetProject(projectId);
        return result;
      } finally {
        sessions.poke();
      }
    },
  };

  // ADR-0043 §7 (proposed): the saved policy, and its apply to a project VM (an enforcer only where
  // the VM service is: demo mode stores the policy and has no VM to hold to it).
  const projectPolicy = createProjectPolicyService({
    repo: workspaceRepos.projectPolicy,
    applyState: workspaceRepos.projectPolicyApply,
    projectExists: (projectId) => repos.projects.getById(projectId) !== undefined,
    hasVm: (projectId) => workspaceRepos.projectVm.get(projectId) !== undefined,
    runActive: (projectId) => controlService.vmInUse(projectId) || assistant.vmInUse(projectId),
    ...(policyEnforcer !== undefined && { globalMode: () => policyEnforcer.mode() }),
    ...(projectVm !== undefined && {
      applyNow: (projectId) => projectVm.applyPolicy(projectId),
      serialize: (_projectId, run) => projectVm.underLock(run),
    }),
    logger,
  });

  const app = createApp({
    config,
    logger,
    services,
    stream: { repos, notifier },
    hooks: {
      token,
      adapter: adapters.find((a) => a.provider === 'claude-code'),
      pipeline,
      hookState,
      requestPoll,
      logger,
      now,
    },
    control: controlService,
    board,
    issues,
    workflow,
    tokens: createTokensService({ db }),
    codeMap,
    skills: { skills, projectOf: (projectId) => repos.projects.getById(projectId) },
    agents: { agents, projectOf: (projectId) => repos.projects.getById(projectId) },
    ...(controlService.enabled && { assistant }),
    projectRemoval,
    ...(projectVm !== undefined && { projectVm }),
    ...(projectLead !== undefined && { projectLead }),
    ...(startQueue !== undefined && {
      startQueue: {
        queue: startQueue,
        projectExists: (projectId: string) => repos.projects.getById(projectId) !== undefined,
      },
    }),
    projectPolicy,
    ...(options.staticDir !== undefined && { staticDir: options.staticDir }),
  });
  await controlService.start();
  try {
    // Temporary main-branch checkouts a crash left behind (P4-C handoff).
    const removed = await mainChecks.cleanupOrphans();
    logger.log('info', 'orphan check checkouts cleaned', { removed });
  } catch (error) {
    logger.log('warn', 'orphan check checkout cleanup failed', errorFields(error));
  }
  // ADR-0041 §6: check containers a crash left behind. Only when a project runs its checks in
  // Docker, so a server whose projects all run on the host never starts `docker`.
  if (workspaceRepos.projectExecution.listDockerProjectIds().length > 0) {
    try {
      const projectIds = new Set(repos.projects.list().map((p) => p.id));
      const { removed } = await checkRunner.sweep(projectIds);
      logger.log('info', 'leftover check containers removed', { removed });
    } catch (error) {
      logger.log('warn', 'check container sweep failed', errorFields(error));
    }
  }

  let server: Server;
  try {
    server = await new Promise<Server>((resolve, reject) => {
      const s = app.listen(options.port ?? config.port, config.host, () => resolve(s));
      s.once('error', reject);
    });
  } catch (error) {
    assistant.close();
    await assistant.idle();
    await checks.close();
    await controlService.close();
    db.close();
    throw error;
  }
  scheduler.start();
  if (projectVm !== undefined) {
    // ADR-0043 §5: project VMs a crash or a failed removal left behind. Not awaited: sbx may be slow.
    projectVm.reconcile().catch((error: unknown) => {
      logger.log('warn', 'project vm reconcile failed', errorFields(error));
    });
  }
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : config.port;
  logger.log('info', 'server listening', { host: config.host, port, mode: config.mode });

  return {
    port,
    managed: controlService.enabled,
    async close() {
      // Stop accepting requests first so no hook can request a poll while the scheduler drains.
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await scheduler.stop();
      // A running check is stopped; agents are aborted without recording anything, and the next
      // start marks them NEEDS_REVIEW.
      // ADR-0035: the assistant's chats end with the app; nothing about them remains.
      assistant.close();
      // ADR-0043: a chat's agent in its VM is stopped before the app is gone.
      await assistant.idle();
      await checks.close();
      // ADR-0044: lead sessions stop without a database write; a restart recovers their turns.
      await leadWake?.close();
      startQueue?.close();
      await controlService.close();
      db.close();
    },
  };
}
