import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DEP_CACHE_KEY_LENGTH, isDepVolumeOf, isLockfileName } from '@acp/core';
import { z } from 'zod';
import { errorFields, silentLogger, type Logger } from '../logger.js';

/**
 * The server's side of the dependency cache (ADR-0045): the cache key from the checkout's
 * lockfiles, and the record of when each cache volume was last used (what the sweep sorts by).
 * Docker commands are `docker.ts`'s; names and argument arrays are core's `dep-cache.ts`.
 */

/** One lockfile above this size means "no cache": a real lockfile is far smaller. */
export const MAX_LOCKFILE_BYTES = 32 * 1024 * 1024;

/**
 * The first 16 hex characters of the sha256 over the repository root's lockfiles, or null when
 * there is no lockfile or one cannot be read safely (not a plain file, too large, unreadable).
 * Each file contributes its name, its length and its bytes, in sorted name order, so the key
 * changes with any lockfile's name or content and not with the order the folder lists them. Only
 * the root is looked at, and a symbolic link is never followed: a lockfile that points elsewhere
 * is a reason for no cache, not a way to read another file.
 */
export async function depCacheKey(
  root: string,
  /** The folder's file names; tests give a different order. */
  list: (folder: string) => Promise<string[]> = readdir,
): Promise<string | null> {
  let names: string[];
  try {
    names = (await list(root)).filter(isLockfileName).sort();
  } catch {
    return null;
  }
  if (names.length === 0) return null;
  const hash = createHash('sha256');
  for (const name of names) {
    const path = join(root, name);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.size > MAX_LOCKFILE_BYTES) return null;
      // O_NOFOLLOW is not portable; the lstat above and reading by the same path are enough here:
      // a swap in between only changes which key is computed, never which file is read outside.
      const handle = await open(path, 'r');
      let content: Buffer;
      try {
        content = await handle.readFile();
      } finally {
        await handle.close();
      }
      hash.update(name).update('\0').update(String(content.length)).update('\0');
      hash.update(content).update('\0');
    } catch {
      return null;
    }
  }
  return hash.digest('hex').slice(0, DEP_CACHE_KEY_LENGTH);
}

/** When each cache volume was last used by a setup run: what the sweep keeps the newest by. */
export interface DepCacheUse {
  touch(volume: string): void;
  lastUsed(volume: string): string | null;
  /** Drops the records of volumes that are gone. */
  forget(volumes: readonly string[]): void;
  /** True when a volume of this project was used: the project may have volumes to remove. */
  hasProject(projectId: string): boolean;
}

const UseFileSchema = z.record(z.string().min(1).max(300), z.iso.datetime());

export interface DepCacheUseOptions {
  /** A JSON file of `{ volume: ISO time }`; without one the record lives in memory only. */
  file?: string;
  now?: () => Date;
  logger?: Logger;
}

export function createDepCacheUse(options: DepCacheUseOptions = {}): DepCacheUse {
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? silentLogger;
  let used: Record<string, string> | null = null;

  function load(): Record<string, string> {
    if (used !== null) return used;
    used = {};
    if (options.file === undefined) return used;
    try {
      const parsed = UseFileSchema.safeParse(JSON.parse(readFileSync(options.file, 'utf8')));
      if (parsed.success) used = parsed.data;
      else logger.log('warn', 'docker.dep_use_invalid', {});
    } catch (error) {
      // No file yet is the usual case; anything else only loses the order, never a volume.
      if ((error as { code?: unknown }).code !== 'ENOENT') {
        logger.log('warn', 'docker.dep_use_unreadable', errorFields(error));
      }
    }
    return used;
  }

  function save(): void {
    if (options.file === undefined || used === null) return;
    try {
      mkdirSync(dirname(options.file), { recursive: true });
      const tmp = `${options.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(used), { mode: 0o600 });
      renameSync(tmp, options.file);
    } catch (error) {
      logger.log('warn', 'docker.dep_use_not_saved', errorFields(error));
    }
  }

  return {
    touch(volume) {
      load()[volume] = now().toISOString();
      save();
    },
    lastUsed: (volume) => load()[volume] ?? null,
    forget(volumes) {
      const record = load();
      let changed = false;
      for (const volume of volumes) {
        if (volume in record) {
          delete record[volume];
          changed = true;
        }
      }
      if (changed) save();
    },
    hasProject: (projectId) => Object.keys(load()).some((v) => isDepVolumeOf(projectId, v)),
  };
}
