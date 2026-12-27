import { existsSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_LOCKFILE_BYTES, createDepCacheUse, depCacheKey } from '../../src/harness/dep-cache.js';
import { tempDir, write } from '../workspace/helpers.js';

/*
 * ADR-0045 §3: the cache key from the checkout's lockfiles, and the record of when each volume was
 * last used. Temp folders only; synthetic content.
 */

const HEX16 = /^[0-9a-f]{16}$/;

describe('depCacheKey', () => {
  it('is null without a lockfile, for an empty folder and a missing one', async () => {
    const root = tempDir('acp-key-');
    write(root, 'package.json', '{}');
    write(root, 'src/index.ts', 'export {};\n');
    expect(await depCacheKey(root)).toBeNull();
    expect(await depCacheKey(join(root, 'nope'))).toBeNull();
  });

  it('is 16 hex characters, the same for the same lockfiles in another folder', async () => {
    const a = tempDir('acp-key-');
    const b = tempDir('acp-key-');
    for (const root of [a, b]) write(root, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
    const key = await depCacheKey(a);
    expect(key).toMatch(HEX16);
    expect(await depCacheKey(b)).toBe(key);
  });

  it('does not depend on the order the files were made in', async () => {
    const a = tempDir('acp-key-');
    const b = tempDir('acp-key-');
    write(a, 'package-lock.json', '{"a":1}');
    write(a, 'requirements.txt', 'flask==3.0\n');
    write(a, 'Cargo.lock', '# c\n');
    write(b, 'Cargo.lock', '# c\n');
    write(b, 'requirements.txt', 'flask==3.0\n');
    write(b, 'package-lock.json', '{"a":1}');
    expect(await depCacheKey(a)).toBe(await depCacheKey(b));
  });

  it('changes with the content, with the name, and with another lockfile', async () => {
    const root = tempDir('acp-key-');
    write(root, 'yarn.lock', 'one\n');
    const one = await depCacheKey(root);
    write(root, 'yarn.lock', 'two\n');
    const two = await depCacheKey(root);
    expect(two).not.toBe(one);

    // The same bytes under another lockfile name are another key.
    const other = tempDir('acp-key-');
    write(other, 'pnpm-lock.yaml', 'two\n');
    expect(await depCacheKey(other)).not.toBe(two);

    // A second lockfile joins the key.
    write(root, 'requirements.txt', 'x\n');
    expect(await depCacheKey(root)).not.toBe(two);
  });

  it('does not run two files together: content moved between names changes the key', async () => {
    const a = tempDir('acp-key-');
    write(a, 'poetry.lock', 'AB');
    write(a, 'uv.lock', 'C');
    const b = tempDir('acp-key-');
    write(b, 'poetry.lock', 'A');
    write(b, 'uv.lock', 'BC');
    expect(await depCacheKey(a)).not.toBe(await depCacheKey(b));
  });

  it('sorts by name itself, whatever order the folder lists them in', async () => {
    const root = tempDir('acp-key-');
    write(root, 'Cargo.lock', '# c\n');
    write(root, 'yarn.lock', 'y\n');
    write(root, 'go.sum', 'g\n');
    const forward = await depCacheKey(root, () =>
      Promise.resolve(['Cargo.lock', 'go.sum', 'yarn.lock']),
    );
    const backward = await depCacheKey(root, () =>
      Promise.resolve(['yarn.lock', 'go.sum', 'Cargo.lock']),
    );
    expect(forward).toMatch(HEX16);
    expect(backward).toBe(forward);
  });

  it('cannot be forged by a file whose content looks like a second file', async () => {
    // Without a length before each file, these two checkouts would hash the same bytes.
    const one = tempDir('acp-key-');
    write(one, 'poetry.lock', 'x\0uv.lock\0y');
    const two = tempDir('acp-key-');
    write(two, 'poetry.lock', 'x');
    write(two, 'uv.lock', 'y');
    expect(await depCacheKey(one)).not.toBe(await depCacheKey(two));
  });

  it('reads a binary lockfile byte for byte', async () => {
    const a = tempDir('acp-key-');
    const b = tempDir('acp-key-');
    write(a, 'bun.lockb', Buffer.from([0, 1, 2, 255, 254, 0, 0, 10]));
    write(b, 'bun.lockb', Buffer.from([0, 1, 2, 255, 254, 0, 0, 11]));
    const key = await depCacheKey(a);
    expect(key).toMatch(HEX16);
    expect(await depCacheKey(a)).toBe(key);
    expect(await depCacheKey(b)).not.toBe(key);
  });

  it('ignores files that are not lockfiles and lockfiles below the root', async () => {
    const root = tempDir('acp-key-');
    write(root, 'go.sum', 'x\n');
    const key = await depCacheKey(root);
    write(root, 'package.json', '{"name":"x"}');
    write(root, 'Cargo.toml', '[package]\n');
    write(root, 'requirements.md', 'notes\n');
    write(root, 'packages/web/package-lock.json', '{}');
    write(root, 'node_modules/yarn.lock', 'x\n');
    expect(await depCacheKey(root)).toBe(key);
  });

  it('includes every requirements*.txt', async () => {
    const root = tempDir('acp-key-');
    write(root, 'requirements.txt', 'a\n');
    const base = await depCacheKey(root);
    write(root, 'requirements-dev.txt', 'b\n');
    expect(await depCacheKey(root)).not.toBe(base);
  });

  it('is null for a lockfile that is a link, a folder or too large', async () => {
    const link = tempDir('acp-key-');
    write(link, 'outside.txt', 'secret-ish\n');
    symlinkSync(join(link, 'outside.txt'), join(link, 'package-lock.json'));
    expect(await depCacheKey(link)).toBeNull();

    const dir = tempDir('acp-key-');
    write(dir, 'yarn.lock/inner', 'x\n');
    expect(await depCacheKey(dir)).toBeNull();

    const big = tempDir('acp-key-');
    writeFileSync(join(big, 'Cargo.lock'), '');
    truncateSync(join(big, 'Cargo.lock'), MAX_LOCKFILE_BYTES + 1);
    expect(await depCacheKey(big)).toBeNull();
  });
});

describe('createDepCacheUse', () => {
  const V1 = 'acp-deps-p1-0000000000000001';
  const V2 = 'acp-deps-p1-0000000000000002';

  it('remembers when a volume was last used, and forgets', () => {
    let at = new Date('2026-12-01T10:00:00.000Z');
    const use = createDepCacheUse({ now: () => at });
    expect(use.lastUsed(V1)).toBeNull();
    use.touch(V1);
    at = new Date('2026-12-02T10:00:00.000Z');
    use.touch(V2);
    expect(use.lastUsed(V1)).toBe('2026-12-01T10:00:00.000Z');
    expect(use.lastUsed(V2)).toBe('2026-12-02T10:00:00.000Z');
    use.forget([V1, 'unknown']);
    expect(use.lastUsed(V1)).toBeNull();
    expect(use.lastUsed(V2)).not.toBeNull();
  });

  it('knows which projects have a record, by exact volume name', () => {
    const use = createDepCacheUse();
    use.touch(V1);
    expect(use.hasProject('p1')).toBe(true);
    expect(use.hasProject('p2')).toBe(false);
    // A longer project id that merely starts like a volume of p1.
    expect(use.hasProject('p1-0000000000000001')).toBe(false);
  });

  it('keeps the record in its file, and reads it again', () => {
    const dir = tempDir('acp-use-');
    const file = join(dir, 'sub', 'dep-cache-use.json');
    createDepCacheUse({ file, now: () => new Date('2026-12-05T00:00:00.000Z') }).touch(V1);
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ [V1]: '2026-12-05T00:00:00.000Z' });
    expect(createDepCacheUse({ file }).lastUsed(V1)).toBe('2026-12-05T00:00:00.000Z');
  });

  it('starts empty from a file that is damaged or not in this shape', () => {
    const dir = tempDir('acp-use-');
    for (const content of ['{not json', '[]', '{"a":"not a time"}', '{"a":5}']) {
      const file = join(dir, 'use.json');
      writeFileSync(file, content);
      const use = createDepCacheUse({ file, now: () => new Date('2026-12-05T00:00:00.000Z') });
      expect(use.lastUsed('a')).toBeNull();
      use.touch(V1);
      expect(createDepCacheUse({ file }).lastUsed(V1)).toBe('2026-12-05T00:00:00.000Z');
    }
  });
});
