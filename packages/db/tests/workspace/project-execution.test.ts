// Synthetic data only: ids, paths and image names are fake (ADR-0041 D1, migration 0017).
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_EXECUTION_LIMITS, type ExecutionSettings } from '@acp/core';
import {
  createWorkspaceRepositories,
  DEFAULT_MIGRATIONS_DIR,
  loadMigrations,
  openDatabase,
} from '../../src/index.js';
import { tempDir, thrown } from '../helpers.js';
import { count, setupWorkspace } from './setup.js';

const DOCKER: ExecutionSettings = {
  backend: 'docker',
  image: 'ghcr.io/acme/acp-sandbox:1.2',
  limits: DEFAULT_EXECUTION_LIMITS,
  network: 'none',
};

describe('project execution repository (ADR-0041 D1)', () => {
  it('reads the host backend for a project with nothing stored', () => {
    const store = setupWorkspace();
    expect(store.ws.projectExecution.get(store.projectId)).toEqual({
      projectId: store.projectId,
      settings: { backend: 'host' },
      updatedAt: null,
    });
    expect(count(store.db, 'project_execution')).toBe(0);
  });

  it('stores, replaces and reads back a docker setting', () => {
    const store = setupWorkspace();
    const saved = store.ws.projectExecution.upsert(store.projectId, DOCKER);
    expect(saved).toMatchObject({ projectId: store.projectId, settings: DOCKER });
    expect(saved.updatedAt).toMatch(/Z$/);
    expect(store.ws.projectExecution.get(store.projectId)).toEqual(saved);

    const back = store.ws.projectExecution.upsert(store.projectId, { backend: 'host' });
    expect(back.settings).toEqual({ backend: 'host' });
    expect(count(store.db, 'project_execution')).toBe(1);
  });

  it('keeps the dependency cache switch (ADR-0045) in the same JSON, with no migration', () => {
    const store = setupWorkspace();
    store.ws.projectExecution.upsert(store.projectId, DOCKER);
    // A setting stored before the switch has none: the cache is on for it.
    expect(store.ws.projectExecution.get(store.projectId).settings).not.toHaveProperty('cacheDeps');
    store.ws.projectExecution.upsert(store.projectId, { ...DOCKER, cacheDeps: false });
    expect(store.ws.projectExecution.get(store.projectId).settings).toEqual({
      ...DOCKER,
      cacheDeps: false,
    });
    expect(store.ws.projectExecution.listDockerProjectIds()).toEqual([store.projectId]);
    expect(
      thrown(() =>
        store.ws.projectExecution.upsert(store.projectId, {
          ...DOCKER,
          cacheDeps: 'yes',
        } as unknown as ExecutionSettings),
      ),
    ).toMatchObject({ code: 'invalid_input' });
  });

  it('refuses a setting core refuses, and an unknown project', () => {
    const store = setupWorkspace();
    for (const bad of [
      { ...DOCKER, image: '--privileged' },
      { ...DOCKER, image: 'alpine;id' },
      { ...DOCKER, limits: { ...DEFAULT_EXECUTION_LIMITS, pids: 1 } },
      { backend: 'podman' },
    ]) {
      expect(
        thrown(() => store.ws.projectExecution.upsert(store.projectId, bad as ExecutionSettings)),
      ).toMatchObject({ code: 'invalid_input' });
    }
    expect(thrown(() => store.ws.projectExecution.upsert('no-such-project', DOCKER))).toMatchObject(
      { code: 'not_found' },
    );
    expect(count(store.db, 'project_execution')).toBe(0);
  });

  it('keeps the backend column equal to the JSON, and fails loudly on a corrupt row', () => {
    const store = setupWorkspace();
    const c = store.db.connection;
    const insert = c.prepare(
      `INSERT INTO project_execution (project_id, backend, settings, updated_at)
       VALUES (?, ?, ?, '2026-12-19T10:00:00.000Z')`,
    );
    // The CHECK refuses a column that disagrees with the JSON.
    expect(() => insert.run(store.projectId, 'host', JSON.stringify(DOCKER))).toThrow();
    // A row SQL accepts but Zod refuses is reported, never read as a setting.
    insert.run(store.projectId, 'docker', JSON.stringify({ ...DOCKER, image: '-v/:/x' }));
    expect(thrown(() => store.ws.projectExecution.get(store.projectId))).toMatchObject({
      name: 'StoredValueError',
    });
  });

  it('lists only the projects whose backend is docker', () => {
    const store = setupWorkspace();
    expect(store.ws.projectExecution.listDockerProjectIds()).toEqual([]);
    const other = store.repos.projects.insert({ name: 'api', rootPath: '/home/user/api' }).id;
    store.ws.projectExecution.upsert(store.projectId, { backend: 'host' });
    store.ws.projectExecution.upsert(other, DOCKER);
    expect(store.ws.projectExecution.listDockerProjectIds()).toEqual([other]);
  });

  it('is removed with its project', () => {
    const store = setupWorkspace({ withSetup: false });
    store.ws.projectExecution.upsert(store.projectId, DOCKER);
    store.db.connection.prepare('DELETE FROM projects WHERE id = ?').run(store.projectId);
    expect(count(store.db, 'project_execution')).toBe(0);
  });
});

describe('migration 0017 (ADR-0041 D1)', () => {
  it('ships as 0017_project_execution', () => {
    const shipped = loadMigrations(DEFAULT_MIGRATIONS_DIR);
    expect(shipped.find((m) => m.version === 17)).toMatchObject({ name: 'project_execution' });
  });

  it('upgrades a 0016 database in place; its projects run on the host', () => {
    const dir = join(tempDir(), 'upto-0016');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 16)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const path = join(tempDir(), 'old16.sqlite');
    const old = openDatabase(path, { migrationsDir: dir });
    const at = '2026-12-01T09:00:00.000Z';
    old.connection
      .prepare("INSERT INTO projects VALUES ('p1', 'web', '/home/user/web', ?, ?)")
      .run(at, at);
    old.close();

    const db = openDatabase(path);
    try {
      const ws = createWorkspaceRepositories(db);
      expect(ws.projectExecution.get('p1').settings).toEqual({ backend: 'host' });
      expect(ws.projectExecution.upsert('p1', DOCKER).settings).toEqual(DOCKER);
    } finally {
      db.close();
    }
  });
});
