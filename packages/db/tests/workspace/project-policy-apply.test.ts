// Synthetic data only: ids and hosts are fake (ADR-0043 §6 and §7, migration 0021).
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createOrchestrationRepositories,
  createWorkspaceRepositories,
  DEFAULT_MIGRATIONS_DIR,
  loadMigrations,
  openDatabase,
} from '../../src/index.js';
import { tempDir, thrown } from '../helpers.js';
import { BUDGET, count, setupWorkspace } from './setup.js';

const SHA = 'a'.repeat(64);
const UUID = '7af915ab-2282-4e26-9f45-c80c082c540f';

describe('policy apply state (ADR-0043 §6, migration 0021)', () => {
  it('has nothing for a project that was never applied', () => {
    const s = setupWorkspace();
    expect(s.ws.projectPolicyApply.get(s.projectId)).toBeUndefined();
    expect(s.ws.projectPolicyApply.listRules(s.projectId)).toEqual([]);
    expect(s.ws.projectPolicyApply.removeRule(s.projectId, UUID)).toBe(false);
  });

  it('records an applied hash, and a failure forgets it', () => {
    const s = setupWorkspace();
    const apply = s.ws.projectPolicyApply;
    expect(apply.setApplied(s.projectId, SHA)).toMatchObject({
      appliedSha256: SHA,
      lastError: null,
    });
    expect(apply.get(s.projectId)).toMatchObject({ appliedSha256: SHA, lastError: null });
    const failed = apply.setFailed(s.projectId, 'sbx did not answer in time.');
    expect(failed).toMatchObject({ appliedSha256: null, lastError: 'sbx did not answer in time.' });
    // Applied again: the error goes.
    expect(apply.setApplied(s.projectId, 'b'.repeat(64))).toMatchObject({
      appliedSha256: 'b'.repeat(64),
      lastError: null,
    });
    expect(count(s.db, 'project_policy_apply')).toBe(1);
  });

  it('forgets both on "not applied"', () => {
    const s = setupWorkspace();
    s.ws.projectPolicyApply.setApplied(s.projectId, SHA);
    s.ws.projectPolicyApply.setNotApplied(s.projectId);
    expect(s.ws.projectPolicyApply.get(s.projectId)).toBeUndefined();
  });

  it('refuses a hash, a sentence or a project it cannot store', () => {
    const s = setupWorkspace();
    const apply = s.ws.projectPolicyApply;
    for (const bad of ['', 'A'.repeat(64), 'a'.repeat(63), 'g'.repeat(64)]) {
      expect(
        thrown(() => apply.setApplied(s.projectId, bad)),
        bad,
      ).toMatchObject({
        code: 'invalid_input',
      });
    }
    expect(thrown(() => apply.setFailed(s.projectId, ''))).toMatchObject({ code: 'invalid_input' });
    expect(thrown(() => apply.setFailed(s.projectId, 'x'.repeat(501)))).toMatchObject({
      code: 'invalid_input',
    });
    expect(apply.setFailed(s.projectId, 'x'.repeat(500)).lastError).toHaveLength(500);
    expect(thrown(() => apply.setApplied('no-such-project', SHA))).toMatchObject({
      code: 'not_found',
    });
  });

  it('keeps the rules the app added, in order, one row per rule id', () => {
    const s = setupWorkspace();
    const apply = s.ws.projectPolicyApply;
    apply.addRule(s.projectId, { ruleId: UUID, resource: 'b.example.org:443' });
    apply.addRule(s.projectId, { ruleId: 'rule-2', resource: 'a.example.org' });
    expect(apply.listRules(s.projectId)).toEqual([
      { ruleId: UUID, resource: 'b.example.org:443' },
      { ruleId: 'rule-2', resource: 'a.example.org' },
    ]);
    expect(
      thrown(() => apply.addRule(s.projectId, { ruleId: UUID, resource: 'c.example.org' })),
    ).toMatchObject({ code: 'conflict' });
    expect(apply.removeRule(s.projectId, UUID)).toBe(true);
    expect(apply.removeRule(s.projectId, UUID)).toBe(false);
    expect(apply.listRules(s.projectId)).toEqual([{ ruleId: 'rule-2', resource: 'a.example.org' }]);
  });

  it('refuses a rule id or resource that could not have come from sbx', () => {
    const s = setupWorkspace();
    const apply = s.ws.projectPolicyApply;
    for (const ruleId of ['', '--all', 'a b', 'x'.repeat(101)]) {
      expect(
        thrown(() => apply.addRule(s.projectId, { ruleId, resource: 'a.example.org' })),
        ruleId,
      ).toMatchObject({ code: 'invalid_input' });
    }
    expect(thrown(() => apply.addRule(s.projectId, { ruleId: UUID, resource: '' }))).toMatchObject({
      code: 'invalid_input',
    });
    expect(
      thrown(() => apply.addRule('no-such-project', { ruleId: UUID, resource: 'a.example.org' })),
    ).toMatchObject({ code: 'not_found' });
    expect(count(s.db, 'project_policy_rule')).toBe(0);
  });

  it('clear forgets the state and every rule of that project only', () => {
    const s = setupWorkspace();
    const other = s.repos.projects.insert({ name: 'api', rootPath: '/home/user/api' }).id;
    const apply = s.ws.projectPolicyApply;
    for (const id of [s.projectId, other]) {
      apply.setApplied(id, SHA);
      apply.addRule(id, { ruleId: UUID, resource: 'a.example.org' });
    }
    apply.clear(s.projectId);
    expect(apply.get(s.projectId)).toBeUndefined();
    expect(apply.listRules(s.projectId)).toEqual([]);
    expect(apply.get(other)).toMatchObject({ appliedSha256: SHA });
    expect(apply.listRules(other)).toHaveLength(1);
  });

  it('goes with its project (ON DELETE CASCADE)', () => {
    const s = setupWorkspace();
    s.ws.projectPolicyApply.setApplied(s.projectId, SHA);
    s.ws.projectPolicyApply.addRule(s.projectId, { ruleId: UUID, resource: 'a.example.org' });
    s.db.connection.prepare('DELETE FROM projects WHERE id = ?').run(s.projectId);
    expect(count(s.db, 'project_policy_apply')).toBe(0);
    expect(count(s.db, 'project_policy_rule')).toBe(0);
  });

  it('reports a row that is not what the app writes', () => {
    const s = setupWorkspace();
    const put = (sha: string | null, error: string | null) =>
      s.db.connection
        .prepare(
          `INSERT OR REPLACE INTO project_policy_apply VALUES (?, ?, ?, '2026-10-13T12:00:00.000Z')`,
        )
        .run(s.projectId, sha, error);
    put(SHA, null);
    expect(s.ws.projectPolicyApply.get(s.projectId)?.appliedSha256).toBe(SHA);
    // SQL itself refuses a bad hash and an empty or over-long error.
    expect(() => put('A'.repeat(64), null)).toThrow(/constraint/i);
    expect(() => put(null, '')).toThrow(/constraint/i);
    expect(() => put(null, 'x'.repeat(501))).toThrow(/constraint/i);
  });
});

