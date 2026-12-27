// ADR-0003 follow-up: the backup made before pending migrations change an existing database.
// Temp folders and synthetic migrations only; the owner's data folder is never touched.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  BackupError,
  DEFAULT_BACKUPS_KEPT,
  listBackups,
  openDatabase,
  runMigrations,
  type BackupOptions,
} from '../src/index.js';
import { tempDir } from './helpers.js';

const posix = process.platform !== 'win32';
const mode = (p: string) => statSync(p).mode & 0o777;
const T0 = new Date('2026-12-27T14:05:01.000Z');

const M1 = 'CREATE TABLE a (id INTEGER PRIMARY KEY, note TEXT) STRICT;';
const M2 = 'CREATE TABLE b (id INTEGER PRIMARY KEY) STRICT;';
const M3 = 'CREATE TABLE c (id INTEGER PRIMARY KEY) STRICT;';

function migrations(files: Record<string, string>): string {
  const dir = join(tempDir(), 'migrations');
  mkdirSync(dir);
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return dir;
}

const ONE = { '0001_a.sql': M1 };
const TWO = { ...ONE, '0002_b.sql': M2 };
const THREE = { ...TWO, '0003_c.sql': M3 };

/** An existing database migrated to `files`, with a row of data, then closed. */
function existing(files: Record<string, string>): string {
  const path = join(tempDir(), 'data', 'acp.sqlite');
  const db = openDatabase(path, { migrationsDir: migrations(files) });
  db.connection.prepare('INSERT INTO a (note) VALUES (?)').run('synthetic');
  db.close();
  return path;
}

function backupOptions(dir: string, over: Partial<BackupOptions> = {}): BackupOptions {
  return { dir, now: () => T0, ...over };
}

const versionsIn = (path: string): number[] => {
  const db = new BetterSqlite3(path, { readonly: true });
  try {
    return (
      db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as {
        version: number;
      }[]
    ).map((r) => r.version);
  } finally {
    db.close();
  }
};

