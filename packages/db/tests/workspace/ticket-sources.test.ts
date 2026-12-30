// Synthetic data only (ADR-0048 §5, §6, migration 0030): the issue a ticket came from, and a
// project's intake settings. Repositories, issue numbers and URLs are fake.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MIGRATIONS_DIR, loadMigrations, openDatabase } from '../../src/index.js';
import { tempDir, thrown } from '../helpers.js';
import { setupWorkspace } from './setup.js';

const REPO = 'octo/web';
const url = (n: number, repo = REPO) => `https://github.com/${repo}/issues/${n}`;

describe('migration 0030 (ADR-0048 §5, §6)', () => {
  it('ships as 0030_ticket_sources', () => {
    expect(loadMigrations(DEFAULT_MIGRATIONS_DIR).find((m) => m.version === 30)).toMatchObject({
      name: 'ticket_sources',
    });
  });

  it('upgrades a 0028 database in place and leaves every ticket without a source', () => {
    const dir = join(tempDir(), 'upto-0028');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 28)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const path = join(tempDir(), 'old28.sqlite');
    const old = openDatabase(path, { migrationsDir: dir });
    const at = '2026-12-01T09:00:00.000Z';
    old.connection
      .prepare("INSERT INTO projects VALUES ('p1', 'web', '/home/user/web', ?, ?)")
      .run(at, at);
    old.close();

    const migrated = openDatabase(path);
    try {
      const tables = migrated.connection
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .pluck()
        .all();
      expect(tables).toEqual(expect.arrayContaining(['ticket_sources', 'project_intake']));
      expect(migrated.connection.pragma('foreign_key_check')).toEqual([]);
      expect(migrated.connection.prepare('SELECT count(*) FROM ticket_sources').pluck().get()).toBe(
        0,
      );
    } finally {
      migrated.close();
    }
  });
});

describe('ticket sources', () => {
  it('links a ticket to an issue and reads it back by ticket, by issue and by project', () => {
    const store = setupWorkspace();
    const t = store.ws.tickets.insert({ projectId: store.projectId, title: 'From an issue' });
    const made = store.ws.ticketSources.insert({
      ticketId: t.id,
      repo: REPO,
      number: 7,
      url: url(7),
      via: 'import',
    });
    expect(made).toMatchObject({
      ticketId: t.id,
      projectId: store.projectId,
      provider: 'github',
      repo: REPO,
      number: 7,
      via: 'import',
    });
    expect(store.ws.ticketSources.getByTicket(t.id)).toEqual(made);
    expect(store.ws.ticketSources.getByIssue(store.projectId, REPO, 7)).toEqual(made);
    expect(store.ws.ticketSources.getByIssue(store.projectId, REPO, 8)).toBeUndefined();
    expect(store.ws.ticketSources.listByProject(store.projectId)).toEqual([made]);
  });

  it('keeps one ticket per issue in a project, and one source per ticket', () => {
    const store = setupWorkspace();
    const a = store.ws.tickets.insert({ projectId: store.projectId, title: 'A' });
    const b = store.ws.tickets.insert({ projectId: store.projectId, title: 'B' });
    const src = { repo: REPO, number: 7, url: url(7), via: 'import' as const };
    store.ws.ticketSources.insert({ ticketId: a.id, ...src });
    // Importing twice would make a second ticket for the same issue: the database refuses it.
    expect(thrown(() => store.ws.ticketSources.insert({ ticketId: b.id, ...src }))).toMatchObject({
      code: 'conflict',
    });
    expect(
      thrown(() =>
        store.ws.ticketSources.insert({
          ticketId: a.id,
          repo: REPO,
          number: 8,
          url: url(8),
          via: 'link',
        }),
      ),
    ).toMatchObject({ code: 'conflict' });
    // The same number in another repository is another issue.
    expect(
      store.ws.ticketSources.insert({
        ticketId: b.id,
        repo: 'octo/api',
        number: 7,
        url: url(7, 'octo/api'),
        via: 'link',
      }),
    ).toMatchObject({ repo: 'octo/api', number: 7 });
  });

  it('treats a repository name in another case as the same repository (review of P9)', () => {
    const store = setupWorkspace();
    const a = store.ws.tickets.insert({ projectId: store.projectId, title: 'A' });
    const b = store.ws.tickets.insert({ projectId: store.projectId, title: 'B' });
    const made = store.ws.ticketSources.insert({
      ticketId: a.id,
      repo: 'Octo/Web',
      number: 7,
      url: url(7, 'Octo/Web'),
      via: 'import',
    });
    // The stored name keeps the case it was given; lookups ignore case.
    expect(made.repo).toBe('Octo/Web');
    expect(store.ws.ticketSources.getByIssue(store.projectId, 'octo/web', 7)).toEqual(made);
    expect(store.ws.ticketSources.getByIssue(store.projectId, 'OCTO/WEB', 7)).toEqual(made);
    // A second ticket for the same issue under another case is a conflict, not a duplicate.
    expect(
      thrown(() =>
        store.ws.ticketSources.insert({
          ticketId: b.id,
          repo: 'octo/web',
          number: 7,
          url: url(7, 'octo/web'),
          via: 'link',
        }),
      ),
    ).toMatchObject({ code: 'conflict' });
  });

  it('refuses an unknown ticket and a shape the contract refuses', () => {
    const store = setupWorkspace();
    const t = store.ws.tickets.insert({ projectId: store.projectId, title: 'A' });
    const ok = { repo: REPO, number: 7, url: url(7), via: 'import' as const };
    expect(
      thrown(() => store.ws.ticketSources.insert({ ticketId: 'missing', ...ok })),
    ).toMatchObject({ code: 'not_found' });
    for (const bad of [
      { ...ok, url: 'https://evil.example/octo/web/issues/7' },
      { ...ok, repo: '../web' },
      { ...ok, number: 0 },
      { ...ok, via: 'timer' as never },
    ]) {
      expect(thrown(() => store.ws.ticketSources.insert({ ticketId: t.id, ...bad }))).toMatchObject(
        { code: 'invalid_input' },
      );
    }
    expect(store.ws.ticketSources.getByTicket(t.id)).toBeUndefined();
  });

  it('goes with the ticket', () => {
    const store = setupWorkspace();
    const t = store.ws.tickets.insert({ projectId: store.projectId, title: 'A' });
    store.ws.ticketSources.insert({
      ticketId: t.id,
      repo: REPO,
      number: 7,
      url: url(7),
      via: 'link',
    });
    store.db.connection.prepare('DELETE FROM tickets WHERE id = ?').run(t.id);
    expect(store.ws.ticketSources.listByProject(store.projectId)).toEqual([]);
  });
});

