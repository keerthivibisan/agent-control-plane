// Synthetic data only (ADR-0048 §1 to §3, migration 0029: the start queue and the owner's cap).
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createProjectLeadRepositories,
  createWorkspaceRepositories,
  DEFAULT_MIGRATIONS_DIR,
  loadMigrations,
  openDatabase,
  type AcpDatabase,
} from '../../src/index.js';
import { tempDir, thrown } from '../helpers.js';
import { setupInput, setupWorkspace } from './setup.js';

function columns(db: AcpDatabase, table: string): string[] {
  return (db.connection.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
}

describe('migration 0029 (ADR-0048)', () => {
  it('ships as 0029_concurrent_tickets', () => {
    expect(loadMigrations(DEFAULT_MIGRATIONS_DIR).find((m) => m.version === 29)).toMatchObject({
      name: 'concurrent_tickets',
    });
  });

  it('upgrades a 0028 database in place: requests came from the board, from Ready; caps are auto', () => {
    const dir = join(tempDir(), 'upto-0028');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 28)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const old = openDatabase(join(tempDir(), 'old28.sqlite'), { migrationsDir: dir });
    expect(columns(old, 'project_setup')).not.toContain('concurrent_tickets');
    const at = '2026-12-30T09:00:00.000Z';
    old.connection
      .prepare("INSERT INTO projects VALUES ('p1', 'web', '/home/user/web', ?, ?)")
      .run(at, at);
    const oldWs = createWorkspaceRepositories(old);
    // The repository still reads and writes on the old schema: the cap is `auto`.
    expect(oldWs.projectSetup.upsert(setupInput('p1'))).not.toHaveProperty('concurrentTickets');
    expect(
      thrown(() => oldWs.projectSetup.upsert({ ...setupInput('p1'), concurrentTickets: 3 })),
    ).toMatchObject({ code: 'invalid_input' });
    const ticket = oldWs.tickets.insert({ projectId: 'p1', title: 'Kept' });
    old.connection
      .prepare(
        "INSERT INTO project_leads (id, project_id, created_at, updated_at) VALUES ('l1', 'p1', ?, ?)",
      )
      .run(at, at);
    old.connection
      .prepare(
        `INSERT INTO project_lead_start_requests (id, lead_id, ticket_id, state, created_at, updated_at)
         VALUES ('r1', 'l1', ?, 'admitted', ?, ?)`,
      )
      .run(ticket.id, at, at);
    const path = old.connection.name;
    old.close();

    const migrated = openDatabase(path);
    try {
      expect(columns(migrated, 'project_lead_start_requests')).toEqual(
        expect.arrayContaining(['origin', 'admitted_by', 'queued_from_column']),
      );
      expect(migrated.connection.pragma('foreign_key_check')).toEqual([]);
      const lead = createProjectLeadRepositories(migrated);
      expect(lead.startRequests.get('l1', 'r1')).toMatchObject({
        state: 'admitted',
        origin: 'board',
        queuedFromColumn: 'READY',
        admittedBy: null,
      });
      const ws = createWorkspaceRepositories(migrated);
      expect(ws.projectSetup.get('p1')).not.toHaveProperty('concurrentTickets');
      expect(() =>
        migrated.connection.prepare("UPDATE project_setup SET concurrent_tickets = '9'").run(),
      ).toThrow(/CHECK/);
      expect(() =>
        migrated.connection
          .prepare("UPDATE project_lead_start_requests SET queued_from_column = 'REVIEW'")
          .run(),
      ).toThrow(/CHECK/);
    } finally {
      migrated.close();
    }
  });
});

describe("the owner's cap on tickets at once (ADR-0048 §2)", () => {
  it('stores a number, reads it back, and resets to auto when left out', () => {
    const store = setupWorkspace();
    const setup = store.ws.projectSetup;
    const base = setupInput(store.projectId);
    expect(setup.upsert({ ...base, concurrentTickets: 3 }).concurrentTickets).toBe(3);
    expect(setup.get(store.projectId)?.concurrentTickets).toBe(3);
    expect(
      store.db.connection
        .prepare('SELECT concurrent_tickets FROM project_setup WHERE project_id = ?')
        .pluck()
        .get(store.projectId),
    ).toBe('3');
    expect(setup.upsert({ ...base, concurrentTickets: 'auto' })).not.toHaveProperty(
      'concurrentTickets',
    );
    expect(setup.upsert({ ...base, concurrentTickets: 8 }).concurrentTickets).toBe(8);
    expect(setup.upsert(base)).not.toHaveProperty('concurrentTickets');
    expect(thrown(() => setup.upsert({ ...base, concurrentTickets: 9 }))).toMatchObject({
      code: 'invalid_input',
    });
  });
});
