// Synthetic data only (ADR-0043, migration 0020): where an agent run started.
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

describe('migration 0020 (ADR-0043)', () => {
  it('ships as 0020_agent_runs_in and upgrades a 0018 database in place', () => {
    expect(loadMigrations(DEFAULT_MIGRATIONS_DIR).find((m) => m.version === 20)).toMatchObject({
      name: 'agent_runs_in',
    });
    const dir = join(tempDir(), 'upto-18');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 18)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const path = join(tempDir(), 'old.sqlite');
    const old = openDatabase(path, { migrationsDir: dir });
    const projectId = createRepositories(old).projects.insert({ name: 'p', rootPath: '/p' }).id;
    const orchOld = createOrchestrationRepositories(old);
    const run = orchOld.runs.insert({
      projectId,
      title: 'Synthetic run',
      budget: { maxTokensPerAgent: 1000, softCostUsdPerRun: null },
    });
    const lead = orchOld.agentRuns.insert({
      runId: run.id,
      kind: 'lead',
      parentAgentRunId: null,
      role: 'Lead',
      task: null,
    });
    // Before 0020 nobody knows where it ran, and storing a placement is refused, not lost.
    expect(lead.runsIn).toBeNull();
    expect(thrown(() => orchOld.agentRuns.setRunsIn(lead.id, 'host'))).toMatchObject({
      code: 'invalid_input',
    });
    old.close();
    const migrated = openDatabase(path);
    try {
      const orch = createOrchestrationRepositories(migrated);
      // An agent stored before 0020 stays unknown: never read as `host`.
      expect(orch.agentRuns.getById(lead.id)?.runsIn).toBeNull();
      expect(orch.agentRuns.setRunsIn(lead.id, 'vm')?.runsIn).toBe('vm');
      // The column refuses any other word.
      expect(() =>
        migrated.connection.prepare("UPDATE agent_runs SET runs_in = 'cloud'").run(),
      ).toThrow();
    } finally {
      migrated.close();
    }
  });
});
