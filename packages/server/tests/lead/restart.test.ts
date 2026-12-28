// Scripted fake adapter, temp data folder: never sbx, claude or the Agent SDK. Synthetic ids only.
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOrchestrationRepositories,
  createProjectLeadRepositories,
  createRepositories,
  createWorkspaceRepositories,
  openDatabase,
} from '@acp/db';
import { startServer, type RunningServer } from '../../src/bootstrap.js';
import { loadConfig } from '../../src/config.js';
import { silentLogger } from '../../src/logger.js';
import { createGitRunner } from '../../src/workspace/index.js';
import { createFakeManagedAdapter } from '../control/fake-adapter.js';
import { GIT_TEST_ENV, tempDir } from '../workspace/helpers.js';

/*
 * ADR-0044 §6, §8 step 4 through `startServer`: after a restart no lead session survives. With the
 * dispatch flag on, a turn that was running becomes `interrupted` and its lead waits for Continue;
 * with the flag off (the default) nothing about the lead is touched.
 */

const open: RunningServer[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

/** A data folder whose database has a lead with a turn that was running when the app stopped. */
function seed(options: { turn?: boolean } = {}) {
  const dataDir = tempDir('acp-lead-restart-');
  const claudeDir = tempDir('acp-lead-restart-claude-');
  const config = loadConfig({
    ACP_MODE: 'live',
    ACP_DATA_DIR: dataDir,
    ACP_PORT: '7742',
    ACP_CLAUDE_DIR: claudeDir,
    ACP_POLL_INTERVAL_MS: '1000',
  });
  const db = openDatabase(config.databasePath);
  const project = createRepositories(db).projects.insert({
    name: 'web',
    rootPath: '/home/user/web',
  });
  const ws = createWorkspaceRepositories(db);
  ws.projectSetup.upsert({
    projectId: project.id,
    projectKey: 'WEB',
    planFirst: true,
    maxConcurrentHelpers: 3,
    maxDepth: 1,
    defaultBudgetTokensPerAgent: 500_000,
    model: null,
    allowlist: { editInOwnWorktree: false, runHarnessChecks: true },
    contextFiles: ['CLAUDE.md'],
  });
  const orch = createOrchestrationRepositories(db);
  const ticket = ws.tickets.insert({ projectId: project.id, title: 'Dark mode' });
  const run = orch.runs.insert({
    projectId: project.id,
    ticketId: ticket.id,
    title: 'Dark mode',
    budget: { maxTokensPerAgent: 500_000, softCostUsdPerRun: null },
    status: 'PLANNING',
  });
  const agent = orch.agentRuns.insert({
    runId: run.id,
    kind: 'lead',
    parentAgentRunId: null,
    role: 'Lead',
    task: null,
  });
  const lead = createProjectLeadRepositories(db);
  const record = lead.leads.setEnabled(project.id, true);
  lead.events.record(record.id, {
    runId: run.id,
    ticketId: ticket.id,
    kind: 'run_started',
    sourceKey: `run:${run.id}:started`,
  });
  let turnId = '';
  if (options.turn ?? true) {
    const claim = lead.turns.claim(record.id, run.id);
    if (!claim.ok) throw new Error('the seed turn was not claimed');
    lead.turns.markRunning(claim.turn.id, agent.id);
    turnId = claim.turn.id;
  }
  db.close();
  return { config, leadId: record.id, turnId, projectId: project.id };
}

async function boot(config: ReturnType<typeof loadConfig>, leadDispatch: boolean) {
  const server = await startServer({
    config,
    port: 0,
    logger: silentLogger,
    managedAdapter: createFakeManagedAdapter().adapter,
    git: createGitRunner({ env: GIT_TEST_ENV }),
    ...(leadDispatch && { leadDispatch: true }),
  });
  open.push(server);
  return server;
}

function inspect(config: ReturnType<typeof loadConfig>, leadId: string, projectId: string) {
  const db = openDatabase(config.databasePath);
  try {
    const lead = createProjectLeadRepositories(db);
    return {
      turn: lead.turns.latest(leadId),
      needsContinue: lead.leads.get(projectId)?.needsContinue,
      events: lead.events.counts(leadId),
    };
  } finally {
    db.close();
  }
}

describe('a restart with the standing lead', () => {
  it('interrupts the running turn, requeues its events and waits for Continue (dispatch on)', async () => {
    const s = seed();
    const server = await boot(s.config, true);
    await server.close();
    open.splice(0);
    const after = inspect(s.config, s.leadId, s.projectId);
    expect(after.turn).toMatchObject({
      id: s.turnId,
      state: 'interrupted',
      interruptReason: 'restart',
    });
    expect(after.needsContinue).toBe(true);
    // Nothing woke: the event is queued, not claimed again, until the owner continues.
    expect(after.events).toEqual({ queued: 1, claimed: 0, blocked: 0 });
  });

  it('looks once at events queued before the stop, without waiting for another poke', async () => {
    // A lead that was not interrupted, with an event nobody claimed before the app stopped.
    const s = seed({ turn: false });
    await boot(s.config, true);
    let turn: ReturnType<typeof inspect>['turn'];
    const until = Date.now() + 10_000;
    while (turn === undefined && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      turn = inspect(s.config, s.leadId, s.projectId).turn;
    }
    // Refused for want of a VM, each try is quick: the first turn is enough to show it woke.
    expect(turn?.generation).toBeGreaterThanOrEqual(1);
    expect(inspect(s.config, s.leadId, s.projectId).needsContinue).toBe(false);
  });

  it('touches nothing about the lead while dispatch is off (the default)', async () => {
    const s = seed();
    const server = await boot(s.config, false);
    await server.close();
    open.splice(0);
    const after = inspect(s.config, s.leadId, s.projectId);
    expect(after.turn).toMatchObject({ id: s.turnId, state: 'running' });
    expect(after.needsContinue).toBe(false);
    expect(after.events).toEqual({ queued: 0, claimed: 1, blocked: 0 });
  });
});
