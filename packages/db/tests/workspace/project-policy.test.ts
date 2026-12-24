// Synthetic data only: ids and hosts are fake (ADR-0043 §7, migration 0019).
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalPolicyJson, DEFAULT_PROJECT_POLICY, type ProjectPolicy } from '@acp/core';
import {
  createWorkspaceRepositories,
  DEFAULT_MIGRATIONS_DIR,
  loadMigrations,
  openDatabase,
  policySha256,
} from '../../src/index.js';
import { tempDir, thrown } from '../helpers.js';
import { count, setupWorkspace } from './setup.js';

const policy = (...hosts: string[]): ProjectPolicy => ({
  version: 1,
  egress: { allowHosts: hosts },
});

describe('project policy repository (ADR-0043 §7)', () => {
  it('has nothing for a project that never saved a policy', () => {
    const store = setupWorkspace();
    expect(store.ws.projectPolicy.get(store.projectId)).toBeUndefined();
  });

  it('saves a policy in its canonical form and reads it back', () => {
    const store = setupWorkspace();
    const saved = store.ws.projectPolicy.put(
      store.projectId,
      policy('pypi.org:443', 'a.example.org:443'),
    );
    expect(saved.policy).toEqual(policy('a.example.org:443', 'pypi.org:443'));
    expect(saved.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.sha256).toBe(policySha256(saved.policy));
    expect(saved.updatedAt).toMatch(/^2026-10-13T12:00:\d\d\.000Z$/);
    expect(store.ws.projectPolicy.get(store.projectId)).toEqual(saved);
    const raw = store.db.connection
      .prepare('SELECT policy_json, sha256 FROM project_policy WHERE project_id = ?')
      .get(store.projectId);
    expect(raw).toEqual({
      policy_json: canonicalPolicyJson(saved.policy),
      sha256: saved.sha256,
    });
  });

  it('gives two orderings of the same hosts the same hash, and other hosts another', () => {
    const store = setupWorkspace();
    const a = store.ws.projectPolicy.put(store.projectId, policy('b.example.org', 'a.example.org'));
    const b = store.ws.projectPolicy.put(store.projectId, policy('a.example.org', 'b.example.org'));
    expect(b.sha256).toBe(a.sha256);
    const c = store.ws.projectPolicy.put(store.projectId, policy('a.example.org'));
    expect(c.sha256).not.toBe(a.sha256);
  });

  it('replaces the policy: one row per project', () => {
    const store = setupWorkspace();
    const first = store.ws.projectPolicy.put(store.projectId, policy('a.example.org'));
    const second = store.ws.projectPolicy.put(store.projectId, policy('b.example.org'));
    expect(count(store.db, 'project_policy')).toBe(1);
    expect(store.ws.projectPolicy.get(store.projectId)).toEqual(second);
    expect(second.updatedAt > first.updatedAt).toBe(true);
  });

  it('keeps an empty allowlist (deny everything) distinct from no saved policy', () => {
    const store = setupWorkspace();
    const saved = store.ws.projectPolicy.put(store.projectId, policy());
    expect(saved.policy.egress.allowHosts).toEqual([]);
    expect(store.ws.projectPolicy.get(store.projectId)).toEqual(saved);
    expect(saved.sha256).not.toBe(policySha256(DEFAULT_PROJECT_POLICY));
  });

  it('refuses a policy core refuses, and an unknown project', () => {
    const store = setupWorkspace();
    const bad: unknown[] = [
      policy('https://a.example.org'),
      policy('203.0.113.7'),
      policy('a.example.org', 'a.example.org'),
      policy('**'),
      { version: 2, egress: { allowHosts: [] } },
      { version: 1, egress: { allowHosts: [], extra: 1 } },
      { version: 1 },
      null,
    ];
    for (const value of bad) {
      expect(
        thrown(() => store.ws.projectPolicy.put(store.projectId, value as ProjectPolicy)),
        JSON.stringify(value),
      ).toMatchObject({ code: 'invalid_input' });
    }
    expect(count(store.db, 'project_policy')).toBe(0);
    expect(
      thrown(() => store.ws.projectPolicy.put('no-such-project', policy('a.example.org'))),
    ).toMatchObject({ code: 'not_found' });
    expect(count(store.db, 'project_policy')).toBe(0);
  });

  it('removes the policy with its project (ON DELETE CASCADE)', () => {
    const store = setupWorkspace();
    store.ws.projectPolicy.put(store.projectId, policy('a.example.org'));
    store.db.connection.prepare('DELETE FROM projects WHERE id = ?').run(store.projectId);
    expect(count(store.db, 'project_policy')).toBe(0);
  });

  it('reports a row edited by hand instead of trusting it', () => {
    const store = setupWorkspace();
    const saved = store.ws.projectPolicy.put(store.projectId, policy('a.example.org'));
    const update = store.db.connection.prepare(
      'UPDATE project_policy SET policy_json = ?, sha256 = ? WHERE project_id = ?',
    );
    // A different host list under the old hash.
    update.run(canonicalPolicyJson(policy('evil.example.org')), saved.sha256, store.projectId);
    expect(thrown(() => store.ws.projectPolicy.get(store.projectId))).toMatchObject({
      name: 'StoredValueError',
    });
    // The right hash, but text that is not the canonical form (unsorted, spaced).
    const loose = '{"version": 1, "egress": {"allowHosts": ["a.example.org"]}}';
    update.run(loose, policySha256(policy('a.example.org')), store.projectId);
    expect(thrown(() => store.ws.projectPolicy.get(store.projectId))).toMatchObject({
      name: 'StoredValueError',
    });
    // Text that is not JSON, and text the schema refuses.
    update.run('{{', saved.sha256, store.projectId);
    expect(thrown(() => store.ws.projectPolicy.get(store.projectId))).toMatchObject({
      name: 'StoredValueError',
    });
    update.run('{"version":1,"egress":{"allowHosts":["10.0.0.1"]}}', saved.sha256, store.projectId);
    expect(thrown(() => store.ws.projectPolicy.get(store.projectId))).toMatchObject({
      name: 'StoredValueError',
    });
  });

  it('refuses a hash that is not lowercase hex in SQL', () => {
    const store = setupWorkspace();
    const insert = store.db.connection.prepare(
      'INSERT INTO project_policy (project_id, policy_json, sha256, updated_at) VALUES (?, ?, ?, ?)',
    );
    const json = canonicalPolicyJson(policy());
    expect(() => insert.run(store.projectId, json, 'A'.repeat(64), 'x')).toThrow(/constraint/i);
    expect(() => insert.run(store.projectId, json, 'a'.repeat(63), 'x')).toThrow(/constraint/i);
    expect(count(store.db, 'project_policy')).toBe(0);
  });
});