describe('run policy hash (ADR-0043 §7, migration 0021)', () => {
  function run(s: ReturnType<typeof setupWorkspace>) {
    return s.orch.runs.insert({ projectId: s.projectId, title: 'Dark mode', budget: BUDGET });
  }

  it('is null until recorded, and unknown for a missing run', () => {
    const s = setupWorkspace();
    const r = run(s);
    expect(s.orch.runs.getPolicySha256(r.id)).toBeNull();
    expect(s.orch.runs.getPolicySha256('no-such-run')).toBeUndefined();
  });

  it('is recorded once: the first hash is kept', () => {
    const s = setupWorkspace();
    const r = run(s);
    expect(s.orch.runs.setPolicySha256(r.id, SHA)).toBe(true);
    expect(s.orch.runs.setPolicySha256(r.id, 'b'.repeat(64))).toBe(false);
    expect(s.orch.runs.getPolicySha256(r.id)).toBe(SHA);
    expect(s.orch.runs.setPolicySha256('no-such-run', SHA)).toBe(false);
  });

  it('refuses anything but 64 lowercase hex characters', () => {
    const s = setupWorkspace();
    const r = run(s);
    for (const bad of ['', 'A'.repeat(64), 'a'.repeat(65), 'zz']) {
      expect(
        thrown(() => s.orch.runs.setPolicySha256(r.id, bad)),
        bad,
      ).toMatchObject({
        code: 'invalid_input',
      });
    }
    expect(s.orch.runs.getPolicySha256(r.id)).toBeNull();
  });

  it('does not change what a run reads as', () => {
    const s = setupWorkspace();
    const r = run(s);
    s.orch.runs.setPolicySha256(r.id, SHA);
    expect(s.orch.runs.getById(r.id)).toEqual(r);
  });
});

describe('migration 0021 (ADR-0043 §6, §7)', () => {
  it('ships as 0021_project_policy_apply and leaves 0020 to the VM UI branch', () => {
    const shipped = loadMigrations(DEFAULT_MIGRATIONS_DIR);
    expect(shipped.find((m) => m.version === 21)).toMatchObject({ name: 'project_policy_apply' });
  });

  it('applies on a fresh database', () => {
    const db = openDatabase(join(tempDir(), 'fresh.sqlite'));
    try {
      const names = (table: string) =>
        (db.connection.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
      expect(names('project_policy_apply')).toEqual([
        'project_id',
        'applied_sha256',
        'last_error',
        'updated_at',
      ]);
      expect(names('project_policy_rule')).toEqual(['project_id', 'rule_id', 'resource']);
      expect(names('orchestration_runs')).toContain('policy_sha256');
    } finally {
      db.close();
    }
  });

  it('upgrades a 0019 database in place; existing runs have no policy hash', () => {
    const dir = join(tempDir(), 'upto-0019');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 19)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const path = join(tempDir(), 'old19.sqlite');
    const old = openDatabase(path, { migrationsDir: dir });
    const at = '2026-12-01T09:00:00.000Z';
    old.connection
      .prepare("INSERT INTO projects VALUES ('p1', 'web', '/home/user/web', ?, ?)")
      .run(at, at);
    // Raw SQL: the new repository would prepare the column the old schema does not have.
    old.connection
      .prepare(
        `INSERT INTO orchestration_runs (id, project_id, ticket_id, title, status,
           max_tokens_per_agent, soft_cost_usd_per_run, created_at, updated_at, ended_at)
         VALUES ('r1', 'p1', NULL, 'Old run', 'QUEUED', 500000, NULL, ?, ?, NULL)`,
      )
      .run(at, at);
    old.close();

    const db = openDatabase(path);
    try {
      const orch = createOrchestrationRepositories(db);
      const ws = createWorkspaceRepositories(db);
      expect(orch.runs.getPolicySha256('r1')).toBeNull();
      expect(orch.runs.getById('r1')).toMatchObject({ id: 'r1', title: 'Old run' });
      expect(ws.projectPolicyApply.get('p1')).toBeUndefined();
      ws.projectPolicyApply.setApplied('p1', SHA);
      expect(ws.projectPolicyApply.get('p1')?.appliedSha256).toBe(SHA);
    } finally {
      db.close();
    }
  });
});
