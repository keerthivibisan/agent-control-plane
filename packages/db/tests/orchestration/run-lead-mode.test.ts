// Synthetic data only (ADR-0044 §6, migration 0025): who leads a run.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createOrchestrationRepositories,
  createRepositories,
  DEFAULT_MIGRATIONS_DIR,
  loadMigrations,
  openDatabase,
} from '../../src/index.js';
import { tempDir, thrown } from '../helpers.js';

function runIn(db: ReturnType<typeof openDatabase>) {
  const projectId = createRepositories(db).projects.insert({ name: 'p', rootPath: '/p' }).id;
  const orch = createOrchestrationRepositories(db);
  const run = orch.runs.insert({
    projectId,
    title: 'Synthetic run',
    budget: { maxTokensPerAgent: 1000, softCostUsdPerRun: null },
  });
  return { orch, run };
}

describe('migration 0025 (ADR-0044 §6)', () => {
  it('ships as 0025_run_lead_mode and upgrades a 0023 database in place', () => {
    expect(loadMigrations(DEFAULT_MIGRATIONS_DIR).find((m) => m.version === 25)).toMatchObject({
      name: 'run_lead_mode',
    });
    const dir = join(tempDir(), 'upto-23');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 23)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const path = join(tempDir(), 'old.sqlite');
    const old = openDatabase(path, { migrationsDir: dir });
    const { run } = runIn(old);
    old.close();
    const migrated = openDatabase(path);
    try {
      const orch = createOrchestrationRepositories(migrated);
      // A run stored before 0025 had its own lead: never read as standing.
      expect(orch.runs.getLeadMode(run.id)).toBeNull();
    } finally {
      migrated.close();
    }
  });

  it('records the mode once, and a run never changes mode', () => {
    const db = openDatabase(join(tempDir(), 'mode.sqlite'));
    try {
      const { orch, run } = runIn(db);
      expect(orch.runs.getLeadMode(run.id)).toBeNull();
      expect(orch.runs.getLeadMode('no-such-run')).toBeUndefined();
      expect(orch.runs.setLeadMode(run.id, 'standing')).toBe(true);
      expect(orch.runs.getLeadMode(run.id)).toBe('standing');
      // Kept: a second write, of either word, changes nothing.
      expect(orch.runs.setLeadMode(run.id, 'run')).toBe(false);
      expect(orch.runs.setLeadMode(run.id, 'standing')).toBe(false);
      expect(orch.runs.getLeadMode(run.id)).toBe('standing');
      expect(orch.runs.setLeadMode('no-such-run', 'standing')).toBe(false);
      expect(thrown(() => orch.runs.setLeadMode(run.id, 'cloud' as never))).toMatchObject({
        code: 'invalid_input',
      });
      // The database itself refuses a change and a word it does not know.
      const c = db.connection;
      expect(() => c.prepare("UPDATE orchestration_runs SET lead_mode = 'run'").run()).toThrow(
        /keeps its lead mode/,
      );
      expect(() => c.prepare('UPDATE orchestration_runs SET lead_mode = NULL').run()).toThrow(
        /keeps its lead mode/,
      );
      expect(() => c.prepare("UPDATE orchestration_runs SET lead_mode = 'cloud'").run()).toThrow();
      expect(orch.runs.getLeadMode(run.id)).toBe('standing');
    } finally {
      db.close();
    }
  });
});
