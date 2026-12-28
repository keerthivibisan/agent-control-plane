// ADR-0043 §6: the tar a VM sends (a snapshot of an agent's tree) is untrusted. The extractor
// takes folders, regular files and links only, never writes through a link, and caps the size.
// Hostile archives are built here byte by byte; temp folders only.
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  WorkspaceError,
  assertNoLinkAbove,
  extractTar,
  packTree,
} from '../../src/workspace/index.js';
import { tempDir } from './helpers.js';

type Entry = {
  name: string;
  type?: string;
  body?: string | Buffer;
  linkname?: string;
  mode?: number;
  /** Size in the header, when it must differ from the body (a lie). */
  size?: number;
};

function header(e: Entry, sizeOverride?: number): Buffer {
  const block = Buffer.alloc(512, 0);
  const body = typeof e.body === 'string' ? Buffer.from(e.body) : (e.body ?? Buffer.alloc(0));
  const size = sizeOverride ?? e.size ?? body.length;
  block.write(e.name.slice(0, 100), 0, 'utf8');
  block.write(`${(e.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  block.write('0000000\0', 108, 'ascii');
  block.write('0000000\0', 116, 'ascii');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  block.write('00000000000\0', 136, 'ascii');
  block.fill(0x20, 148, 156);
  block.write(e.type ?? '0', 156, 'ascii');
  if (e.linkname !== undefined) block.write(e.linkname, 157, 'utf8');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let sum = 0;
  for (const b of block) sum += b;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return block;
}

function tarOf(entries: Entry[], options: { end?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const body = typeof e.body === 'string' ? Buffer.from(e.body) : (e.body ?? Buffer.alloc(0));
    parts.push(header(e));
    parts.push(body);
    const rest = body.length % 512;
    if (rest !== 0) parts.push(Buffer.alloc(512 - rest, 0));
  }
  if (options.end !== false) parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

const pax = (records: Record<string, string>): Entry => {
  const body = Object.entries(records)
    .map(([k, v]) => {
      const text = ` ${k}=${v}\n`;
      let n = text.length + 2;
      while (String(n).length + text.length !== n) n = String(n).length + text.length;
      return `${n}${text}`;
    })
    .join('');
  return { name: 'PaxHeader', type: 'x', body };
};

function extract(tar: Buffer, limits?: { maxBytes: number; maxEntries: number }) {
  const into = join(tempDir('acp-tar-'), 'out');
  mkdirSync(into);
  const result = extractTar(Readable.from([tar]), into, limits);
  return { into, result };
}

async function refused(tar: Buffer, limits?: { maxBytes: number; maxEntries: number }) {
  const { into, result } = extract(tar, limits);
  await expect(result).rejects.toBeInstanceOf(WorkspaceError);
  return into;
}

describe('extractTar refuses hostile archives (ADR-0043 §6)', () => {
  it('extracts folders, files (with their exec bit) and links, kept as links', async () => {
    const { into, result } = extract(
      tarOf([
        { name: './', type: '5' },
        { name: './src/', type: '5' },
        { name: './src/a.txt', body: 'a\n' },
        { name: './run.sh', body: '#!/bin/sh\n', mode: 0o755 },
        { name: './link', type: '2', linkname: '/etc/passwd' },
        pax({ path: `deep/${'x'.repeat(150)}.txt` }),
        { name: 'ignored-short-name', body: 'long\n' },
      ]),
    );
    await expect(result).resolves.toEqual({ entries: 6, bytes: 17 });
    expect(readFileSync(join(into, 'src', 'a.txt'), 'utf8')).toBe('a\n');
    expect(lstatSync(join(into, 'run.sh')).mode & 0o111).not.toBe(0);
    expect(lstatSync(join(into, 'link')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(into, 'link'))).toBe('/etc/passwd');
    expect(readFileSync(join(into, 'deep', `${'x'.repeat(150)}.txt`), 'utf8')).toBe('long\n');
  });

  it.each([
    ['an absolute path', [{ name: '/tmp/acp-tar-abs', body: 'x' }]],
    ['a `..` path', [{ name: '../escape.txt', body: 'x' }]],
    ['a `..` inside a path', [{ name: 'a/../../escape.txt', body: 'x' }]],
    ['a pax path with `..`', [pax({ path: '../escape.txt' }), { name: 'x', body: 'x' }]],
    [
      'a hard link',
      [
        { name: 'f', body: 'x' },
        { name: 'h', type: '1', linkname: 'f' },
      ],
    ],
    ['a character device', [{ name: 'dev', type: '3' }]],
    ['a FIFO', [{ name: 'fifo', type: '6' }]],
    ['a GNU long name', [{ name: '././@LongLink', type: 'L', body: 'x' }]],
    ['a global pax header', [{ name: 'g', type: 'g', body: '' }]],
    [
      'the same file twice',
      [
        { name: 'f', body: 'x' },
        { name: 'f', body: 'y' },
      ],
    ],
  ] as const)('%s', async (_, entries) => {
    await refused(tarOf(entries as unknown as Entry[]));
  });

  it('a link, then a file through the link: nothing is written where the link points', async () => {
    const outside = tempDir('acp-tar-outside-');
    const into = await refused(
      tarOf([
        { name: 'escape', type: '2', linkname: outside },
        { name: 'escape/pwned.txt', body: 'x' },
      ]),
    );
    expect(readdirSync(outside)).toEqual([]);
    expect(lstatSync(join(into, 'escape')).isSymbolicLink()).toBe(true);
  });

  it('a link, then a folder of the same name: refused', async () => {
    const outside = tempDir('acp-tar-outside-');
    await refused(
      tarOf([
        { name: 'd', type: '2', linkname: outside },
        { name: 'd/', type: '5' },
        { name: 'd/x', body: 'x' },
      ]),
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it('a file, then a file below it: refused', async () => {
    await refused(
      tarOf([
        { name: 'f', body: 'x' },
        { name: 'f/g', body: 'y' },
      ]),
    );
  });

  it('over the size cap, or over the entry cap', async () => {
    const big = tarOf([{ name: 'big', body: Buffer.alloc(4096, 1) }]);
    await refused(big, { maxBytes: 4095, maxEntries: 10 });
    const many = tarOf(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, body: 'x' })));
    await refused(many, { maxBytes: 1 << 20, maxEntries: 4 });
  });

  it('a bad checksum, a cut stream, a lying size, and no end blocks', async () => {
    const good = tarOf([{ name: 'f', body: 'hello' }]);
    const bad = Buffer.from(good);
    bad[0] = 0x67; // the name changes; the checksum no longer matches
    await refused(bad);
    await refused(good.subarray(0, 700));
    await refused(tarOf([{ name: 'f', body: 'hi', size: 4096 }]));
    await refused(tarOf([{ name: 'f', body: 'x' }], { end: false }));
  });
});

describe('packTree (ADR-0043 §6)', () => {
  it('round-trips a folder through extractTar, links as links, never following one', async () => {
    const root = tempDir('acp-pack-');
    const outside = tempDir('acp-pack-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'host\n');
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'a.txt'), 'a\n');
    writeFileSync(join(root, 'x.sh'), 'x\n', { mode: 0o755 });
    symlinkSync(outside, join(root, 'out'));
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'HEAD'), 'ref\n');

    const into = join(tempDir('acp-pack-into-'), 'x');
    mkdirSync(into);
    await extractTar(packTree(root, { exclude: (_, name) => name === '.git' }), into);

    expect(readFileSync(join(into, 'sub', 'a.txt'), 'utf8')).toBe('a\n');
    expect(lstatSync(join(into, 'x.sh')).mode & 0o111).not.toBe(0);
    expect(readlinkSync(join(into, 'out'))).toBe(outside);
    expect(readdirSync(into).sort()).toEqual(['out', 'sub', 'x.sh']);
  });

  it('`only`: refuses an entry with a link (or a file) above it, reading nothing it points to', async () => {
    // A snapshot can hold `dir -> /host/folder`; `dir/secret.txt` must not pack the host file.
    const root = tempDir('acp-pack-');
    const outside = tempDir('acp-pack-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'host\n');
    symlinkSync(outside, join(root, 'dir'));
    writeFileSync(join(root, 'plain'), 'p\n');

    const read: Buffer[] = [];
    const pack = async () => {
      for await (const chunk of packTree(root, { only: ['dir/secret.txt'] })) {
        read.push(chunk as Buffer);
      }
    };
    await expect(pack()).rejects.toBeInstanceOf(WorkspaceError);
    expect(Buffer.concat(read).includes('host\n')).toBe(false);
    await expect(assertNoLinkAbove(root, 'plain/x')).rejects.toBeInstanceOf(WorkspaceError);
    await expect(assertNoLinkAbove(root, 'gone/x')).resolves.toBe('missing');
    await expect(assertNoLinkAbove(root, 'plain')).resolves.toBe('ok');
  });
});
