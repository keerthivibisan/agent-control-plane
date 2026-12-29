// Synthetic data only (ADR-0046 step F, migration 0028: who set a ticket's type).
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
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

describe('migration 0028 (ADR-0046 step F)', () => {
  it('ships as 0028_ticket_type_source', () => {
    expect(loadMigrations(DEFAULT_MIGRATIONS_DIR).find((m) => m.version === 28)).toMatchObject({
      name: 'ticket_type_source',
    });
  });

  it('upgrades a 0027 database in place: every ticket keeps its type, set by the owner', () => {
    const dir = join(tempDir(), 'upto-0027');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 27)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const old = openDatabase(join(tempDir(), 'old27.sqlite'), { migrationsDir: dir });
    expect(columns(old, 'tickets')).not.toContain('type_source');
    const at = '2026-10-22T09:00:00.000Z';
    old.connection
      .prepare("INSERT INTO projects VALUES ('p1', 'web', '/home/user/web', ?, ?)")
      .run(at, at);
    const oldWs = createWorkspaceRepositories(old);
    oldWs.projectSetup.upsert(setupInput('p1'));
    // The repository still reads and writes on the old schema: the source is `owner`.
    const kept = oldWs.tickets.insert({ projectId: 'p1', title: 'Kept', type: 'bug' });
    expect(kept).toMatchObject({ type: 'bug', typeSource: 'owner' });
    expect(kept).not.toHaveProperty('typeReason');
    expect(oldWs.tickets.update(kept.id, { type: 'chore' })).toMatchObject({
      type: 'chore',
      typeSource: 'owner',
    });
    // A lead's change needs the new column: it is refused, never lost silently.
    expect(
      thrown(() => oldWs.tickets.setType(kept.id, { type: 'feature', typeSource: 'default' })),
    ).toMatchObject({ code: 'invalid_input' });
    const path = old.connection.name;
    old.close();

    const migrated = openDatabase(path);
    try {
      expect(columns(migrated, 'tickets')).toEqual(
        expect.arrayContaining(['type_source', 'type_reason']),
      );
      expect(migrated.connection.pragma('foreign_key_check')).toEqual([]);
      const ws = createWorkspaceRepositories(migrated);
      expect(ws.tickets.getById(kept.id)).toMatchObject({ type: 'chore', typeSource: 'owner' });
      // The database refuses a source it does not know, and a reason on a ticket the lead did not type.
      expect(() =>
        migrated.connection.prepare("UPDATE tickets SET type_source = 'system'").run(),
      ).toThrow(/CHECK/);
      expect(() =>
        migrated.connection.prepare("UPDATE tickets SET type_reason = 'because'").run(),
      ).toThrow(/CHECK/);
      expect(() =>
        migrated.connection
          .prepare("UPDATE tickets SET type_source = 'lead', type_reason = ''")
          .run(),
      ).toThrow(/CHECK/);
    } finally {
      migrated.close();
    }
  });
});

describe('the type of a ticket and who set it (ADR-0046 §6.4)', () => {
  it('a new ticket is the owner’s unless the caller says the type was left open', () => {
    const store = setupWorkspace();
    const t = store.ws.tickets;
    const own = t.insert({ projectId: store.projectId, title: 'A', type: 'bug' });
    expect(own).toMatchObject({ type: 'bug', typeSource: 'owner' });
    expect(own).not.toHaveProperty('typeReason');
    const open = t.insert({ projectId: store.projectId, title: 'B', typeSource: 'default' });
    expect(open).toMatchObject({ type: 'feature', typeSource: 'default' });
    // The lead's source cannot be set on creation: only setType records a proposal.
    expect(
      thrown(() =>
        t.insert({ projectId: store.projectId, title: 'C', typeSource: 'system' as never }),
      ),
    ).toMatchObject({ code: 'invalid_input' });
  });

  it('records a proposal with its reason, and reads it back', () => {
    const store = setupWorkspace();
    const t = store.ws.tickets;
    const open = t.insert({ projectId: store.projectId, title: 'B', typeSource: 'default' });
    const proposed = t.setType(
      open.id,
      { type: 'bug', typeSource: 'lead', typeReason: 'It repairs a crash.' },
      'default',
    );
    expect(proposed).toMatchObject({
      type: 'bug',
      typeSource: 'lead',
      typeReason: 'It repairs a crash.',
    });
    expect(t.getById(open.id)).toEqual(proposed);
    expect(t.listForProject(store.projectId).find((x) => x.id === open.id)).toEqual(proposed);
  });

  it('setType with a guard changes nothing when the source is not the expected one', () => {
    const store = setupWorkspace();
    const t = store.ws.tickets;
    const own = t.insert({ projectId: store.projectId, title: 'A', type: 'bug' });
    expect(
      t.setType(own.id, { type: 'chore', typeSource: 'lead', typeReason: 'x' }, 'default'),
    ).toBeUndefined();
    expect(t.getById(own.id)).toEqual(own);
    expect(t.setType('missing', { type: 'chore', typeSource: 'owner' })).toBeUndefined();
    // A reason is kept only for the lead's source, and must be 1 to 300 characters.
    expect(
      thrown(() =>
        t.setType(own.id, { type: 'chore', typeSource: 'lead', typeReason: 'x'.repeat(301) }),
      ),
    ).toMatchObject({ code: 'invalid_input' });
    expect(
      thrown(() =>
        t.setType(own.id, { type: 'epic' as never, typeSource: 'lead', typeReason: 'x' }),
      ),
    ).toMatchObject({ code: 'invalid_input' });
    const owner = t.setType(own.id, { type: 'chore', typeSource: 'owner', typeReason: 'ignored' });
    expect(owner).toMatchObject({ type: 'chore', typeSource: 'owner' });
    expect(owner).not.toHaveProperty('typeReason');
  });

  it("the owner's edit of the type sets the source to owner and clears the reason", () => {
    const store = setupWorkspace();
    const t = store.ws.tickets;
    const open = t.insert({ projectId: store.projectId, title: 'B', typeSource: 'default' });
    t.setType(open.id, { type: 'bug', typeSource: 'lead', typeReason: 'Crash fix.' }, 'default');
    const edited = t.update(open.id, { type: 'feature' });
    expect(edited).toMatchObject({ type: 'feature', typeSource: 'owner' });
    expect(edited).not.toHaveProperty('typeReason');
    // An edit that leaves the type out leaves the source and reason alone.
    const other = t.insert({ projectId: store.projectId, title: 'C', typeSource: 'default' });
    t.setType(other.id, { type: 'bug', typeSource: 'lead', typeReason: 'Crash fix.' });
    expect(t.update(other.id, { title: 'C renamed' })).toMatchObject({
      typeSource: 'lead',
      typeReason: 'Crash fix.',
    });
  });
});
