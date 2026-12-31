// Synthetic data only: ids, texts and run options are fake (ADR-0044, proposed).
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PROJECT_LEAD_KEPT_TURNS,
  PROJECT_LEAD_MAX_BATCH_EVENTS,
  PROJECT_LEAD_MAX_CLOSED_QUESTIONS,
  PROJECT_LEAD_MAX_EVENT_ATTEMPTS,
  PROJECT_LEAD_MAX_NOTES,
  PROJECT_LEAD_MAX_NOTES_BYTES,
  PROJECT_LEAD_MAX_OPEN_QUESTIONS,
  PROJECT_LEAD_NOTE_MAX_CHARS,
  leadStateOf,
} from '@acp/core';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MIGRATIONS_DIR,
  LEAD_OFF_REASON,
  createProjectLeadRepositories,
  createRepositories,
  loadMigrations,
  openDatabase,
  type AcpDatabase,
  type ProjectLeadRepositories,
} from '../../src/index.js';
import { fixedClock, tempDir, thrown } from '../helpers.js';
import { count, setupInput, setupWorkspace, ticketWithRun, type WorkspaceStore } from './setup.js';

function leadRepos(db: AcpDatabase): ProjectLeadRepositories {
  let n = 0;
  return createProjectLeadRepositories(db, {
    now: fixedClock('2026-12-24T09:00:00.000Z'),
    newId: () => `L-${String(++n).padStart(5, '0')}`,
  });
}

/** A second registered project, with the setup tickets need. */
function anotherProject(store: WorkspaceStore): string {
  const id = store.repos.projects.insert({ name: 'api', rootPath: '/home/user/api' }).id;
  store.ws.projectSetup.upsert(setupInput(id, 'API'));
  return id;
}

/** A project with a lead that is on, and a ticket with a run. */
function started(options: { enabled?: boolean } = {}) {
  const store = setupWorkspace();
  const repos = leadRepos(store.db);
  const lead = repos.leads.setEnabled(store.projectId, options.enabled ?? true);
  const work = ticketWithRun(store);
  return { store, repos, lead, work, leadId: lead.id };
}

function recordEvents(
  repos: ProjectLeadRepositories,
  leadId: string,
  work: { ticket: { id: string }; run: { id: string } },
  n: number,
  prefix = 'e',
) {
  return Array.from(
    { length: n },
    (_, i) =>
      repos.events.record(leadId, {
        runId: work.run.id,
        ticketId: work.ticket.id,
        kind: 'specialist_finished',
        sourceKey: `${prefix}:${i}`,
      }).event,
  );
}

let rawIds = 0;
const code = (fn: () => unknown) => (thrown(fn) as { code?: string }).code;

describe('migration 0023 (ADR-0044)', () => {
  it('ships as 0023_project_lead', () => {
    const shipped = loadMigrations(DEFAULT_MIGRATIONS_DIR);
    expect(shipped.find((m) => m.version === 23)).toMatchObject({ name: 'project_lead' });
  });

  it('upgrades a 0018 database in place; its projects have a lead only once asked for', () => {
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
      const repos = leadRepos(db);
      expect(repos.leads.get('p1')).toBeUndefined();
      expect(repos.leads.ensure('p1')).toMatchObject({ projectId: 'p1', enabled: false });
    } finally {
      db.close();
    }
  });
});

describe('the lead', () => {
  it('is made off, once, and turned on and off by the owner', () => {
    const store = setupWorkspace();
    const repos = leadRepos(store.db);
    const made = repos.leads.ensure(store.projectId);
    expect(made).toMatchObject({
      projectId: store.projectId,
      enabled: false,
      needsContinue: false,
      memoryVersion: 0,
      lastSequence: 0,
    });
    expect(repos.leads.ensure(store.projectId).id).toBe(made.id);
    expect(repos.leads.setEnabled(store.projectId, true).enabled).toBe(true);
    expect(repos.leads.getById(made.id)?.enabled).toBe(true);
    expect(repos.leads.setEnabled(store.projectId, false).enabled).toBe(false);
    expect(count(store.db, 'project_leads')).toBe(1);
  });

  it('says whether any project has its lead on (the session scheduler reads it)', () => {
    const store = setupWorkspace();
    const repos = leadRepos(store.db);
    expect(repos.leads.anyEnabled()).toBe(false);
    repos.leads.ensure(store.projectId);
    expect(repos.leads.anyEnabled()).toBe(false);
    const other = anotherProject(store);
    repos.leads.setEnabled(other, true);
    expect(repos.leads.anyEnabled()).toBe(true);
    repos.leads.setEnabled(other, false);
    expect(repos.leads.anyEnabled()).toBe(false);
  });

  it('lists the leads that are on, oldest first (the wake loop reads it)', () => {
    const store = setupWorkspace();
    const repos = leadRepos(store.db);
    expect(repos.leads.listEnabled()).toEqual([]);
    const first = repos.leads.setEnabled(store.projectId, true);
    const other = anotherProject(store);
    repos.leads.setEnabled(other, true);
    // A lead that was made but never switched on is not listed.
    repos.leads.ensure(store.projectId);
    expect(repos.leads.listEnabled().map((l) => l.projectId)).toEqual([store.projectId, other]);
    repos.leads.setEnabled(store.projectId, false);
    expect(repos.leads.listEnabled().map((l) => l.projectId)).toEqual([other]);
    expect(first.enabled).toBe(true);
  });

  it('is refused for a project that does not exist', () => {
    const store = setupWorkspace();
    expect(code(() => leadRepos(store.db).leads.ensure('no-such-project'))).toBe('not_found');
    expect(count(store.db, 'project_leads')).toBe(0);
  });

  it('is removed with its project, with every row it owns', () => {
    const store = setupWorkspace();
    const repos = leadRepos(store.db);
    const other = anotherProject(store);
    const mine = repos.leads.ensure(other).id;
    const kept = repos.leads.ensure(store.projectId).id;
    repos.notes.add(mine, { text: 'goes', author: 'lead' });
    repos.notes.add(kept, { text: 'stays', author: 'lead' });
    repos.questions.add(mine, { recipient: 'owner', question: 'goes?' });
    store.db.connection.prepare('DELETE FROM projects WHERE id = ?').run(other);
    expect(count(store.db, 'project_leads')).toBe(1);
    expect(count(store.db, 'project_lead_notes')).toBe(1);
    expect(count(store.db, 'project_lead_questions')).toBe(0);
    expect(repos.notes.list(kept).map((n) => n.text)).toEqual(['stays']);
  });
});

