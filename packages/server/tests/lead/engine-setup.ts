import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import {
  createOrchestrationRepositories,
  createProjectLeadRepositories,
  createRepositories,
  createWorkspaceRepositories,
  openDatabase,
  type AcpDatabase,
  type ProjectLeadRepositories,
} from '@acp/db';
import type { LogFields, Logger } from '../../src/logger.js';

/*
 * A temp-file database with one project whose standing lead is on, and tickets with runs (the
 * foreign keys of the lead's events). Synthetic data only; never a real project or transcript.
 */

const dirs: string[] = [];
const dbs: AcpDatabase[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export interface LoggedLine {
  level: string;
  message: string;
  fields: LogFields | undefined;
}

export function collectingLogger(): { logger: Logger; lines: LoggedLine[] } {
  const lines: LoggedLine[] = [];
  return {
    lines,
    logger: { log: (level, message, fields) => lines.push({ level, message, fields }) },
  };
}

export function engineSetup(options: { enabled?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-lead-engine-'));
  dirs.push(dir);
  const db = openDatabase(join(dir, 'acp.sqlite'));
  dbs.push(db);
  const repos = createRepositories(db);
  const orch = createOrchestrationRepositories(db);
  const ws = createWorkspaceRepositories(db);
  const lead: ProjectLeadRepositories = createProjectLeadRepositories(db);
  const project = repos.projects.insert({ name: 'web', rootPath: '/home/user/web' });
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
  const record = lead.leads.setEnabled(project.id, options.enabled ?? true);

  /** A ticket with a run that follows the standing lead (`standing`) or has its own lead. */
  function ticketRun(title = 'Dark mode', standing = true) {
    const ticket = ws.tickets.insert({ projectId: project.id, title });
    const run = orch.runs.insert({
      projectId: project.id,
      ticketId: ticket.id,
      title,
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
    if (standing) orch.runs.setLeadMode(run.id, 'standing');
    return { ticket, run, agent };
  }

  /** Queues `n` events of one run. */
  function queue(work: { ticket: { id: string }; run: { id: string } }, n = 1, prefix = 'e') {
    return Array.from(
      { length: n },
      (_, i) =>
        lead.events.record(record.id, {
          runId: work.run.id,
          ticketId: work.ticket.id,
          kind: 'specialist_finished',
          sourceKey: `${prefix}:${work.run.id}:${i}`,
        }).event,
    );
  }

  return { dir, db, repos, orch, ws, lead, project, record, ticketRun, queue };
}

export type EngineSetup = ReturnType<typeof engineSetup>;
