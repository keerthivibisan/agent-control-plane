// Synthetic data only (ADR-0046 step D, migration 0027): lead autonomy and the decisions of a run.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RunDecision } from '@acp/core';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MIGRATIONS_DIR,
  createOrchestrationRepositories,
  createRedesignRepositories,
  createRepositories,
  createWorkspaceRepositories,
  loadMigrations,
  openDatabase,
  type DbError,
} from '../../src/index.js';
import { tempDir, thrown } from '../helpers.js';
import { setupInput, setupWorkspace } from '../workspace/setup.js';

const decision = (seq: number, extra: Partial<RunDecision> = {}): RunDecision => ({
  seq,
  kind: 'skip',
  by: 'lead',
  subject: { id: 'helpers', label: 'Helpers' },
  reason: 'A one-line change.',
  at: '2026-12-28T10:00:00.000Z',
  ...extra,
});

function runOf(store: ReturnType<typeof setupWorkspace>) {
  return store.orch.runs.insert({
    projectId: store.projectId,
    title: 'Synthetic run',
    budget: { maxTokensPerAgent: 1000, softCostUsdPerRun: null },
  });
}

describe('migration 0027_lead_autonomy', () => {
  it('upgrades a 0026 database in place: a project and a run stay strict', () => {
    expect(loadMigrations(DEFAULT_MIGRATIONS_DIR).find((m) => m.version === 27)).toMatchObject({
      name: 'lead_autonomy',
    });
    const dir = join(tempDir(), 'upto-26');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 26)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const path = join(tempDir(), 'old.sqlite');
    const old = openDatabase(path, { migrationsDir: dir });
    const projectId = createRepositories(old).projects.insert({ name: 'p', rootPath: '/p' }).id;
    // The repositories build over the old database without failing (their statements are lazy).
    expect(() => createRedesignRepositories(old)).not.toThrow();
    old.connection
      .prepare(
        "INSERT INTO project_setup (project_id, project_key, setup, updated_at) VALUES (?, 'OLD', ?, ?)",
      )
      .run(
        projectId,
        JSON.stringify({
          planFirst: true,
          maxConcurrentHelpers: 3,
          maxDepth: 1,
          defaultBudgetTokensPerAgent: 1000,
          model: null,
          allowlist: { editInOwnWorktree: false, runHarnessChecks: true },
          contextFiles: [],
        }),
        '2026-10-10T08:00:00.000Z',
      );
    const run = createOrchestrationRepositories(old).runs.insert({
      projectId,
      title: 'Old run',
      budget: { maxTokensPerAgent: 1000, softCostUsdPerRun: null },
    });
    old.close();
    const migrated = openDatabase(path);
    try {
      // An existing project has no mode in its setup: strict, the behaviour before 0027.
      const setup = createWorkspaceRepositories(migrated).projectSetup.get(projectId);
      expect(setup?.leadAutonomy).toBeUndefined();
      const column = migrated.connection
        .prepare('SELECT lead_autonomy FROM project_setup WHERE project_id = ?')
        .pluck()
        .get(projectId);
      expect(column).toBe('strict');
      expect(createOrchestrationRepositories(migrated).runs.getLeadAutonomy(run.id)).toBeNull();
    } finally {
      migrated.close();
    }
  });
});

describe("a project's lead autonomy", () => {
  it('stores guided and open in its own column and reads them back, and strict as absent', () => {
    const store = setupWorkspace();
    const input = setupInput(store.projectId);
    expect(store.ws.projectSetup.get(store.projectId)?.leadAutonomy).toBeUndefined();
    for (const mode of ['guided', 'open'] as const) {
      store.ws.projectSetup.upsert({ ...input, leadAutonomy: mode });
      expect(store.ws.projectSetup.get(store.projectId)?.leadAutonomy).toBe(mode);
      const json = store.db.connection
        .prepare('SELECT setup FROM project_setup WHERE project_id = ?')
        .pluck()
        .get(store.projectId) as string;
      // The mode lives in its column, never in the JSON.
      expect(json).not.toContain('leadAutonomy');
    }
    store.ws.projectSetup.upsert({ ...input, leadAutonomy: 'strict' });
    expect(store.ws.projectSetup.get(store.projectId)?.leadAutonomy).toBeUndefined();
    store.ws.projectSetup.upsert(input);
    expect(store.ws.projectSetup.get(store.projectId)?.leadAutonomy).toBeUndefined();
  });

  it('refuses a mode that is not strict, guided or open', () => {
    const store = setupWorkspace();
    expect(() =>
      store.ws.projectSetup.upsert({
        ...setupInput(store.projectId),
        leadAutonomy: 'anything' as never,
      }),
    ).toThrow();
  });
});

