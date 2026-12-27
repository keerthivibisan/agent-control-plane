// Synthetic data only: ids, names and paths are fake (ADR-0043, migration 0018).
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectVmName } from '@acp/core';
import {
  createWorkspaceRepositories,
  DEFAULT_MIGRATIONS_DIR,
  loadMigrations,
  MAX_PROJECT_VM_ERROR_LENGTH,
  openDatabase,
} from '../../src/index.js';
import { tempDir, thrown } from '../helpers.js';
import { count, setupWorkspace } from './setup.js';

function vmInput(projectId: string, over: Record<string, unknown> = {}) {
  return {
    projectId,
    name: projectVmName(projectId),
    memoryMiB: 3072,
    workspace: `/home/user/.acp/projects/${projectId}`,
    ...over,
  };
}

describe('project VM repository (ADR-0043)', () => {
  it('has nothing for a project without a VM', () => {
    const store = setupWorkspace();
    expect(store.ws.projectVm.get(store.projectId)).toBeUndefined();
    expect(store.ws.projectVm.list()).toEqual([]);
    expect(store.ws.projectVm.remove(store.projectId)).toBe(false);
    expect(store.ws.projectVm.setLastError(store.projectId, 'x')).toBeUndefined();
  });

  it('inserts a VM and reads it back', () => {
    const store = setupWorkspace();
    const saved = store.ws.projectVm.insert(vmInput(store.projectId));
    expect(saved).toMatchObject({
      projectId: store.projectId,
      name: `acp-p-${store.projectId}`,
      memoryMiB: 3072,
      workspace: `/home/user/.acp/projects/${store.projectId}`,
      lastError: null,
    });
    expect(saved.createdAt).toMatch(/Z$/);
    expect(saved.updatedAt).toBe(saved.createdAt);
    expect(store.ws.projectVm.get(store.projectId)).toEqual(saved);
  });

  it('refuses a second VM for a project, and a name already taken', () => {
    const store = setupWorkspace();
    const other = store.repos.projects.insert({ name: 'api', rootPath: '/home/user/api' }).id;
    store.ws.projectVm.insert(vmInput(store.projectId));
    expect(thrown(() => store.ws.projectVm.insert(vmInput(store.projectId)))).toMatchObject({
      code: 'conflict',
    });
    expect(
      thrown(() =>
        store.ws.projectVm.insert(vmInput(other, { name: projectVmName(store.projectId) })),
      ),
    ).toMatchObject({ code: 'conflict' });
    expect(count(store.db, 'project_vm')).toBe(1);
  });

  it('refuses an unknown project', () => {
    const store = setupWorkspace();
    expect(thrown(() => store.ws.projectVm.insert(vmInput('no-such-project')))).toMatchObject({
      code: 'not_found',
    });
    expect(count(store.db, 'project_vm')).toBe(0);
  });

  it('refuses a name, size or folder core refuses', () => {
    const store = setupWorkspace();
    const bad: Record<string, unknown>[] = [
      { name: 'acp-check-x' },
      { name: 'ACP-P-WEB' },
      { name: 'acp-p-' },
      { name: 'acp-p--x' },
      { name: 'acp-p-a b' },
      { name: 'acp-p-../x' },
      { name: `acp-p-${'a'.repeat(58)}` },
      { name: '-acp-p-x' },
      { name: 7 },
      { memoryMiB: 511 },
      { memoryMiB: 32_769 },
      { memoryMiB: 1024.5 },
      { memoryMiB: Number.NaN },
      { memoryMiB: '1024' },
      { memoryMiB: undefined },
      { workspace: 'relative/dir' },
      { workspace: '' },
      { workspace: `/${'a'.repeat(4100)}` },
    ];
    for (const over of bad) {
      expect(
        thrown(() => store.ws.projectVm.insert(vmInput(store.projectId, over))),
        JSON.stringify(over),
      ).toMatchObject({ code: 'invalid_input' });
    }
    expect(count(store.db, 'project_vm')).toBe(0);
  });

  it('accepts the size limits', () => {
    const store = setupWorkspace();
    const other = store.repos.projects.insert({ name: 'api', rootPath: '/home/user/api' }).id;
    expect(store.ws.projectVm.insert(vmInput(store.projectId, { memoryMiB: 512 })).memoryMiB).toBe(
      512,
    );
    expect(store.ws.projectVm.insert(vmInput(other, { memoryMiB: 32_768 })).memoryMiB).toBe(32_768);
  });

  it('sets, replaces and clears the last error, and moves updatedAt', () => {
    const store = setupWorkspace();
    const saved = store.ws.projectVm.insert(vmInput(store.projectId));
    const failed = store.ws.projectVm.setLastError(store.projectId, 'The VM did not start.');
    expect(failed).toMatchObject({
      lastError: 'The VM did not start.',
      createdAt: saved.createdAt,
    });
    expect(failed?.updatedAt).not.toBe(saved.updatedAt);
    expect(store.ws.projectVm.get(store.projectId)).toEqual(failed);

    expect(store.ws.projectVm.setLastError(store.projectId, 'Second failure.')?.lastError).toBe(
      'Second failure.',
    );
    expect(store.ws.projectVm.setLastError(store.projectId, null)?.lastError).toBeNull();
    expect(store.ws.projectVm.get(store.projectId)?.lastError).toBeNull();
  });

  it('keeps an error of 500 characters and refuses more, or an empty one', () => {
    const store = setupWorkspace();
    store.ws.projectVm.insert(vmInput(store.projectId));
    expect(MAX_PROJECT_VM_ERROR_LENGTH).toBe(500);
    const at500 = 'e'.repeat(500);
    expect(store.ws.projectVm.setLastError(store.projectId, at500)?.lastError).toBe(at500);
    for (const bad of ['e'.repeat(501), '', 7 as unknown as string]) {
      expect(thrown(() => store.ws.projectVm.setLastError(store.projectId, bad))).toMatchObject({
        code: 'invalid_input',
      });
    }
    expect(store.ws.projectVm.get(store.projectId)?.lastError).toBe(at500);
  });

  it('removes a VM record, once', () => {
    const store = setupWorkspace();
    store.ws.projectVm.insert(vmInput(store.projectId));
    expect(store.ws.projectVm.remove(store.projectId)).toBe(true);
    expect(store.ws.projectVm.get(store.projectId)).toBeUndefined();
    expect(store.ws.projectVm.remove(store.projectId)).toBe(false);
    // The project may get a new VM afterwards.
    expect(store.ws.projectVm.insert(vmInput(store.projectId)).projectId).toBe(store.projectId);
  });

  it('lists VMs ordered by project id', () => {
    const store = setupWorkspace();
    const a = store.repos.projects.insert({ name: 'a', rootPath: '/home/user/a' }).id;
    const b = store.repos.projects.insert({ name: 'b', rootPath: '/home/user/b' }).id;
    for (const id of [b, store.projectId, a]) store.ws.projectVm.insert(vmInput(id));
    expect(store.ws.projectVm.list().map((r) => r.projectId)).toEqual(
      [a, b, store.projectId].sort(),
    );
  });

  it('is removed with its project', () => {
    const store = setupWorkspace({ withSetup: false });
    store.ws.projectVm.insert(vmInput(store.projectId));
    store.db.connection.prepare('DELETE FROM projects WHERE id = ?').run(store.projectId);
    expect(count(store.db, 'project_vm')).toBe(0);
  });

  it('keeps SQL checks of its own, and fails loudly on a corrupt row', () => {
    const store = setupWorkspace();
    const c = store.db.connection;
    const insert = c.prepare(
      `INSERT INTO project_vm (project_id, name, memory_mib, workspace, created_at, last_error, updated_at)
       VALUES (?, ?, ?, ?, '2026-12-19T10:00:00.000Z', ?, '2026-12-19T10:00:00.000Z')`,
    );
    const p = store.projectId;
    expect(() => insert.run(p, 'other-name', 1024, '/x', null)).toThrow();
    expect(() => insert.run(p, 'acp-p-web', 511, '/x', null)).toThrow();
    expect(() => insert.run(p, 'acp-p-web', 32_769, '/x', null)).toThrow();
    expect(() => insert.run(p, 'acp-p-web', 1024, '', null)).toThrow();
    expect(() => insert.run(p, 'acp-p-web', 1024, '/x', 'e'.repeat(501))).toThrow();
    expect(count(store.db, 'project_vm')).toBe(0);
    // A row SQL accepts but Zod refuses (relative folder) is reported, never read as a record.
    insert.run(p, 'acp-p-web', 1024, 'relative', null);
    expect(thrown(() => store.ws.projectVm.get(p))).toMatchObject({ name: 'StoredValueError' });
  });
});

