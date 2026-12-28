import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  statfsSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { BackupError } from './errors.js';

/**
 * The backup made before pending migrations change an existing database. SQLite's own
 * `VACUUM INTO` writes a consistent copy of the live (WAL) database; the file is never copied as
 * bytes. Pure Node, no network.
 */

export interface BackupOptions {
  /** The folder for the backups (`<data dir>/backups`); created with mode 0700. */
  dir: string;
  /** How many automatic backups to keep. Default 5. */
  keep?: number;
  /** Clock for the file name. */
  now?: () => Date;
  /** Reports a finished backup: path and size only. */
  onBackup?: (info: { path: string; sizeBytes: number; removed: number }) => void;
  /** Free space of a folder in bytes; tests replace it. Default: `statfs`. */
  freeBytes?: (dir: string) => number;
  /** Writes the copy into the empty file at `path`; tests replace it. Default: `VACUUM INTO`. */
  copyInto?: (connection: BetterSqlite3.Database, path: string) => void;
}

export const DEFAULT_BACKUPS_KEPT = 5;
/** The least free space kept beyond the database's own size. */
const MIN_MARGIN_BYTES = 16 * 1024 * 1024;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** `acp-before-0012-20261227-140501.sqlite`, with `-2`… when the same second repeats. */
const NAME = /^acp-before-(\d{4})-(\d{8}-\d{6})(?:-(\d+))?\.sqlite$/;

const MIB = 1024 * 1024;
const mib = (bytes: number): string => `${Math.ceil(bytes / MIB)} MiB`;

function stamp(date: Date): string {
  const iso = date.toISOString(); // 2026-12-27T14:05:01.123Z, UTC
  return `${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}`;
}

function vacuumInto(connection: BetterSqlite3.Database, path: string): void {
  connection.prepare('VACUUM INTO ?').run(path);
}

function defaultFreeBytes(dir: string): number {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/** Size of the database file and its write-ahead log: what a copy may need. */
function liveSize(databasePath: string): number {
  let total = 0;
  for (const suffix of ['', '-wal']) {
    try {
      total += statSync(`${databasePath}${suffix}`).size;
    } catch {
      // No such file (no WAL yet): nothing to count.
    }
  }
  return total;
}

/** The automatic backups in `dir`, oldest first. Foreign files never match. */
export function listBackups(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const key = (name: string): string => {
    const m = NAME.exec(name);
    // Time first, then the repeat counter, then the migration number.
    return `${m?.[2] ?? ''}-${String(m?.[3] ?? 1).padStart(6, '0')}-${m?.[1] ?? ''}`;
  };
  return names.filter((n) => NAME.test(n)).sort((a, b) => key(a).localeCompare(key(b)));
}

/**
 * Writes the backup of `connection`'s database (`databasePath`) before migration `firstPending`
 * and prunes old automatic backups. Throws `BackupError` when it cannot, leaving no partial file.
 */
export function backupBeforeMigration(
  connection: BetterSqlite3.Database,
  databasePath: string,
  firstPending: number,
  options: BackupOptions,
): string {
  const { dir } = options;
  const keep = options.keep ?? DEFAULT_BACKUPS_KEPT;
  if (!Number.isInteger(keep) || keep < 1) {
    throw new RangeError(`keep must be a whole number of at least 1, got ${String(keep)}`);
  }
  const fail = (reason: string, cause?: unknown): BackupError =>
    new BackupError(
      `Cannot back up the database before migration ${String(firstPending).padStart(4, '0')}: ${reason} ` +
        `Backups folder: ${dir}. Nothing was migrated and the database is unchanged.`,
      cause === undefined ? undefined : { cause },
    );

  const size = liveSize(databasePath);
  const need = size + Math.max(MIN_MARGIN_BYTES, Math.ceil(size / 10));
  let created = false;
  let path = '';
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    // A backups folder an earlier version or the owner made may be looser: tighten ours.
    if (process.platform !== 'win32') chmodSync(dir, DIR_MODE);

    const free = (options.freeBytes ?? defaultFreeBytes)(dir);
    if (free < need) {
      throw fail(
        `not enough free disk space (needs about ${mib(need)}, has ${mib(free)}). ` +
          'Free some space or point ACP_DATA_DIR at a larger disk, then start again.',
      );
    }

    const base = `acp-before-${String(firstPending).padStart(4, '0')}-${stamp((options.now ?? (() => new Date()))())}`;
    // 'wx': never overwrite. Created 0600 (a umask can only narrow that) and empty, which is what
    // VACUUM INTO may write to; no other mode is ever on the file.
    for (let n = 1; ; n++) {
      path = join(dir, `${base}${n === 1 ? '' : `-${n}`}.sqlite`);
      try {
        closeSync(openSync(path, 'wx', FILE_MODE));
        created = true;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 100) throw error;
      }
    }
    // The online, consistent copy; a path is bound as a value, never spliced into SQL.
    (options.copyInto ?? vacuumInto)(connection, path);
    const sizeBytes = statSync(path).size;
    if (sizeBytes === 0) throw new Error('the copy is empty');

    // The new copy is never pruned, even if a clock change makes an older backup sort after it:
    // it counts as one of the kept backups, and the others are pruned oldest first.
    const current = basename(path);
    const old = listBackups(dir).filter((name) => name !== current);
    let removed = 0;
    for (const name of old.slice(0, Math.max(0, old.length - (keep - 1)))) {
      try {
        rmSync(join(dir, name));
        removed++;
      } catch {
        // An old backup that cannot be removed does not fail the new one.
      }
    }
    if (!existsSync(path)) throw new Error('the copy disappeared after it was written');
    options.onBackup?.({ path, sizeBytes, removed });
    return path;
  } catch (error) {
    if (created) rmSync(path, { force: true });
    throw error instanceof BackupError
      ? error
      : fail('the copy could not be written. Check that the folder is writable.', error);
  }
}
