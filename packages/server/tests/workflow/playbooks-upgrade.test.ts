// Upgrading a 0.5.0 data folder (migrations up to 0025) to the playbook library (0026): a stored
// graph becomes the default playbook at start-up, a version 1 workflow does not, and
// project_workflow is not written. Temp data folders only, synthetic data (ADR-0046 §11).
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  defaultProjectWorkflow,
  migrateWorkflowV2,
  workflowTemplate,
  workflowTemplateV3,
} from '@acp/core';
import {
  DEFAULT_MIGRATIONS_DIR,
  createRedesignRepositories,
  createRepositories,
  openDatabase,
} from '@acp/db';
import { startServer } from '../../src/bootstrap.js';
import { loadConfig } from '../../src/config.js';
import type { LogFields, Logger } from '../../src/logger.js';
import { tempDir } from '../helpers.js';

const NOW = new Date('2026-12-28T10:00:00.000Z');

function upTo0025(): string {
  const dir = join(tempDir(), 'migrations');
  mkdirSync(dir);
  for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
    const m = /^(\d{4})_/.exec(f);
    if (m !== null && Number(m[1]) <= 25)
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
  }
  return dir;
}

describe('upgrading to the playbook library', { timeout: 60_000 }, () => {
  it('materialises stored graphs only, leaves project_workflow as it was, and is the same on the next start', async () => {
    const dataDir = tempDir();
    const config = loadConfig({
      ACP_MODE: 'live',
      ACP_DATA_DIR: dataDir,
      ACP_POLL_INTERVAL_MS: '60000',
    });
    const loop = workflowTemplateV3('reviewer-helper-loop');
    const v2 = workflowTemplate('lead-only');
    const old = openDatabase(config.databasePath, { migrationsDir: upTo0025() });
    const ids = { v3: '', v2: '', v1: '', none: '' };
    try {
      const repos = createRepositories(old);
      const redesign = createRedesignRepositories(old, { now: () => NOW });
      ids.v3 = repos.projects.insert({ name: 'three', rootPath: '/home/user/three' }).id;
      ids.v2 = repos.projects.insert({ name: 'two', rootPath: '/home/user/two' }).id;
      ids.v1 = repos.projects.insert({ name: 'one', rootPath: '/home/user/one' }).id;
      ids.none = repos.projects.insert({ name: 'none', rootPath: '/home/user/none' }).id;
      redesign.workflow.putGraph(ids.v3, loop);
      old.connection
        .prepare('INSERT INTO project_workflow (project_id, workflow, updated_at) VALUES (?, ?, ?)')
        .run(ids.v2, JSON.stringify({ version: 2, graph: v2 }), '2026-11-01T00:00:00.000Z');
      redesign.workflow.put({
        projectId: ids.v1,
        plannerMode: 'lead',
        stages: defaultProjectWorkflow(ids.v1, NOW.toISOString()).stages,
      });
    } finally {
      old.close();
    }
    const rows = (path: string) => {
      const db = openDatabase(path, { migrate: false });
      try {
        return db.connection.prepare('SELECT * FROM project_workflow ORDER BY project_id').all();
      } finally {
        db.close();
      }
    };
    const before = rows(config.databasePath);

    const lines: { message: string; fields: LogFields }[] = [];
    const logger: Logger = { log: (_l, message, fields = {}) => lines.push({ message, fields }) };
    for (let start = 0; start < 2; start += 1) {
      const server = await startServer({ config, logger, port: 0, now: () => NOW });
      await server.close();
    }

    const db = openDatabase(config.databasePath);
    try {
      const playbooks = createRedesignRepositories(db, { now: () => NOW }).playbooks;
      expect(playbooks.getDefault(ids.v3)).toMatchObject({
        name: 'Default workflow',
        graph: loop,
        ticketTypes: [],
        selectableByLead: false,
      });
      expect(playbooks.getDefault(ids.v2)?.graph).toEqual(migrateWorkflowV2(v2));
      expect(playbooks.count(ids.v1)).toBe(0);
      expect(playbooks.count(ids.none)).toBe(0);
      expect(playbooks.count(ids.v3)).toBe(1);
    } finally {
      db.close();
    }
    // Written or deleted by nobody: the 0.5.0 rows are byte-equal.
    expect(rows(config.databasePath)).toEqual(before);
    // One line, the first start; counts only.
    expect(lines.filter((l) => l.message === 'default playbooks materialised')).toEqual([
      { message: 'default playbooks materialised', fields: { made: 2, failed: 0 } },
    ]);
  });
});