describe('notes', () => {
  it('are added, listed oldest first, edited by the owner and removed', () => {
    const { repos, leadId } = started();
    const first = repos.notes.add(leadId, {
      text: 'Use pnpm.',
      author: 'lead',
      sources: [{ ticketId: 't1' }],
    });
    repos.notes.add(leadId, { text: 'Small commits.', author: 'lead' });
    expect(repos.notes.list(leadId).map((n) => n.text)).toEqual(['Use pnpm.', 'Small commits.']);
    expect(first).toMatchObject({ author: 'lead', sources: [{ ticketId: 't1' }] });

    const edited = repos.notes.edit(leadId, first.id, 'Use pnpm 10.', 'owner');
    expect(edited).toMatchObject({
      text: 'Use pnpm 10.',
      author: 'owner',
      sources: [{ ticketId: 't1' }],
    });
    expect(repos.notes.remove(leadId, first.id)).toBe(true);
    expect(repos.notes.remove(leadId, first.id)).toBe(false);
    expect(repos.notes.edit(leadId, first.id, 'gone', 'owner')).toBeUndefined();
    expect(repos.notes.list(leadId)).toHaveLength(1);
  });

  it('raise the memory version on every change, and only then', () => {
    const { repos, leadId } = started();
    const version = () => repos.leads.getById(leadId)?.memoryVersion;
    expect(version()).toBe(0);
    const note = repos.notes.add(leadId, { text: 'a', author: 'lead' });
    expect(version()).toBe(1);
    repos.notes.edit(leadId, note.id, 'b', 'owner');
    expect(version()).toBe(2);
    repos.notes.remove(leadId, 'no-such-note');
    repos.notes.edit(leadId, 'no-such-note', 'x', 'owner');
    expect(version()).toBe(2);
    repos.notes.remove(leadId, note.id);
    expect(version()).toBe(3);
  });

  it('keep to 8 KiB in bytes, not characters', () => {
    const { repos, leadId } = started();
    // 400 euro signs are 400 characters and 1200 bytes; six fit (7200 bytes), a seventh does not.
    const wide = '€'.repeat(400);
    for (let i = 0; i < 6; i += 1) repos.notes.add(leadId, { text: wide, author: 'lead' });
    expect(code(() => repos.notes.add(leadId, { text: wide, author: 'lead' }))).toBe(
      'invalid_input',
    );
    expect(repos.notes.usage(leadId)).toEqual({ count: 6, bytes: 7200 });
    // The room that is left still takes a short note: the cap is on bytes, not on a count.
    repos.notes.add(leadId, {
      text: 'x'.repeat(PROJECT_LEAD_MAX_NOTES_BYTES - 7200),
      author: 'lead',
    });
    expect(repos.notes.usage(leadId).bytes).toBe(PROJECT_LEAD_MAX_NOTES_BYTES);
    expect(code(() => repos.notes.add(leadId, { text: 'x', author: 'lead' }))).toBe(
      'invalid_input',
    );
  });

  it('keep to 40 notes', () => {
    const { repos, leadId } = started();
    for (let i = 0; i < PROJECT_LEAD_MAX_NOTES; i += 1) {
      repos.notes.add(leadId, { text: `n${i}`, author: 'lead' });
    }
    expect(code(() => repos.notes.add(leadId, { text: 'one more', author: 'lead' }))).toBe(
      'invalid_input',
    );
    expect(repos.notes.list(leadId)).toHaveLength(PROJECT_LEAD_MAX_NOTES);
  });

  it('refuse an edit that would go over the cap, and allow one that stays within it', () => {
    const { repos, leadId } = started();
    for (let i = 0; i < 8; i += 1) {
      repos.notes.add(leadId, { text: 'x'.repeat(PROJECT_LEAD_NOTE_MAX_CHARS), author: 'lead' });
    }
    const [head] = repos.notes.list(leadId);
    // 8000 bytes in use: a note can shrink and can grow to the 8192 line, not past it.
    expect(repos.notes.edit(leadId, head!.id, 'y'.repeat(900), 'owner')).toBeDefined();
    expect(repos.notes.usage(leadId).bytes).toBe(7900);
    repos.notes.add(leadId, { text: 'z'.repeat(292), author: 'lead' });
    expect(repos.notes.usage(leadId).bytes).toBe(PROJECT_LEAD_MAX_NOTES_BYTES);
    expect(code(() => repos.notes.edit(leadId, head!.id, 'y'.repeat(901), 'owner'))).toBe(
      'invalid_input',
    );
    expect(repos.notes.get(leadId, head!.id)?.text).toHaveLength(900);
  });

  it('refuse blank text, text over 1000 characters, control characters and a bad author', () => {
    const { repos, leadId } = started();
    for (const text of ['', '   ', 'x'.repeat(PROJECT_LEAD_NOTE_MAX_CHARS + 1), 'a\u001bb']) {
      expect(
        code(() => repos.notes.add(leadId, { text, author: 'lead' })),
        text,
      ).toBe('invalid_input');
    }
    expect(
      code(() => repos.notes.add(leadId, { text: 'ok', author: 'agent' as unknown as 'lead' })),
    ).toBe('invalid_input');
    expect(
      code(() =>
        repos.notes.add(leadId, {
          text: 'ok',
          author: 'lead',
          sources: [{ ticketId: 't', path: '/etc/passwd' } as never],
        }),
      ),
    ).toBe('invalid_input');
    expect(repos.notes.list(leadId)).toEqual([]);
  });

  it('are enforced by the database too, whatever code writes them', () => {
    const { store, repos, leadId } = started();
    const insert = (text: string) =>
      store.db.connection
        .prepare(
          `INSERT INTO project_lead_notes (id, lead_id, text, author, created_at, updated_at)
           VALUES (?, ?, ?, 'lead', 'x', 'x')`,
        )
        .run(`raw-${++rawIds}`, leadId, text);
    expect(() => insert('x'.repeat(1001))).toThrow(/CHECK/);
    for (let i = 0; i < 8; i += 1) insert('x'.repeat(1000));
    expect(() => insert('x'.repeat(193))).toThrow(/over their cap/);
    insert('x'.repeat(192));
    expect(repos.notes.usage(leadId).bytes).toBe(PROJECT_LEAD_MAX_NOTES_BYTES);
    const grow = () =>
      store.db.connection
        .prepare('UPDATE project_lead_notes SET text = ? WHERE length(text) = 192')
        .run('y'.repeat(193));
    expect(grow).toThrow(/over their cap/);
    // Forty rows, by count.
    const fresh = setupWorkspace();
    const freshLead = leadRepos(fresh.db).leads.ensure(fresh.projectId).id;
    const tiny = () =>
      fresh.db.connection
        .prepare(
          `INSERT INTO project_lead_notes (id, lead_id, text, author, created_at, updated_at)
           VALUES (?, ?, 'a', 'lead', 'x', 'x')`,
        )
        .run(`r-${++rawIds}`, freshLead);
    for (let i = 0; i < PROJECT_LEAD_MAX_NOTES; i += 1) tiny();
    expect(tiny).toThrow(/over their cap/);
  });

  it("apply all the lead's changes or none", () => {
    const { repos, leadId } = started();
    const keep = repos.notes.add(leadId, { text: 'keep me', author: 'lead' });
    const drop = repos.notes.add(leadId, { text: 'drop me', author: 'lead' });
    const before = repos.leads.getById(leadId)?.memoryVersion;
    const applied = repos.notes.apply(leadId, [
      { op: 'add', text: 'new', sources: [{ runId: 'r1' }] },
      { op: 'replace', noteId: keep.id, text: 'kept, reworded' },
      { op: 'remove', noteId: drop.id },
    ]);
    expect(applied.skipped).toBe(0);
    expect(applied.notes.map((n) => [n.text, n.author])).toEqual([
      ['kept, reworded', 'lead'],
      ['new', 'lead'],
    ]);

    const wide = 'x'.repeat(PROJECT_LEAD_NOTE_MAX_CHARS);
    const mark = repos.leads.getById(leadId)?.memoryVersion;
    expect(mark).toBeGreaterThan(before!);
    // The second change breaks the cap: the first one must not stay.
    const updates = [
      { op: 'add' as const, text: 'must not stay', sources: [] },
      ...Array.from({ length: 9 }, () => ({ op: 'add' as const, text: wide, sources: [] })),
    ];
    expect(code(() => repos.notes.apply(leadId, updates))).toBe('invalid_input');
    expect(repos.notes.list(leadId).map((n) => n.text)).toEqual(['kept, reworded', 'new']);
    expect(repos.leads.getById(leadId)?.memoryVersion).toBe(mark);
  });

  it('apply lets a removal make room for an addition after it, in order', () => {
    const { repos, leadId } = started();
    for (let i = 0; i < PROJECT_LEAD_MAX_NOTES; i += 1) {
      repos.notes.add(leadId, { text: `n${i}`, author: 'lead' });
    }
    const [first] = repos.notes.list(leadId);
    const applied = repos.notes.apply(leadId, [
      { op: 'remove', noteId: first!.id },
      { op: 'add', text: 'fits now', sources: [] },
    ]);
    expect(applied.notes).toHaveLength(PROJECT_LEAD_MAX_NOTES);
    expect(applied.notes.at(-1)?.text).toBe('fits now');
  });

  it('apply skips a change to a note the owner already deleted, and says so', () => {
    const { repos, leadId } = started();
    const note = repos.notes.add(leadId, { text: 'mine', author: 'lead' });
    repos.notes.remove(leadId, note.id);
    const applied = repos.notes.apply(leadId, [
      { op: 'replace', noteId: note.id, text: 'back again' },
      { op: 'remove', noteId: note.id },
      { op: 'add', text: 'still added', sources: [] },
    ]);
    expect(applied.skipped).toBe(2);
    expect(applied.notes.map((n) => n.text)).toEqual(['still added']);
  });

  it('belong to their lead: another lead cannot read, edit or remove them', () => {
    const { store, repos, leadId } = started();
    const other = anotherProject(store);
    const otherLead = repos.leads.ensure(other).id;
    const note = repos.notes.add(leadId, { text: 'private to web', author: 'lead' });
    expect(repos.notes.get(otherLead, note.id)).toBeUndefined();
    expect(repos.notes.edit(otherLead, note.id, 'hijack', 'owner')).toBeUndefined();
    expect(repos.notes.remove(otherLead, note.id)).toBe(false);
    expect(repos.notes.get(leadId, note.id)?.text).toBe('private to web');
  });
});