describe("a run's autonomy mode and playbook", () => {
  it('records the mode once and never changes it', () => {
    const store = setupWorkspace();
    const run = runOf(store);
    expect(store.orch.runs.getLeadAutonomy(run.id)).toBeNull();
    expect(store.orch.runs.setLeadAutonomy(run.id, 'guided')).toBe(true);
    expect(store.orch.runs.setLeadAutonomy(run.id, 'open')).toBe(false);
    expect(store.orch.runs.getLeadAutonomy(run.id)).toBe('guided');
    expect(store.orch.runs.getLeadAutonomy('nope')).toBeUndefined();
    expect(thrown(() => store.orch.runs.setLeadAutonomy(run.id, 'x' as never))).toBeInstanceOf(
      Error,
    );
  });

  it('replaces the recorded playbook when a choice changes it, where setPlaybook keeps the first', () => {
    const store = setupWorkspace();
    const run = runOf(store);
    expect(
      store.orch.runs.setPlaybook(run.id, { id: 'a', name: 'Standard', source: 'mapping' }),
    ).toBe(true);
    expect(store.orch.runs.setPlaybook(run.id, { id: 'b', name: 'Quick', source: 'lead' })).toBe(
      false,
    );
    expect(
      store.orch.runs.replacePlaybook(run.id, { id: 'b', name: 'Quick', source: 'lead' }),
    ).toBe(true);
    expect(store.orch.runs.getPlaybook(run.id)).toEqual({ id: 'b', name: 'Quick', source: 'lead' });
    expect(store.orch.runs.replacePlaybook('nope', { id: 'b', name: 'Q', source: 'lead' })).toBe(
      false,
    );
  });
});

describe('run decisions (ADR-0046 §9)', () => {
  it("lists a run's decisions in order and reads back what was written", () => {
    const store = setupWorkspace();
    const run = runOf(store);
    const d = createRedesignRepositories(store.db).runDecisions;
    expect(d.list(run.id)).toEqual([]);
    expect(d.lastSeq(run.id)).toBe(0);
    const first = decision(1, {
      kind: 'playbook',
      subject: { id: 'pb-1', label: 'Quick fix' },
    });
    const second = decision(2, {
      kind: 'hold-closed',
      by: 'app',
      subject: { id: null, label: 'timeout' },
      reason: '',
    });
    d.append(run.id, second.seq === 2 ? first : first);
    d.append(run.id, second);
    expect(d.list(run.id)).toEqual([first, second]);
    expect(d.lastSeq(run.id)).toBe(2);
  });

  it('never rewrites a decision: a number taken is a conflict', () => {
    const store = setupWorkspace();
    const run = runOf(store);
    const d = createRedesignRepositories(store.db).runDecisions;
    d.append(run.id, decision(1));
    expect((thrown(() => d.append(run.id, decision(1))) as DbError).code).toBe('conflict');
    expect(d.list(run.id)).toHaveLength(1);
  });

  it('refuses a reason over 300 characters and an unknown run', () => {
    const store = setupWorkspace();
    const run = runOf(store);
    const d = createRedesignRepositories(store.db).runDecisions;
    expect(() => d.append(run.id, decision(1, { reason: 'x'.repeat(301) }))).toThrow();
    expect((thrown(() => d.append('no-such-run', decision(1))) as DbError).code).toBe('not_found');
  });

  it('goes with the run', () => {
    const store = setupWorkspace();
    const run = runOf(store);
    const d = createRedesignRepositories(store.db).runDecisions;
    d.append(run.id, decision(1));
    store.orch.runs.remove(run.id);
    expect(d.list(run.id)).toEqual([]);
    const left = store.db.connection.prepare('SELECT COUNT(*) FROM run_decisions').pluck().get();
    expect(left).toBe(0);
  });
});