describe('backup before migration', () => {
  it('writes one consistent copy with the old schema when migrations are pending', () => {
    const path = existing(ONE);
    const dir = join(tempDir(), 'backups');
    const seen: { path: string; sizeBytes: number; removed: number }[] = [];
    const db = openDatabase(path, {
      migrationsDir: migrations(THREE),
      backup: backupOptions(dir, { onBackup: (i) => seen.push(i) }),
    });
    expect(
      (db.connection.prepare('SELECT max(version) v FROM schema_migrations').get() as { v: number })
        .v,
    ).toBe(3);
    db.close();

    // One file, named for the first pending migration and the UTC time.
    expect(readdirSync(dir)).toEqual(['acp-before-0002-20261227-140501.sqlite']);
    const copy = join(dir, 'acp-before-0002-20261227-140501.sqlite');
    // It opens, has the old schema version and the old data, and none of the new tables.
    expect(versionsIn(copy)).toEqual([1]);
    const c = new BetterSqlite3(copy, { readonly: true });
    expect(c.prepare('SELECT note FROM a').all()).toEqual([{ note: 'synthetic' }]);
    expect(c.prepare("SELECT name FROM sqlite_master WHERE name IN ('b', 'c')").all()).toEqual([]);
    c.close();
    // Path and size only.
    expect(seen).toEqual([{ path: copy, sizeBytes: statSync(copy).size, removed: 0 }]);
  });

  it('is a consistent copy of a live WAL database, not a file copy', () => {
    const path = existing(ONE);
    // A second connection keeps committed rows in the -wal file, unchecked.
    const live = new BetterSqlite3(path);
    live.pragma('journal_mode = WAL');
    live.pragma('wal_autocheckpoint = 0');
    live.prepare('INSERT INTO a (note) VALUES (?)').run('only in the wal');
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
    const dir = join(tempDir(), 'backups');
    openDatabase(path, { migrationsDir: migrations(TWO), backup: backupOptions(dir) }).close();
    live.close();
    const c = new BetterSqlite3(join(dir, readdirSync(dir)[0] as string), { readonly: true });
    expect(c.prepare('SELECT count(*) n FROM a').get()).toEqual({ n: 2 });
    c.close();
  });

  it('makes none when nothing is pending', () => {
    const path = existing(TWO);
    const dir = join(tempDir(), 'backups');
    openDatabase(path, { migrationsDir: migrations(TWO), backup: backupOptions(dir) }).close();
    expect(existsSync(dir)).toBe(false);
  });

  it('makes none for a new database, an empty file, or an in-memory one', () => {
    const dir = join(tempDir(), 'backups');
    const options = { migrationsDir: migrations(TWO), backup: backupOptions(dir) };
    openDatabase(join(tempDir(), 'new', 'acp.sqlite'), options).close();
    const empty = join(tempDir(), 'acp.sqlite');
    writeFileSync(empty, '');
    openDatabase(empty, options).close();
    openDatabase(':memory:', options).close();
    expect(existsSync(dir)).toBe(false);
  });

  it('makes none when migrations are switched off', () => {
    const path = existing(ONE);
    const dir = join(tempDir(), 'backups');
    openDatabase(path, {
      migrate: false,
      migrationsDir: migrations(TWO),
      backup: backupOptions(dir),
    }).close();
    expect(existsSync(dir)).toBe(false);
  });

  it('makes none when the database has an applied migration this build does not know', () => {
    const path = existing(TWO);
    const dir = join(tempDir(), 'backups');
    expect(() =>
      openDatabase(path, { migrationsDir: migrations(ONE), backup: backupOptions(dir) }),
    ).toThrow(/does not know/);
    expect(existsSync(dir)).toBe(false);
  });

  it.runIf(posix)('uses mode 0700 for the folder and 0600 for the file', () => {
    const path = existing(ONE);
    const dir = join(tempDir(), 'backups');
    // A folder that exists with looser permissions is tightened.
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    openDatabase(path, { migrationsDir: migrations(TWO), backup: backupOptions(dir) }).close();
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, readdirSync(dir)[0] as string))).toBe(0o600);
    // A folder it makes is 0700 too.
    const fresh = join(tempDir(), 'x', 'backups');
    const again = existing(ONE);
    openDatabase(again, { migrationsDir: migrations(TWO), backup: backupOptions(fresh) }).close();
    expect(mode(fresh)).toBe(0o700);
  });

  it('keeps the newest 5 automatic backups and never touches other files', () => {
    const dir = join(tempDir(), 'backups');
    mkdirSync(dir, { mode: 0o700 });
    const foreign = [
      'notes.txt',
      'acp-before-12-20260101-000000.sqlite',
      'acp-before-0001-20260101-000000.sqlite.bak',
      'my-acp-before-0001-20260101-000000.sqlite',
      'acp.sqlite',
    ];
    for (const f of foreign) writeFileSync(join(dir, f), 'keep me');
    mkdirSync(join(dir, 'acp-before-0001-20250101-000000.sqlite.d'));
    // Seven old automatic backups, in a scrambled order of creation.
    const old = [3, 1, 7, 5, 2, 6, 4].map((n) => `acp-before-0001-2026010${n}-000000.sqlite`);
    for (const f of old) writeFileSync(join(dir, f), 'old');

    const path = existing(ONE);
    const seen: { removed: number }[] = [];
    openDatabase(path, {
      migrationsDir: migrations(TWO),
      backup: backupOptions(dir, { onBackup: (i) => seen.push(i) }),
    }).close();

    const kept = listBackups(dir);
    expect(DEFAULT_BACKUPS_KEPT).toBe(5);
    expect(kept).toEqual([
      'acp-before-0001-20260104-000000.sqlite',
      'acp-before-0001-20260105-000000.sqlite',
      'acp-before-0001-20260106-000000.sqlite',
      'acp-before-0001-20260107-000000.sqlite',
      'acp-before-0002-20261227-140501.sqlite',
    ]);
    expect(seen[0]?.removed).toBe(3);
    for (const f of foreign) expect(readFileSync(join(dir, f), 'utf8')).toBe('keep me');
    expect(existsSync(join(dir, 'acp-before-0001-20250101-000000.sqlite.d'))).toBe(true);
  });

  it('never prunes the new backup, even when older ones carry later timestamps', () => {
    const dir = join(tempDir(), 'backups');
    mkdirSync(dir, { mode: 0o700 });
    // A clock set back: six backups that sort after the one about to be made.
    const later = [1, 2, 3, 4, 5, 6].map((n) => `acp-before-0001-2030010${n}-000000.sqlite`);
    for (const f of later) writeFileSync(join(dir, f), 'old');

    const path = existing(ONE);
    const made: string[] = [];
    openDatabase(path, {
      migrationsDir: migrations(TWO),
      backup: backupOptions(dir, { onBackup: (i) => made.push(i.path) }),
    }).close();

    expect(made).toHaveLength(1);
    expect(existsSync(made[0] ?? '')).toBe(true);
    const kept = listBackups(dir);
    expect(kept).toHaveLength(DEFAULT_BACKUPS_KEPT);
    expect(kept).toContain('acp-before-0002-20261227-140501.sqlite');
    expect(kept).not.toContain('acp-before-0001-20300101-000000.sqlite');
    expect(kept).not.toContain('acp-before-0001-20300102-000000.sqlite');
  });

  it('refuses a retention count below one before writing anything', () => {
    const dir = join(tempDir(), 'backups');
    const path = existing(ONE);
    for (const keep of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        openDatabase(path, {
          migrationsDir: migrations(TWO),
          backup: backupOptions(dir, { keep }),
        }),
      ).toThrow(/keep must be/);
    }
    expect(listBackups(dir)).toEqual([]);
    expect(versionsIn(path)).toEqual([1]);
  });

  it('does not overwrite a backup made in the same second', () => {
    const dir = join(tempDir(), 'backups');
    const opts = backupOptions(dir);
    for (let i = 0; i < 2; i++) {
      const path = existing(ONE);
      openDatabase(path, { migrationsDir: migrations(TWO), backup: opts }).close();
    }
    expect(readdirSync(dir).sort()).toEqual([
      'acp-before-0002-20261227-140501-2.sqlite',
      'acp-before-0002-20261227-140501.sqlite',
    ]);
  });
});