describe('migration 0018 (ADR-0043)', () => {
  it('ships as 0018_project_vm', () => {
    const shipped = loadMigrations(DEFAULT_MIGRATIONS_DIR);
    expect(shipped.find((m) => m.version === 18)).toMatchObject({ name: 'project_vm' });
  });

  it('applies on a fresh database', () => {
    const db = openDatabase(join(tempDir(), 'fresh.sqlite'));
    try {
      const columns = (db.connection.pragma('table_info(project_vm)') as { name: string }[]).map(
        (col) => col.name,
      );
      expect(columns).toEqual([
        'project_id',
        'name',
        'memory_mib',
        'workspace',
        'created_at',
        'last_error',
        'updated_at',
      ]);
    } finally {
      db.close();
    }
  });

  it('upgrades a 0017 database in place; its projects have no VM', () => {
    const dir = join(tempDir(), 'upto-0017');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 17)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const path = join(tempDir(), 'old17.sqlite');
    const old = openDatabase(path, { migrationsDir: dir });
    const at = '2026-12-01T09:00:00.000Z';
    old.connection
      .prepare("INSERT INTO projects VALUES ('p1', 'web', '/home/user/web', ?, ?)")
      .run(at, at);
    old.close();

    const db = openDatabase(path);
    try {
      const ws = createWorkspaceRepositories(db);
      expect(ws.projectVm.get('p1')).toBeUndefined();
      const saved = ws.projectVm.insert(vmInput('p1'));
      expect(saved).toMatchObject({ name: 'acp-p-p1', memoryMiB: 3072 });
      expect(ws.projectVm.list()).toEqual([saved]);
    } finally {
      db.close();
    }
  });
});