describe('events', () => {
  it('get a sequence per lead, in the order recorded', () => {
    const { repos, leadId, work } = started();
    const events = recordEvents(repos, leadId, work, 3);
    expect(events.map((e) => e.sequence)).toEqual([1, 2, 3]);
    expect(events.every((e) => e.state === 'queued' && e.attempts === 0)).toBe(true);
    expect(repos.leads.getById(leadId)?.lastSequence).toBe(3);
  });

  it('are recorded once per source key, whatever happens to the first', () => {
    const { repos, leadId, work } = started();
    const input = {
      runId: work.run.id,
      ticketId: work.ticket.id,
      kind: 'plan_decided' as const,
      sourceKey: `plan:${work.run.id}:decided`,
    };
    const first = repos.events.record(leadId, input);
    const again = repos.events.record(leadId, input);
    expect(first.created).toBe(true);
    expect(again).toEqual({ event: first.event, created: false });
    expect(repos.events.list(leadId)).toHaveLength(1);
    expect(repos.leads.getById(leadId)?.lastSequence).toBe(1);

    // After it was claimed and handled, the same fact is still the same event.
    const claim = repos.turns.claim(leadId, work.run.id);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    repos.turns.markRunning(claim.turn.id);
    repos.turns.completeYield(claim.turn.id, {
      runId: work.run.id,
      handledEventIds: [first.event.id],
      noteUpdates: [],
    });
    const late = repos.events.record(leadId, input);
    expect(late.created).toBe(false);
    expect(late.event.state).toBe('handled');
    expect(repos.events.list(leadId)).toHaveLength(1);
  });

  it('the same key under another lead is a different event', () => {
    const { store, repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    const other = anotherProject(store);
    const otherLead = repos.leads.ensure(other).id;
    const rows = repos.events.list(leadId);
    expect(rows).toHaveLength(1);
    expect(repos.events.list(otherLead)).toEqual([]);
  });

  it('leave no trace when a record is refused: the sequence is not used up', () => {
    const { repos, leadId, work } = started();
    expect(
      code(() =>
        repos.events.record(leadId, {
          runId: 'no-such-run',
          ticketId: work.ticket.id,
          kind: 'run_started',
          sourceKey: 'k:1',
        }),
      ),
    ).toBe('not_found');
    expect(repos.leads.getById(leadId)?.lastSequence).toBe(0);
    expect(repos.events.list(leadId)).toEqual([]);
    const ok = recordEvents(repos, leadId, work, 1)[0];
    expect(ok?.sequence).toBe(1);
  });

  it('refuse a run or a ticket of another project, an unknown kind and a bad key', () => {
    const { store, repos, leadId, work } = started();
    const other = anotherProject(store);
    const theirs = ticketWithRun({ ...store, projectId: other }, 'Elsewhere');
    const base = { runId: work.run.id, ticketId: work.ticket.id, kind: 'run_started' as const };
    expect(
      code(() => repos.events.record(leadId, { ...base, runId: theirs.run.id, sourceKey: 'a' })),
    ).toBe('invalid_input');
    expect(
      code(() =>
        repos.events.record(leadId, { ...base, ticketId: theirs.ticket.id, sourceKey: 'b' }),
      ),
    ).toBe('invalid_input');
    expect(
      code(() => repos.events.record(leadId, { ...base, kind: 'gossip' as never, sourceKey: 'c' })),
    ).toBe('invalid_input');
    expect(code(() => repos.events.record(leadId, { ...base, sourceKey: 'has space' }))).toBe(
      'invalid_input',
    );
    expect(repos.events.list(leadId)).toEqual([]);
    expect(code(() => repos.events.record('no-such-lead', { ...base, sourceKey: 'd' }))).toBe(
      'not_found',
    );
  });

  it('list by state and run, count by state, and name the next run to serve', () => {
    const { store, repos, leadId, work } = started();
    const second = ticketWithRun(store, 'Second ticket');
    recordEvents(repos, leadId, work, 2, 'a');
    recordEvents(repos, leadId, second, 1, 'b');
    expect(repos.events.nextRunId(leadId)).toBe(work.run.id);
    expect(repos.events.list(leadId, { runId: second.run.id })).toHaveLength(1);
    expect(repos.events.list(leadId, { states: [] })).toEqual([]);
    expect(repos.events.list(leadId, { states: ['claimed'] })).toEqual([]);
    expect(repos.events.counts(leadId)).toEqual({ queued: 3, claimed: 0, blocked: 0 });
    repos.turns.claim(leadId, work.run.id);
    expect(repos.events.counts(leadId)).toEqual({ queued: 1, claimed: 2, blocked: 0 });
    expect(repos.events.nextRunId(leadId)).toBe(second.run.id);
  });

  it('drop only queued events', () => {
    const { repos, leadId, work } = started();
    const [a, b] = recordEvents(repos, leadId, work, 2);
    repos.turns.claim(leadId, work.run.id, { limit: 1 });
    expect(repos.events.drop(leadId, [a!.id, b!.id])).toBe(1);
    expect(repos.events.list(leadId, { states: ['dropped'] }).map((e) => e.id)).toEqual([b!.id]);
    expect(repos.events.list(leadId, { states: ['claimed'] }).map((e) => e.id)).toEqual([a!.id]);
  });
});

describe('claiming a turn', () => {
  it('takes a bounded batch of one run, in order, and makes the turn', () => {
    const { store, repos, leadId, work } = started();
    const second = ticketWithRun(store, 'Second ticket');
    recordEvents(repos, leadId, second, 1, 'other');
    recordEvents(repos, leadId, work, PROJECT_LEAD_MAX_BATCH_EVENTS + 5);
    const claim = repos.turns.claim(leadId, work.run.id);
    expect(claim.ok).toBe(true);
    if (!claim.ok) return;
    expect(claim.turn).toMatchObject({
      leadId,
      runId: work.run.id,
      state: 'ready',
      generation: 1,
      agentRunId: null,
      endedAt: null,
    });
    expect(claim.events).toHaveLength(PROJECT_LEAD_MAX_BATCH_EVENTS);
    expect(claim.events.every((e) => e.runId === work.run.id)).toBe(true);
    expect(claim.events.map((e) => e.sequence)).toEqual(
      [...claim.events.map((e) => e.sequence)].sort((x, y) => x - y),
    );
    expect(claim.events.every((e) => e.state === 'claimed' && e.attempts === 1)).toBe(true);
    expect(claim.events.every((e) => e.turnId === claim.turn.id)).toBe(true);
    // The rest, and the other run's event, still wait.
    expect(repos.events.counts(leadId)).toEqual({
      queued: 6,
      claimed: PROJECT_LEAD_MAX_BATCH_EVENTS,
      blocked: 0,
    });
  });

  it('takes fewer when asked, and never more than the bound', () => {
    const { repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 30);
    const small = repos.turns.claim(leadId, work.run.id, { limit: 2 });
    expect(small.ok && small.events.length).toBe(2);
    if (!small.ok) return;
    repos.turns.interrupt(small.turn.id, 'test');
    const big = repos.turns.claim(leadId, work.run.id, { limit: 500 });
    expect(big.ok && big.events.length).toBe(PROJECT_LEAD_MAX_BATCH_EVENTS);
  });

  it('says why nothing was claimed', () => {
    const off = started({ enabled: false });
    recordEvents(off.repos, off.leadId, off.work, 1);
    expect(off.repos.turns.claim(off.leadId, off.work.run.id)).toEqual({
      ok: false,
      reason: 'disabled',
    });

    const idle = started();
    expect(idle.repos.turns.claim(idle.leadId, idle.work.run.id)).toEqual({
      ok: false,
      reason: 'no_events',
    });
    expect(code(() => idle.repos.turns.claim('no-such-lead', idle.work.run.id))).toBe('not_found');
    expect(count(idle.store.db, 'project_lead_turns')).toBe(0);
  });

  it('gives one of two claims the turn, and the other nothing', () => {
    const path = join(tempDir(), 'race.sqlite');
    const first = setupWorkspace({ path });
    const repos = leadRepos(first.db);
    const lead = repos.leads.setEnabled(first.projectId, true).id;
    const work = ticketWithRun(first);
    recordEvents(repos, lead, work, 3);
    // A second connection to the same file: two claims racing, as two processes would.
    const second = openDatabase(path);
    try {
      const rival = createProjectLeadRepositories(second);
      const a = repos.turns.claim(lead, work.run.id);
      const b = rival.turns.claim(lead, work.run.id);
      expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
      expect(b).toEqual({ ok: false, reason: 'active_turn' });
      expect(count(first.db, 'project_lead_turns')).toBe(1);
      expect(repos.events.counts(lead)).toEqual({ queued: 0, claimed: 3, blocked: 0 });
    } finally {
      second.close();
    }
  });

  it('is held to one active turn by the database itself', () => {
    const { store, repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    repos.turns.claim(leadId, work.run.id);
    const raw = () =>
      store.db.connection
        .prepare(
          `INSERT INTO project_lead_turns (id, lead_id, run_id, state, generation, started_at, updated_at)
           VALUES ('raw', ?, ?, 'running', 2, 'x', 'x')`,
        )
        .run(leadId, work.run.id);
    expect(raw).toThrow(/UNIQUE/);
  });

  it('refuses a turn for a run of another project', () => {
    const { store, leadId } = started();
    const other = anotherProject(store);
    const theirs = ticketWithRun({ ...store, projectId: other }, 'Elsewhere');
    const raw = () =>
      store.db.connection
        .prepare(
          `INSERT INTO project_lead_turns (id, lead_id, run_id, state, generation, started_at, updated_at)
           VALUES ('raw', ?, ?, 'ready', 1, 'x', 'x')`,
        )
        .run(leadId, theirs.run.id);
    expect(raw).toThrow(/own project/);
  });
});

describe('a turn that yields', () => {
  it('handles the events it names, frees the rest, keeps the notes and ends the turn only', () => {
    const { store, repos, leadId, work } = started();
    const events = recordEvents(repos, leadId, work, 3);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    expect(leadStateOf(repos.turns.latest(leadId)?.state ?? null)).toBe('ready');
    repos.turns.markRunning(claim.turn.id, null);
    expect(repos.turns.active(leadId)?.state).toBe('running');
    expect(repos.turns.markYielding(claim.turn.id).state).toBe('yielding');
    expect(leadStateOf(repos.turns.latest(leadId)?.state ?? null)).toBe('yielding');

    const result = repos.turns.completeYield(claim.turn.id, {
      runId: work.run.id,
      handledEventIds: [events[0]!.id, events[1]!.id],
      noteUpdates: [{ op: 'add', text: 'Plan agreed.', sources: [{ runId: work.run.id }] }],
    });
    expect(result).toMatchObject({ handled: 2, released: 1, skippedNoteUpdates: 0 });
    expect(result.turn).toMatchObject({ state: 'yielded', interruptReason: null });
    expect(result.turn.endedAt).not.toBeNull();
    expect(result.notes.map((n) => n.text)).toEqual(['Plan agreed.']);
    expect(repos.events.list(leadId).map((e) => e.state)).toEqual(['handled', 'handled', 'queued']);
    expect(repos.events.list(leadId)[0]?.handledAt).not.toBeNull();
    expect(repos.turns.active(leadId)).toBeUndefined();
    // The turn ended; nothing says the run did.
    expect(leadStateOf(repos.turns.latest(leadId)?.state ?? null)).toBe('idle');
    expect(store.orch.runs.getById(work.run.id)?.status).toBe('PLANNING');

    // The next turn gets the next generation and the leftover event.
    const next = repos.turns.claim(leadId, work.run.id);
    expect(next.ok && next.turn.generation).toBe(2);
    expect(next.ok && next.events.map((e) => e.id)).toEqual([events[2]!.id]);
  });

  it('refuses a yield for another run, an event the turn did not claim, or a second yield', () => {
    const { repos, leadId, work, store: s } = started();
    const second = ticketWithRun(s, 'Second ticket');
    const events = recordEvents(repos, leadId, work, 2);
    const stranger = recordEvents(repos, leadId, second, 1, 'x')[0]!;
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    repos.turns.markRunning(claim.turn.id);
    const good = { runId: work.run.id, handledEventIds: [events[0]!.id], noteUpdates: [] };

    expect(
      code(() => repos.turns.completeYield(claim.turn.id, { ...good, runId: second.run.id })),
    ).toBe('invalid_input');
    expect(
      code(() =>
        repos.turns.completeYield(claim.turn.id, { ...good, handledEventIds: [stranger.id] }),
      ),
    ).toBe('invalid_input');
    expect(
      code(() => repos.turns.completeYield(claim.turn.id, { ...good, handledEventIds: ['nope'] })),
    ).toBe('invalid_input');
    // None of that changed anything.
    expect(repos.turns.active(leadId)?.state).toBe('running');
    expect(repos.events.counts(leadId).claimed).toBe(2);

    repos.turns.completeYield(claim.turn.id, good);
    expect(code(() => repos.turns.completeYield(claim.turn.id, good))).toBe('conflict');
    expect(code(() => repos.turns.completeYield('no-such-turn', good))).toBe('not_found');
  });

  it('refuses a yield before the session started, and one with an unknown field', () => {
    const { repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    const input = { runId: work.run.id, handledEventIds: [], noteUpdates: [] };
    expect(code(() => repos.turns.completeYield(claim.turn.id, input))).toBe('conflict');
    repos.turns.markRunning(claim.turn.id);
    expect(
      code(() => repos.turns.completeYield(claim.turn.id, { ...input, transcript: 'x' } as never)),
    ).toBe('invalid_input');
  });

  it('is all or nothing: a note over the cap leaves the turn, the events and the notes as they were', () => {
    const { repos, leadId, work } = started();
    const events = recordEvents(repos, leadId, work, 2);
    repos.notes.add(leadId, { text: 'existing', author: 'lead' });
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    repos.turns.markRunning(claim.turn.id);
    const wide = 'x'.repeat(PROJECT_LEAD_NOTE_MAX_CHARS);
    const noteUpdates = Array.from({ length: 9 }, () => ({
      op: 'add' as const,
      text: wide,
      sources: [],
    }));
    const version = repos.leads.getById(leadId)?.memoryVersion;
    expect(
      code(() =>
        repos.turns.completeYield(claim.turn.id, {
          runId: work.run.id,
          handledEventIds: events.map((e) => e.id),
          noteUpdates,
        }),
      ),
    ).toBe('invalid_input');
    expect(repos.turns.active(leadId)?.state).toBe('running');
    expect(repos.events.counts(leadId)).toEqual({ queued: 0, claimed: 2, blocked: 0 });
    expect(repos.notes.list(leadId).map((n) => n.text)).toEqual(['existing']);
    expect(repos.leads.getById(leadId)?.memoryVersion).toBe(version);
  });
});

describe('a turn that does not yield', () => {
  it('is interrupted: its events go back, and a late exit never undoes a yield', () => {
    const { repos, leadId, work } = started();
    const [event] = recordEvents(repos, leadId, work, 1);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    repos.turns.markRunning(claim.turn.id);
    const ended = repos.turns.interrupt(claim.turn.id, 'the session ended without yielding');
    expect(ended).toMatchObject({
      state: 'interrupted',
      interruptReason: 'the session ended without yielding',
    });
    expect(ended?.endedAt).not.toBeNull();
    expect(repos.events.list(leadId)[0]).toMatchObject({
      id: event!.id,
      state: 'queued',
      attempts: 1,
    });
    expect(leadStateOf(repos.turns.latest(leadId)?.state ?? null)).toBe('interrupted');
    // An interrupt of an interrupted turn changes nothing.
    expect(repos.turns.interrupt(claim.turn.id, 'again')?.interruptReason).toBe(
      'the session ended without yielding',
    );

    const retry = repos.turns.claim(leadId, work.run.id);
    if (!retry.ok) throw new Error('no claim');
    repos.turns.markRunning(retry.turn.id);
    repos.turns.completeYield(retry.turn.id, {
      runId: work.run.id,
      handledEventIds: [event!.id],
      noteUpdates: [],
    });
    expect(repos.turns.interrupt(retry.turn.id, 'a late exit')?.state).toBe('yielded');
    expect(repos.turns.interrupt('no-such-turn', 'x')).toBeUndefined();
    expect(code(() => repos.turns.interrupt(retry.turn.id, ''))).toBe('invalid_input');
  });

  it('gives the try back when the owner switched the lead off, so a batch is never blocked by it', () => {
    const { repos, leadId, work } = started();
    const [event] = recordEvents(repos, leadId, work, 1);
    for (let i = 0; i < 4; i++) {
      const claim = repos.turns.claim(leadId, work.run.id);
      if (!claim.ok) throw new Error(`no claim ${i}`);
      repos.turns.markRunning(claim.turn.id);
      repos.turns.interrupt(claim.turn.id, LEAD_OFF_REASON);
    }
    expect(repos.events.list(leadId)[0]).toMatchObject({
      id: event!.id,
      state: 'queued',
      attempts: 0,
    });
  });

  it('blocks an event after its third try, until the owner continues', () => {
    const { repos, leadId, work } = started();
    const [event] = recordEvents(repos, leadId, work, 1);
    for (let attempt = 1; attempt <= PROJECT_LEAD_MAX_EVENT_ATTEMPTS; attempt += 1) {
      const claim = repos.turns.claim(leadId, work.run.id);
      if (!claim.ok) throw new Error(`no claim on try ${attempt}`);
      expect(claim.events[0]?.attempts).toBe(attempt);
      repos.turns.interrupt(claim.turn.id, 'failed');
    }
    expect(repos.events.list(leadId)[0]).toMatchObject({
      id: event!.id,
      state: 'blocked',
      attempts: 3,
    });
    expect(repos.events.counts(leadId)).toEqual({ queued: 0, claimed: 0, blocked: 1 });
    expect(repos.turns.claim(leadId, work.run.id)).toEqual({ ok: false, reason: 'no_events' });

    expect(repos.turns.continueLead(leadId)).toEqual({ requeued: 1 });
    expect(repos.events.list(leadId)[0]).toMatchObject({ state: 'queued', attempts: 0 });
    expect(repos.turns.claim(leadId, work.run.id).ok).toBe(true);
  });

  it('blocks an event the lead was given three times and never named', () => {
    const { repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    for (let i = 0; i < PROJECT_LEAD_MAX_EVENT_ATTEMPTS; i += 1) {
      const claim = repos.turns.claim(leadId, work.run.id);
      if (!claim.ok) throw new Error('no claim');
      repos.turns.markRunning(claim.turn.id);
      repos.turns.completeYield(claim.turn.id, {
        runId: work.run.id,
        handledEventIds: [],
        noteUpdates: [],
      });
    }
    expect(repos.events.counts(leadId)).toEqual({ queued: 0, claimed: 0, blocked: 1 });
  });

  it('keeps only the latest turns on record', () => {
    const { repos, leadId, work, store: s } = started();
    for (let i = 0; i < PROJECT_LEAD_KEPT_TURNS + 5; i += 1) {
      recordEvents(repos, leadId, work, 1, `t${i}`);
      const claim = repos.turns.claim(leadId, work.run.id);
      if (!claim.ok) throw new Error('no claim');
      repos.turns.interrupt(claim.turn.id, 'x');
      // Park the event so the next loop's claim gets only its own.
      repos.events.drop(
        leadId,
        claim.events.map((e) => e.id),
      );
    }
    expect(count(s.db, 'project_lead_turns')).toBe(PROJECT_LEAD_KEPT_TURNS);
    expect(repos.turns.latest(leadId)?.generation).toBe(PROJECT_LEAD_KEPT_TURNS + 5);
  });
});

describe('a restart', () => {
  it('interrupts what was running, keeps memory and queue, and waits for the owner', () => {
    const path = join(tempDir(), 'restart.sqlite');
    const first = setupWorkspace({ path });
    const before = leadRepos(first.db);
    const lead = before.leads.setEnabled(first.projectId, true).id;
    const work = ticketWithRun(first);
    before.notes.add(lead, { text: 'Remember this.', author: 'lead' });
    const events = recordEvents(before, lead, work, 4);
    const running = before.turns.claim(lead, work.run.id, { limit: 2 });
    if (!running.ok) throw new Error('no claim');
    before.turns.markRunning(running.turn.id);
    first.db.close();

    const db = openDatabase(path);
    try {
      const repos = leadRepos(db);
      expect(repos.turns.recoverInterrupted('the app restarted')).toBe(1);
      expect(repos.turns.recoverInterrupted('the app restarted')).toBe(0);
      expect(repos.turns.get(running.turn.id)).toMatchObject({
        state: 'interrupted',
        interruptReason: 'the app restarted',
      });
      expect(repos.leads.getById(lead)?.needsContinue).toBe(true);
      expect(repos.notes.list(lead).map((n) => n.text)).toEqual(['Remember this.']);
      expect(repos.events.list(lead).map((e) => [e.id, e.state])).toEqual(
        events.map((e) => [e.id, 'queued']),
      );
      // Nothing relaunches by itself.
      expect(repos.turns.claim(lead, work.run.id)).toEqual({ ok: false, reason: 'needs_continue' });
      expect(repos.turns.continueLead(lead)).toEqual({ requeued: 0 });
      expect(repos.leads.getById(lead)?.needsContinue).toBe(false);
      expect(repos.turns.claim(lead, work.run.id).ok).toBe(true);
    } finally {
      db.close();
    }
  });

  it("interrupts a turn that had not started its session, and every lead's turn", () => {
    const { store, repos, leadId, work } = started();
    const other = anotherProject(store);
    const otherLead = repos.leads.setEnabled(other, true).id;
    const theirs = ticketWithRun({ ...store, projectId: other }, 'Elsewhere');
    recordEvents(repos, leadId, work, 1);
    recordEvents(repos, otherLead, theirs, 1);
    const a = repos.turns.claim(leadId, work.run.id);
    const b = repos.turns.claim(otherLead, theirs.run.id);
    if (!a.ok || !b.ok) throw new Error('no claim');
    repos.turns.markRunning(b.turn.id);
    repos.turns.markYielding(b.turn.id);
    expect(repos.turns.recoverInterrupted('the app restarted')).toBe(2);
    expect(repos.turns.get(a.turn.id)?.state).toBe('interrupted');
    expect(repos.turns.get(b.turn.id)?.state).toBe('interrupted');
    expect(repos.leads.getById(leadId)?.needsContinue).toBe(true);
    expect(repos.leads.getById(otherLead)?.needsContinue).toBe(true);
  });

  it('leaves a yielded turn alone and needs no Continue when nothing was running', () => {
    const { repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    repos.turns.markRunning(claim.turn.id);
    repos.turns.completeYield(claim.turn.id, {
      runId: work.run.id,
      handledEventIds: claim.events.map((e) => e.id),
      noteUpdates: [],
    });
    expect(repos.turns.recoverInterrupted('the app restarted')).toBe(0);
    expect(repos.turns.get(claim.turn.id)?.state).toBe('yielded');
    expect(repos.leads.getById(leadId)?.needsContinue).toBe(false);
  });
});

describe('turn transitions', () => {
  it('go ready, running, yielding in that order and no other', () => {
    const { repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    const id = claim.turn.id;
    expect(code(() => repos.turns.markYielding(id))).toBe('conflict');
    expect(repos.turns.markRunning(id, null).state).toBe('running');
    expect(code(() => repos.turns.markRunning(id))).toBe('conflict');
    expect(repos.turns.markYielding(id).state).toBe('yielding');
    expect(code(() => repos.turns.markYielding(id))).toBe('conflict');
    expect(code(() => repos.turns.markRunning('no-such-turn'))).toBe('not_found');
  });

  it('record the lead agent that serves a turn', () => {
    const { repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    expect(repos.turns.markRunning(claim.turn.id, work.lead.id).agentRunId).toBe(work.lead.id);
  });
});

describe('questions', () => {
  it('are asked, answered, delivered and deleted', () => {
    const { repos, leadId, work } = started();
    const asked = repos.questions.add(leadId, {
      ticketId: work.ticket.id,
      runId: work.run.id,
      askedByAgentRunId: work.helper.id,
      recipient: 'owner',
      question: 'Which database?',
    });
    expect(asked).toMatchObject({
      state: 'open',
      answer: null,
      delivery: 'pending',
      answeredAt: null,
      recipient: 'owner',
    });
    const answered = repos.questions.answer(leadId, asked.id, 'Postgres.');
    expect(answered).toMatchObject({ state: 'resolved', answer: 'Postgres.', delivery: 'pending' });
    expect(answered?.answeredAt).not.toBeNull();
    expect(repos.questions.setDelivery(leadId, asked.id, 'delivered')?.delivery).toBe('delivered');
    expect(repos.questions.list(leadId, { state: 'open' })).toEqual([]);
    expect(repos.questions.list(leadId)).toHaveLength(1);
    expect(repos.questions.remove(leadId, asked.id)).toBe(true);
    expect(repos.questions.remove(leadId, asked.id)).toBe(false);
  });

  it('answer an open question once, and cancel only an open one', () => {
    const { repos, leadId } = started();
    const q = repos.questions.add(leadId, { recipient: 'lead', question: 'Ready?' });
    expect(repos.questions.cancel(leadId, q.id)?.state).toBe('cancelled');
    expect(code(() => repos.questions.answer(leadId, q.id, 'yes'))).toBe('conflict');
    expect(code(() => repos.questions.cancel(leadId, q.id))).toBe('conflict');
    expect(repos.questions.answer(leadId, 'no-such-question', 'x')).toBeUndefined();
    const open = repos.questions.add(leadId, { recipient: 'owner', question: 'Again?' });
    repos.questions.answer(leadId, open.id, 'once');
    expect(code(() => repos.questions.answer(leadId, open.id, 'twice'))).toBe('conflict');
    expect(repos.questions.get(leadId, open.id)?.answer).toBe('once');
  });

  it('keep to 20 open at once and refuse a 21st instead of dropping one', () => {
    const { repos, leadId } = started();
    for (let i = 0; i < PROJECT_LEAD_MAX_OPEN_QUESTIONS; i += 1) {
      repos.questions.add(leadId, { recipient: 'owner', question: `Question ${i}?` });
    }
    expect(
      code(() => repos.questions.add(leadId, { recipient: 'owner', question: 'One more?' })),
    ).toBe('invalid_input');
    expect(repos.questions.list(leadId, { state: 'open' })).toHaveLength(
      PROJECT_LEAD_MAX_OPEN_QUESTIONS,
    );
    const [newest] = repos.questions.list(leadId);
    repos.questions.answer(leadId, newest!.id, 'done');
    repos.questions.add(leadId, { recipient: 'owner', question: 'Now there is room?' });
  });

  it('keep the newest 50 closed ones and never remove an open one', () => {
    const { repos, leadId } = started();
    const open = repos.questions.add(leadId, { recipient: 'owner', question: 'Still open?' });
    for (let i = 0; i < PROJECT_LEAD_MAX_CLOSED_QUESTIONS + 5; i += 1) {
      const q = repos.questions.add(leadId, { recipient: 'owner', question: `Closed ${i}?` });
      repos.questions.answer(leadId, q.id, 'ok');
    }
    const closed = repos.questions.list(leadId).filter((q) => q.state !== 'open');
    expect(closed).toHaveLength(PROJECT_LEAD_MAX_CLOSED_QUESTIONS);
    expect(closed[0]?.question).toBe(`Closed ${PROJECT_LEAD_MAX_CLOSED_QUESTIONS + 4}?`);
    expect(closed.at(-1)?.question).toBe('Closed 5?');
    expect(repos.questions.get(leadId, open.id)?.state).toBe('open');
  });

  it('refuse blank text, over-long text, an unknown recipient and a bad delivery', () => {
    const { repos, leadId } = started();
    for (const question of ['', '  ', 'q'.repeat(1001), 'a\u0000b']) {
      expect(code(() => repos.questions.add(leadId, { recipient: 'owner', question }))).toBe(
        'invalid_input',
      );
    }
    expect(
      code(() => repos.questions.add(leadId, { recipient: 'agent' as never, question: 'Who?' })),
    ).toBe('invalid_input');
    const q = repos.questions.add(leadId, { recipient: 'owner', question: 'Fine?' });
    expect(code(() => repos.questions.answer(leadId, q.id, ''))).toBe('invalid_input');
    expect(code(() => repos.questions.answer(leadId, q.id, 'a'.repeat(2001)))).toBe(
      'invalid_input',
    );
    expect(code(() => repos.questions.setDelivery(leadId, q.id, 'lost' as never))).toBe(
      'invalid_input',
    );
    expect(repos.questions.get(leadId, q.id)?.state).toBe('open');
  });

  it('refuse a run or ticket of another project and belong to their lead', () => {
    const { store, repos, leadId, work } = started();
    const other = anotherProject(store);
    const theirs = ticketWithRun({ ...store, projectId: other }, 'Elsewhere');
    expect(
      code(() =>
        repos.questions.add(leadId, {
          ticketId: theirs.ticket.id,
          recipient: 'owner',
          question: 'Cross?',
        }),
      ),
    ).toBe('invalid_input');
    expect(
      code(() =>
        repos.questions.add(leadId, {
          runId: 'no-such-run',
          recipient: 'owner',
          question: 'Gone?',
        }),
      ),
    ).toBe('not_found');
    const q = repos.questions.add(leadId, {
      ticketId: work.ticket.id,
      recipient: 'owner',
      question: 'Mine?',
    });
    const otherLead = repos.leads.ensure(other).id;
    expect(repos.questions.get(otherLead, q.id)).toBeUndefined();
    expect(repos.questions.remove(otherLead, q.id)).toBe(false);
    expect(repos.questions.answer(otherLead, q.id, 'hijack')).toBeUndefined();
  });
});

describe('start requests: the queue and several admitted at once', () => {
  it('queue in order with origin and column, admit several, release each when its run is over', () => {
    const { store, repos, leadId, work } = started();
    const second = ticketWithRun(store, 'Second ticket');
    const third = ticketWithRun(store, 'Third ticket');
    const a = repos.startRequests.enqueue(leadId, work.ticket.id, {
      approvalMode: 'auto-edits',
    });
    const b = repos.startRequests.enqueue(leadId, second.ticket.id, {}, { origin: 'chat' });
    const c = repos.startRequests.enqueue(
      leadId,
      third.ticket.id,
      {},
      { origin: 'intake', queuedFromColumn: 'BACKLOG' },
    );
    expect(repos.startRequests.list(leadId).map((r) => r.ticketId)).toEqual([
      work.ticket.id,
      second.ticket.id,
      third.ticket.id,
    ]);
    expect(a).toMatchObject({
      options: { approvalMode: 'auto-edits' },
      origin: 'board',
      queuedFromColumn: 'READY',
      admittedBy: null,
      runId: null,
    });
    expect(b).toMatchObject({ options: {}, origin: 'chat' });
    expect(c).toMatchObject({ origin: 'intake', queuedFromColumn: 'BACKLOG' });
    expect(repos.startRequests.queuedFor(leadId, second.ticket.id)?.id).toBe(b.id);

    expect(repos.startRequests.admit(leadId, a.id, 'lead', 'Smallest change first.')).toMatchObject(
      {
        state: 'admitted',
        admittedBy: 'lead',
        reason: 'Smallest change first.',
      },
    );
    // Several at once: the table does not cap them; the server's capacity does.
    expect(repos.startRequests.admit(leadId, b.id, 'fallback')).toMatchObject({
      admittedBy: 'fallback',
    });
    expect(repos.startRequests.admitted(leadId).map((r) => r.id)).toEqual([a.id, b.id]);
    expect(repos.startRequests.queuedFor(leadId, second.ticket.id)).toBeUndefined();
    expect(repos.startRequests.attachRun(leadId, a.id, work.run.id)?.runId).toBe(work.run.id);

    // A release keeps the lead's reason unless it brings one.
    expect(repos.startRequests.release(leadId, a.id, 'finished')).toMatchObject({
      state: 'finished',
      reason: 'Smallest change first.',
    });
    repos.startRequests.release(leadId, b.id, 'discarded', 'The owner discarded the ticket.');
    expect(repos.startRequests.get(leadId, b.id)).toMatchObject({
      state: 'discarded',
      reason: 'The owner discarded the ticket.',
    });
    expect(repos.startRequests.admitted(leadId)).toEqual([]);
  });

  it('refuse an unknown origin, admitter or column, and an admission of a request that is not queued', () => {
    const { repos, leadId, work } = started();
    expect(
      code(() =>
        repos.startRequests.enqueue(leadId, work.ticket.id, {}, { origin: 'agent' as never }),
      ),
    ).toBe('invalid_input');
    expect(
      code(() =>
        repos.startRequests.enqueue(leadId, work.ticket.id, {}, { queuedFromColumn: 'X' as never }),
      ),
    ).toBe('invalid_input');
    const r = repos.startRequests.enqueue(leadId, work.ticket.id);
    expect(code(() => repos.startRequests.admit(leadId, r.id, 'model' as never))).toBe(
      'invalid_input',
    );
    repos.startRequests.admit(leadId, r.id, 'owner');
    expect(code(() => repos.startRequests.admit(leadId, r.id, 'lead'))).toBe('conflict');
    expect(repos.startRequests.admit(leadId, 'no-such-request', 'lead')).toBeUndefined();
  });

  it('refuse a ticket that already waits, and let it wait again after it was cancelled', () => {
    const { repos, leadId, work } = started();
    const first = repos.startRequests.enqueue(leadId, work.ticket.id);
    expect(code(() => repos.startRequests.enqueue(leadId, work.ticket.id))).toBe('conflict');
    expect(repos.startRequests.cancel(leadId, first.id, 'No longer wanted.')?.state).toBe(
      'cancelled',
    );
    expect(code(() => repos.startRequests.cancel(leadId, first.id))).toBe('conflict');
    expect(repos.startRequests.enqueue(leadId, work.ticket.id).state).toBe('queued');
    expect(repos.startRequests.cancel(leadId, 'no-such-request')).toBeUndefined();
  });

  it('cancel only a queued request, and release only an admitted one', () => {
    const { repos, leadId, work } = started();
    const r = repos.startRequests.enqueue(leadId, work.ticket.id);
    expect(code(() => repos.startRequests.release(leadId, r.id, 'finished'))).toBe('conflict');
    repos.startRequests.admit(leadId, r.id, 'lead');
    expect(code(() => repos.startRequests.cancel(leadId, r.id))).toBe('conflict');
    repos.startRequests.release(leadId, r.id, 'finished');
    expect(code(() => repos.startRequests.release(leadId, r.id, 'discarded'))).toBe('conflict');
  });

  it('allow several admitted requests per lead since 0029, and check origin and admitted_by', () => {
    // ADR-0048 §1: the lead runs several tickets at once; the server counts them against the
    // machine's capacity in the admission's transaction, so the table no longer caps them at one.
    const { store, leadId, work } = started();
    const second = ticketWithRun(store, 'Second ticket');
    const raw = (id: string, ticketId: string, extra = '', values = '') =>
      store.db.connection
        .prepare(
          `INSERT INTO project_lead_start_requests (id, lead_id, ticket_id, state, created_at, updated_at${extra})
           VALUES (?, ?, ?, 'admitted', 'x', 'x'${values})`,
        )
        .run(id, leadId, ticketId);
    raw('a', work.ticket.id);
    raw('b', second.ticket.id);
    expect(count(store.db, 'project_lead_start_requests')).toBe(2);
    const third = ticketWithRun(store, 'Third ticket');
    expect(() => raw('c', third.ticket.id, ', origin', ", 'agent'")).toThrow(/CHECK/);
    expect(() => raw('d', third.ticket.id, ', admitted_by', ", 'model'")).toThrow(/CHECK/);
    raw('e', third.ticket.id, ', origin, admitted_by', ", 'intake', 'fallback'");
  });

  it('refuse a ticket of another project, options core refuses, and an unknown ticket', () => {
    const { store, repos, leadId } = started();
    const other = anotherProject(store);
    const theirs = ticketWithRun({ ...store, projectId: other }, 'Elsewhere');
    expect(code(() => repos.startRequests.enqueue(leadId, theirs.ticket.id))).toBe('invalid_input');
    expect(code(() => repos.startRequests.enqueue(leadId, 'no-such-ticket'))).toBe('not_found');
    expect(
      code(() => repos.startRequests.enqueue(leadId, theirs.ticket.id, { maxReworkRounds: -1 })),
    ).toBe('invalid_input');
    expect(count(store.db, 'project_lead_start_requests')).toBe(0);
  });
});

describe('what is removed with a run or a ticket', () => {
  it('removes a run and its project while a turn names an agent of that run', () => {
    const { store, repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    repos.turns.markRunning(claim.turn.id, work.lead.id);
    store.db.connection.prepare('DELETE FROM orchestration_runs WHERE id = ?').run(work.run.id);
    expect(repos.turns.get(claim.turn.id)).toMatchObject({ runId: null });
    expect(() => store.repos.projects.removeWithHistory(store.projectId)).not.toThrow();
    expect(count(store.db, 'project_lead_turns')).toBe(0);
  });

  it('still refuses a foreign agent on a turn whose run is gone', () => {
    const { store, repos, leadId, work } = started();
    const other = anotherProject(store);
    const theirs = ticketWithRun({ ...store, projectId: other }, 'Elsewhere');
    recordEvents(repos, leadId, work, 1);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    expect(() =>
      store.db.connection
        .prepare('UPDATE project_lead_turns SET run_id = NULL, agent_run_id = ? WHERE id = ?')
        .run(theirs.lead.id, claim.turn.id),
    ).toThrow(/agent run of the run/);
  });

  it('removes its events and start requests, and keeps the turn that served it without a run', () => {
    const { store, repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 2);
    repos.startRequests.enqueue(leadId, work.ticket.id);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    repos.questions.add(leadId, {
      ticketId: work.ticket.id,
      runId: work.run.id,
      recipient: 'owner',
      question: 'Why?',
    });
    store.db.connection.prepare('DELETE FROM orchestration_runs WHERE id = ?').run(work.run.id);
    expect(count(store.db, 'project_lead_events')).toBe(0);
    expect(count(store.db, 'project_lead_questions')).toBe(0);
    expect(repos.turns.get(claim.turn.id)).toMatchObject({ runId: null });
    store.db.connection.prepare('DELETE FROM tickets WHERE id = ?').run(work.ticket.id);
    expect(count(store.db, 'project_lead_start_requests')).toBe(0);
  });
});

describe('round 2: updates are held to the rules of inserts', () => {
  function two() {
    const s = started();
    const other = anotherProject(s.store);
    const theirs = ticketWithRun({ ...s.store, projectId: other }, 'Elsewhere');
    const sibling = ticketWithRun(s.store, 'Second ticket');
    return { ...s, theirs, sibling, otherLead: s.repos.leads.ensure(other).id };
  }

  describe('a start request and its run', () => {
    it('takes only a run of its own ticket, in the repository and in the database', () => {
      const { store, repos, leadId, work, theirs, sibling } = two();
      const request = repos.startRequests.enqueue(leadId, work.ticket.id);
      repos.startRequests.admit(leadId, request.id, 'lead');
      expect(code(() => repos.startRequests.attachRun(leadId, request.id, theirs.run.id))).toBe(
        'invalid_input',
      );
      expect(code(() => repos.startRequests.attachRun(leadId, request.id, sibling.run.id))).toBe(
        'invalid_input',
      );
      expect(code(() => repos.startRequests.attachRun(leadId, request.id, 'no-such-run'))).toBe(
        'not_found',
      );
      expect(repos.startRequests.get(leadId, request.id)?.runId).toBeNull();
      const raw = (run: string) => () =>
        store.db.connection
          .prepare('UPDATE project_lead_start_requests SET run_id = ? WHERE id = ?')
          .run(run, request.id);
      expect(raw(theirs.run.id)).toThrow(/own ticket|own project/);
      expect(raw(sibling.run.id)).toThrow(/own ticket|own project/);
      expect(repos.startRequests.attachRun(leadId, request.id, work.run.id)?.runId).toBe(
        work.run.id,
      );
    });

    it('cannot be given another ticket or another run by a raw update or insert', () => {
      const { store, repos, leadId, work, theirs, sibling } = two();
      const request = repos.startRequests.enqueue(leadId, work.ticket.id);
      const update = (column: string, value: string) => () =>
        store.db.connection
          .prepare(`UPDATE project_lead_start_requests SET ${column} = ? WHERE id = ?`)
          .run(value, request.id);
      expect(update('ticket_id', theirs.ticket.id)).toThrow(/own project/);
      const insert = () =>
        store.db.connection
          .prepare(
            `INSERT INTO project_lead_start_requests (id, lead_id, ticket_id, run_id, created_at, updated_at)
             VALUES ('raw', ?, ?, ?, 'x', 'x')`,
          )
          .run(leadId, sibling.ticket.id, work.run.id);
      expect(insert).toThrow(/own ticket/);
    });
  });

  describe('the agent that asked, and the agent of a turn', () => {
    it('is an agent of the same project, and of the run the question names', () => {
      const { store, repos, leadId, work, theirs, sibling } = two();
      const ask =
        (agent: string, runId = work.run.id) =>
        () =>
          repos.questions.add(leadId, {
            runId,
            askedByAgentRunId: agent,
            recipient: 'owner',
            question: 'Who?',
          });
      expect(code(ask(theirs.helper.id))).toBe('invalid_input');
      expect(code(ask(sibling.helper.id))).toBe('invalid_input');
      expect(code(ask('no-such-agent'))).toBe('not_found');
      expect(
        code(() =>
          repos.questions.add(leadId, {
            ticketId: sibling.ticket.id,
            runId: work.run.id,
            recipient: 'owner',
            question: 'Mismatch?',
          }),
        ),
      ).toBe('invalid_input');
      expect(ask(work.helper.id)()).toMatchObject({ askedByAgentRunId: work.helper.id });

      const q = repos.questions.list(leadId)[0]!;
      const raw = (agent: string) => () =>
        store.db.connection
          .prepare('UPDATE project_lead_questions SET asked_by_agent_run_id = ? WHERE id = ?')
          .run(agent, q.id);
      expect(raw(theirs.helper.id)).toThrow(/agent of that run/);
      expect(raw(sibling.helper.id)).toThrow(/agent of that run/);
      expect(() =>
        store.db.connection
          .prepare(
            `INSERT INTO project_lead_questions (id, lead_id, run_id, asked_by_agent_run_id, recipient, question, created_at)
               VALUES ('raw', ?, ?, ?, 'owner', 'q', 'x')`,
          )
          .run(leadId, work.run.id, theirs.helper.id),
      ).toThrow(/agent of that run/);
    });

    it('takes a turn only an agent of the run it serves', () => {
      const { store, repos, leadId, work, theirs, sibling } = two();
      recordEvents(repos, leadId, work, 1);
      const claim = repos.turns.claim(leadId, work.run.id);
      if (!claim.ok) throw new Error('no claim');
      expect(code(() => repos.turns.markRunning(claim.turn.id, theirs.lead.id))).toBe(
        'invalid_input',
      );
      expect(code(() => repos.turns.markRunning(claim.turn.id, sibling.lead.id))).toBe(
        'invalid_input',
      );
      expect(code(() => repos.turns.markRunning(claim.turn.id, 'no-such-agent'))).toBe('not_found');
      expect(repos.turns.get(claim.turn.id)?.state).toBe('ready');
      const raw = (agent: string) => () =>
        store.db.connection
          .prepare('UPDATE project_lead_turns SET agent_run_id = ? WHERE id = ?')
          .run(agent, claim.turn.id);
      expect(raw(theirs.lead.id)).toThrow(/agent run of the run/);
      expect(raw(sibling.lead.id)).toThrow(/agent run of the run/);
      expect(() =>
        store.db.connection
          .prepare(
            `INSERT INTO project_lead_turns (id, lead_id, run_id, agent_run_id, state, generation, started_at, updated_at)
               VALUES ('raw', ?, ?, ?, 'ready', 99, 'x', 'x')`,
          )
          .run(leadId, work.run.id, theirs.lead.id),
      ).toThrow(/agent run of the run/);
      expect(repos.turns.markRunning(claim.turn.id, work.lead.id).agentRunId).toBe(work.lead.id);
    });
  });

  describe('question counts in the database', () => {
    const insertQuestion = (s: ReturnType<typeof two>, n: number, state = 'open') =>
      s.store.db.connection
        .prepare(
          `INSERT INTO project_lead_questions (id, lead_id, recipient, question, state, answer, answered_at, created_at)
           VALUES (?, ?, 'owner', 'q', ?, ?, ?, ?)`,
        )
        .run(
          `rq-${n}-${state}`,
          s.leadId,
          state,
          state === 'open' ? null : 'a',
          state === 'open' ? null : 'x',
          `2026-12-24T10:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`,
        );

    it('allow 20 open ones and refuse a 21st, however it is written', () => {
      const s = two();
      for (let i = 0; i < PROJECT_LEAD_MAX_OPEN_QUESTIONS; i += 1) insertQuestion(s, i);
      expect(() => insertQuestion(s, 99)).toThrow(/at most 20 open/);
      expect(s.repos.questions.list(s.leadId, { state: 'open' })).toHaveLength(20);
    });

    it('refuse to reopen a closed question when 20 are open', () => {
      const s = two();
      insertQuestion(s, 0, 'resolved');
      for (let i = 1; i <= PROJECT_LEAD_MAX_OPEN_QUESTIONS; i += 1) insertQuestion(s, i);
      expect(() =>
        s.store.db.connection
          .prepare("UPDATE project_lead_questions SET state = 'open' WHERE id = 'rq-0-resolved'")
          .run(),
      ).toThrow(/at most 20 open/);
    });

    it('keep the newest 50 closed ones, on insert and on closing, and never an open one', () => {
      const s = two();
      for (let i = 0; i < 60; i += 1) insertQuestion(s, i + 1, 'resolved');
      const closed = () =>
        s.store.db.connection
          .prepare(
            "SELECT id FROM project_lead_questions WHERE state <> 'open' ORDER BY created_at",
          )
          .pluck()
          .all() as string[];
      expect(closed()).toHaveLength(PROJECT_LEAD_MAX_CLOSED_QUESTIONS);
      expect(closed()[0]).toBe('rq-11-resolved');
      // Closing by a raw update prunes too.
      for (let i = 0; i < 5; i += 1) insertQuestion(s, 100 + i);
      s.store.db.connection
        .prepare(
          "UPDATE project_lead_questions SET state = 'cancelled' WHERE id LIKE 'rq-10_-open'",
        )
        .run();
      expect(closed()).toHaveLength(PROJECT_LEAD_MAX_CLOSED_QUESTIONS);
      expect(s.repos.questions.list(s.leadId, { state: 'open' })).toHaveLength(0);
    });
  });

  describe('rows never move to another lead', () => {
    it('refuses moving a note, so the caps of the destination cannot be skipped', () => {
      const { store, repos, leadId, otherLead } = two();
      for (let i = 0; i < PROJECT_LEAD_MAX_NOTES; i += 1) {
        repos.notes.add(otherLead, { text: 'x'.repeat(200), author: 'lead' });
      }
      const note = repos.notes.add(leadId, { text: 'moving', author: 'lead' });
      expect(() =>
        store.db.connection
          .prepare('UPDATE project_lead_notes SET lead_id = ? WHERE id = ?')
          .run(otherLead, note.id),
      ).toThrow(/cannot move/);
      expect(repos.notes.get(leadId, note.id)?.text).toBe('moving');
      expect(repos.notes.list(otherLead)).toHaveLength(PROJECT_LEAD_MAX_NOTES);
    });

    it('refuses moving an event, a turn, a question or a start request', () => {
      const { store, repos, leadId, otherLead, work } = two();
      const [event] = recordEvents(repos, leadId, work, 1);
      const claim = repos.turns.claim(leadId, work.run.id);
      if (!claim.ok) throw new Error('no claim');
      const question = repos.questions.add(leadId, { recipient: 'owner', question: 'Move?' });
      const request = repos.startRequests.enqueue(leadId, work.ticket.id);
      const moves: [string, string][] = [
        ['project_lead_events', event!.id],
        ['project_lead_turns', claim.turn.id],
        ['project_lead_questions', question.id],
        ['project_lead_start_requests', request.id],
      ];
      for (const [table, id] of moves) {
        expect(() =>
          store.db.connection
            .prepare(`UPDATE ${table} SET lead_id = ? WHERE id = ?`)
            .run(otherLead, id),
        ).toThrow(/cannot move/);
      }
    });
  });
});

describe('migration 0025 switches every lead off once (ADR-0044 step 6)', () => {
  it('upgrades a 0024 database with a lead on to the same lead off, and keeps its rows', () => {
    const dir = join(tempDir(), 'upto-24');
    mkdirSync(dir);
    for (const m of loadMigrations(DEFAULT_MIGRATIONS_DIR).filter((m) => m.version <= 24)) {
      const name = `${String(m.version).padStart(4, '0')}_${m.name}.sql`;
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, name), join(dir, name));
    }
    const path = join(tempDir(), 'old.sqlite');
    const old = openDatabase(path, { migrationsDir: dir });
    const first = old.connection;
    const ids: string[] = [];
    const oldRepos = leadRepos(old);
    for (const [name, on] of [
      ['one', true],
      ['two', false],
    ] as const) {
      const projectId = createRepositories(old).projects.insert({
        name,
        rootPath: `/home/user/${name}`,
      }).id;
      const lead = oldRepos.leads.setEnabled(projectId, on);
      ids.push(projectId);
      if (on) oldRepos.notes.add(lead.id, { text: 'Prefer small changes.', author: 'lead' });
    }
    expect(
      first.prepare('SELECT enabled FROM project_leads ORDER BY created_at, id').pluck().all(),
    ).toEqual([1, 0]);
    old.close();

    const migrated = openDatabase(path);
    try {
      const repos = leadRepos(migrated);
      // Off for both: the owner switches a lead on again on the Lead page.
      expect(ids.map((id) => repos.leads.get(id)?.enabled)).toEqual([false, false]);
      // Nothing else is lost.
      const lead = repos.leads.get(ids[0] ?? '');
      expect(repos.notes.list(lead?.id ?? '').map((n) => n.text)).toEqual([
        'Prefer small changes.',
      ]);
      // Once: switching a lead on afterwards sticks, and reopening does not undo it.
      repos.leads.setEnabled(ids[0] ?? '', true);
    } finally {
      migrated.close();
    }
    const again = openDatabase(path);
    try {
      expect(leadRepos(again).leads.get(ids[0] ?? '')?.enabled).toBe(true);
    } finally {
      again.close();
    }
  });
});

describe('turn sessions and recent turns (migration 0025, ADR-0044 step 6)', () => {
  it('starts a turn with no session, and notes one once', () => {
    const { repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    expect(claim.turn).toMatchObject({ provider: null, providerSessionId: null });

    expect(repos.turns.recordSession(claim.turn.id, 'claude-code', 'sess-1')).toBe(true);
    expect(repos.turns.get(claim.turn.id)).toMatchObject({
      provider: 'claude-code',
      providerSessionId: 'sess-1',
    });
    // Written once: a second session id for the same turn changes nothing.
    expect(repos.turns.recordSession(claim.turn.id, 'codex', 'sess-2')).toBe(false);
    expect(repos.turns.get(claim.turn.id)).toMatchObject({
      provider: 'claude-code',
      providerSessionId: 'sess-1',
    });
    expect(repos.turns.recordSession('no-such-turn', 'claude-code', 'sess-3')).toBe(false);
  });

  it('refuses an empty or oversized provider or session id', () => {
    const { repos, leadId, work } = started();
    recordEvents(repos, leadId, work, 1);
    const claim = repos.turns.claim(leadId, work.run.id);
    if (!claim.ok) throw new Error('no claim');
    expect(() => repos.turns.recordSession(claim.turn.id, '', 'x')).toThrow();
    expect(() => repos.turns.recordSession(claim.turn.id, 'claude-code', '')).toThrow();
    expect(() =>
      repos.turns.recordSession(claim.turn.id, 'claude-code', 'x'.repeat(201)),
    ).toThrow();
    expect(repos.turns.get(claim.turn.id)?.providerSessionId).toBeNull();
  });

  it('lists the newest turns first and never more than asked for', () => {
    const { repos, leadId, work } = started();
    for (let i = 0; i < 3; i++) {
      recordEvents(repos, leadId, work, 1, `r${i}`);
      const claim = repos.turns.claim(leadId, work.run.id);
      if (!claim.ok) throw new Error('no claim');
      repos.turns.interrupt(claim.turn.id, 'test');
    }
    expect(repos.turns.recent(leadId, 10).map((t) => t.generation)).toEqual([3, 2, 1]);
    expect(repos.turns.recent(leadId, 2).map((t) => t.generation)).toEqual([3, 2]);
    expect(repos.turns.recent(leadId, 0).map((t) => t.generation)).toEqual([3]);
    expect(repos.turns.recent('no-such-lead', 5)).toEqual([]);
  });
});