describe('migration 0019 (ADR-0043 §7)', () => {
  it('ships as 0019_project_policy', () => {
    const shipped = loadMigrations(DEFAULT_MIGRATIONS_DIR);
    expect(shipped.find((m) => m.version === 19)).toMatchObject({ name: 'project_policy' });
  });

  it('applies on a fresh database', () => {
    const db = openDatabase(join(tempDir(), 'fresh.sqlite'));
    try {
      const columns = (
        db.connection.pragma('table_info(project_policy)') as { name: string }[]
      ).map((col) => col.name);
      expect(columns).toEqual(['project_id', 'policy_json', 'sha256', 'updated_at']);
    } finally {
      db.close();
    }
  });

  it('upgrades a 0018 database in place; its projects have no saved policy', () => {
    const dir = join(tempDir(), 'upto-0018');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 18)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const path = join(tempDir(), 'old18.sqlite');
    const old = openDatabase(path, { migrationsDir: dir });
    const at = '2026-12-01T09:00:00.000Z';
    old.connection
      .prepare("INSERT INTO projects VALUES ('p1', 'web', '/home/user/web', ?, ?)")
      .run(at, at);
    old.close();

    const db = openDatabase(path);
    try {
      const ws = createWorkspaceRepositories(db);
      expect(ws.projectPolicy.get('p1')).toBeUndefined();
      const saved = ws.projectPolicy.put('p1', policy('a.example.org'));
      expect(ws.projectPolicy.get('p1')).toEqual(saved);
    } finally {
      db.close();
    }
  });
});
