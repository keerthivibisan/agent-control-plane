// A live start of an existing database with pending migrations backs it up first; a failed backup
// stops the start before anything is migrated. Temp data folders only, synthetic data.
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BackupError, DEFAULT_MIGRATIONS_DIR, loadMigrations, openDatabase } from '@acp/db';
import { startServer } from '../src/bootstrap.js';
import { loadConfig } from '../src/config.js';
import type { LogFields, Logger } from '../src/logger.js';
import { tempDir } from './helpers.js';

const NOW = new Date('2026-12-27T14:05:01.000Z');

/** A data folder whose database stops at the migration before the newest one. */
function olderDataDir(): { dataDir: string; oldVersion: number; newest: number } {
  const versions = loadMigrations().map((m) => m.version);
  const newest = versions.at(-1) ?? 0;
  const oldVersion = versions.at(-2) ?? 0;
  const partial = join(tempDir(), 'migrations');
  mkdirSync(partial);
  for (const f of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
    const m = /^(\d{4})_/.exec(f);
    if (m !== null && Number(m[1]) <= oldVersion) {
      copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(partial, f));
    }
  }
  const dataDir = tempDir();
  const config = loadConfig({ ACP_MODE: 'live', ACP_DATA_DIR: dataDir });
  openDatabase(config.databasePath, { migrationsDir: partial }).close();
  return { dataDir, oldVersion, newest };
}

const versionOf = (path: string): number => {
  // Opened without migrating: reading a version must not change what it reads.
  const db = openDatabase(path, { migrate: false });
  try {
    return (
      db.connection.prepare('SELECT max(version) v FROM schema_migrations').get() as { v: number }
    ).v;
  } finally {
    db.close();
  }
};

function recorder() {
  const lines: { level: string; message: string; fields: LogFields }[] = [];
  const logger: Logger = {
    log: (level, message, fields = {}) => lines.push({ level, message, fields }),
  };
  return { lines, logger };
}

describe('database backup at start-up', { timeout: 60_000 }, () => {
  it('backs up an existing database with pending migrations, then migrates, and logs path and size', async () => {
    const { dataDir, oldVersion, newest } = olderDataDir();
    const { lines, logger } = recorder();
    const config = loadConfig({
      ACP_MODE: 'live',
      ACP_DATA_DIR: dataDir,
      ACP_POLL_INTERVAL_MS: '60000',
    });
    const server = await startServer({ config, logger, port: 0, now: () => NOW });
    await server.close();

    const dir = join(dataDir, 'backups');
    const files = readdirSync(dir);
    expect(files).toEqual([`acp-before-${String(newest).padStart(4, '0')}-20261227-140501.sqlite`]);
    const copy = join(dir, files[0] as string);
    expect(versionOf(copy)).toBe(oldVersion);
    expect(versionOf(config.databasePath)).toBe(newest);
    const logged = lines.filter((l) => l.message === 'database backed up before migration');
    expect(logged).toHaveLength(1);
    expect(logged[0]?.fields).toEqual({ path: copy, sizeBytes: statSync(copy).size, removed: 0 });
  });

  it('makes no backup on the next start, when nothing is pending', async () => {
    const { dataDir } = olderDataDir();
    const config = loadConfig({
      ACP_MODE: 'live',
      ACP_DATA_DIR: dataDir,
      ACP_POLL_INTERVAL_MS: '60000',
    });
    for (let i = 0; i < 2; i++) {
      const server = await startServer({
        config,
        logger: recorder().logger,
        port: 0,
        now: () => NOW,
      });
      await server.close();
    }
    expect(readdirSync(join(dataDir, 'backups'))).toHaveLength(1);
  });

  it('makes no backup for a new data folder', async () => {
    const dataDir = tempDir();
    const config = loadConfig({
      ACP_MODE: 'live',
      ACP_DATA_DIR: dataDir,
      ACP_POLL_INTERVAL_MS: '60000',
    });
    const server = await startServer({ config, logger: recorder().logger, port: 0 });
    await server.close();
    expect(existsSync(join(dataDir, 'backups'))).toBe(false);
  });

  it('makes no backup in demo mode, whatever the data folder holds', async () => {
    const dataDir = tempDir();
    const config = loadConfig({ ACP_MODE: 'demo', ACP_DATA_DIR: dataDir });
    const server = await startServer({ config, logger: recorder().logger, port: 0 });
    await server.close();
    expect(existsSync(join(dataDir, 'backups'))).toBe(false);
  });

  it('stops the start with a clear error, and migrates nothing, when the backup cannot be made', async () => {
    const { dataDir, oldVersion } = olderDataDir();
    // A file where the backups folder should be.
    writeFileSync(join(dataDir, 'backups'), 'not a folder');
    const config = loadConfig({ ACP_MODE: 'live', ACP_DATA_DIR: dataDir });
    let error: unknown;
    try {
      await startServer({ config, logger: recorder().logger, port: 0 });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(BackupError);
    expect((error as BackupError).message).toContain(join(dataDir, 'backups'));
    expect((error as BackupError).message).toContain('Nothing was migrated');
    expect(versionOf(config.databasePath)).toBe(oldVersion);
  });
});