describe('a backup that cannot be made', () => {
  const unchanged = (path: string): void => {
    expect(versionsIn(path)).toEqual([1]);
    const c = new BetterSqlite3(path, { readonly: true });
    expect(c.prepare("SELECT name FROM sqlite_master WHERE name IN ('b', 'c')").all()).toEqual([]);
    c.close();
  };

  it('stops before any migration when the disk is too full, naming the folder and the space', () => {
    const path = existing(ONE);
    const dir = join(tempDir(), 'backups');
    let error: unknown;
    try {
      openDatabase(path, {
        migrationsDir: migrations(THREE),
        backup: backupOptions(dir, { freeBytes: () => 1024 }),
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(BackupError);
    const message = (error as BackupError).message;
    expect(message).toContain(dir);
    expect(message).toMatch(/free disk space \(needs about \d+ MiB, has 1 MiB\)/);
    expect(message).toContain('Nothing was migrated');
    expect((error as BackupError).code).toBe('backup_failed');
    unchanged(path);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('needs at least the database size plus a margin', () => {
    const path = existing(ONE);
    const size = statSync(path).size;
    const dir = join(tempDir(), 'backups');
    // Exactly the database size is not enough: the margin is extra.
    expect(() =>
      openDatabase(path, {
        migrationsDir: migrations(TWO),
        backup: backupOptions(dir, { freeBytes: () => size }),
      }),
    ).toThrow(BackupError);
    unchanged(path);
    openDatabase(path, {
      migrationsDir: migrations(TWO),
      backup: backupOptions(dir, { freeBytes: () => size + 64 * 1024 * 1024 }),
    }).close();
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it.runIf(posix && process.getuid?.() !== 0)(
    'stops before any migration when the folder cannot be written, and leaves no partial file',
    () => {
      const path = existing(ONE);
      // A file where the backups folder should be.
      const blocked = join(tempDir(), 'blocked');
      writeFileSync(blocked, 'a file, not a folder');
      let error: unknown;
      try {
        openDatabase(path, {
          migrationsDir: migrations(TWO),
          backup: backupOptions(join(blocked, 'backups')),
        });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(BackupError);
      expect((error as BackupError).message).toContain(join(blocked, 'backups'));
      unchanged(path);
    },
  );

  it('removes the partial file and keeps the old backups when the copy fails', () => {
    const path = existing(ONE);
    const dir = join(tempDir(), 'backups');
    mkdirSync(dir, { mode: 0o700 });
    const oldFiles = [1, 2, 3, 4, 5].map((n) => `acp-before-0001-2026010${n}-000000.sqlite`);
    for (const f of oldFiles) writeFileSync(join(dir, f), 'old');
    let error: unknown;
    try {
      openDatabase(path, {
        migrationsDir: migrations(TWO),
        backup: backupOptions(dir, {
          copyInto: (_c, target) => {
            writeFileSync(target, 'half a copy');
            throw new Error('disk error with a secret path /private/x');
          },
        }),
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(BackupError);
    expect((error as BackupError).message).toContain(dir);
    // The cause stays on the error, not in its message.
    expect((error as BackupError).message).not.toContain('/private/x');
    unchanged(path);
    // No partial file, and nothing was pruned because no new backup was made.
    expect(readdirSync(dir).sort()).toEqual(oldFiles);
  });

  it('refuses when every name for this second is taken, and overwrites none', () => {
    const path = existing(ONE);
    const dir = join(tempDir(), 'backups');
    mkdirSync(dir, { mode: 0o700 });
    for (let n = 1; n <= 100; n++) {
      const suffix = n === 1 ? '' : `-${n}`;
      writeFileSync(join(dir, `acp-before-0002-20261227-140501${suffix}.sqlite`), 'taken');
    }
    expect(() =>
      openDatabase(path, { migrationsDir: migrations(TWO), backup: backupOptions(dir) }),
    ).toThrow(BackupError);
    unchanged(path);
    expect(readFileSync(join(dir, 'acp-before-0002-20261227-140501.sqlite'), 'utf8')).toBe('taken');
  });

  it('a failed migration after a good backup keeps the backup', () => {
    const path = existing(ONE);
    const dir = join(tempDir(), 'backups');
    expect(() =>
      openDatabase(path, {
        migrationsDir: migrations({ ...ONE, '0002_bad.sql': 'THIS IS NOT SQL;' }),
        backup: backupOptions(dir),
      }),
    ).toThrow(/migration 2/);
    expect(readdirSync(dir)).toHaveLength(1);
    expect(versionsIn(join(dir, readdirSync(dir)[0] as string))).toEqual([1]);
  });
});

describe('runMigrations beforeApply', () => {
  it('is called once with the pending migrations, after verification, and a throw applies nothing', () => {
    const db = new BetterSqlite3(':memory:');
    const dir = migrations(ONE);
    runMigrations(db, { migrationsDir: dir });
    const calls: { pending: number[]; appliedCount: number }[] = [];
    const two = migrations(THREE);
    expect(() =>
      runMigrations(db, {
        migrationsDir: two,
        beforeApply: (plan) => {
          calls.push({
            pending: plan.pending.map((m) => m.version),
            appliedCount: plan.appliedCount,
          });
          throw new Error('stop');
        },
      }),
    ).toThrow('stop');
    expect(calls).toEqual([{ pending: [2, 3], appliedCount: 1 }]);
    expect(db.prepare('SELECT count(*) n FROM schema_migrations').get()).toEqual({ n: 1 });
    // Nothing pending: not called.
    runMigrations(db, {
      migrationsDir: dir,
      beforeApply: () => calls.push({ pending: [], appliedCount: 0 }),
    });
    expect(calls).toHaveLength(1);
    db.close();
  });
});