describe('project intake settings', () => {
  const settings = {
    enabled: true,
    source: 'github' as const,
    label: 'acp',
    intervalMinutes: 15,
    autoQueue: false,
  };

  it('has no row until the owner saves one', () => {
    const store = setupWorkspace();
    expect(store.ws.projectIntake.get(store.projectId)).toBeUndefined();
  });

  it('saves, replaces and reads the settings, with the counters at zero', () => {
    const store = setupWorkspace();
    const saved = store.ws.projectIntake.upsert(store.projectId, settings);
    expect(saved).toMatchObject({
      projectId: store.projectId,
      settings,
      lastReadAt: null,
      failures: 0,
      lastProblem: null,
    });
    const changed = store.ws.projectIntake.upsert(store.projectId, {
      ...settings,
      autoQueue: true,
      intervalMinutes: 60,
    });
    expect(changed.settings).toMatchObject({ autoQueue: true, intervalMinutes: 60 });
    expect(store.ws.projectIntake.get(store.projectId)).toEqual(changed);
  });

  it('refuses an interval under five minutes, an empty label and an unknown project', () => {
    const store = setupWorkspace();
    for (const bad of [{ intervalMinutes: 4 }, { label: ' ' }, { source: 'gitlab' as never }]) {
      expect(
        thrown(() => store.ws.projectIntake.upsert(store.projectId, { ...settings, ...bad })),
      ).toMatchObject({ code: 'invalid_input' });
    }
    expect(thrown(() => store.ws.projectIntake.upsert('nope', settings))).toMatchObject({
      code: 'not_found',
    });
  });

  it('carries no token column', () => {
    const store = setupWorkspace();
    for (const table of ['project_intake', 'ticket_sources']) {
      const names = (store.db.connection.pragma(`table_info(${table})`) as { name: string }[]).map(
        (c) => c.name,
      );
      expect(names.filter((n) => /token|secret|password|auth/i.test(n))).toEqual([]);
    }
  });
});
