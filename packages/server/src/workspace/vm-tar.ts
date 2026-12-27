import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readlink, symlink } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { WorkspaceError } from './errors.js';

/**
 * ADR-0043 §6: the tar streams between the host and a project's VM. While the VM may run, the host
 * never follows a path into its folder, so files go in and out as one tar stream over `sbx exec`'s
 * stdio. This module is the host's own side of it, with no `tar` program on the host:
 *
 * - `packTree` writes a POSIX (pax) tar of a host folder: real folders, regular files and
 *   symbolic links (kept as links, never followed);
 * - `extractTar` reads a tar the VM sent into a fresh host-only folder, strictly: only folders,
 *   regular files and symbolic links; no absolute path, no `..`, no hard link, no device; nothing
 *   is ever written through a link (every parent must be a folder this extraction made); and a
 *   cap on the total size and the number of entries.
 *
 * Everything the VM sends is untrusted. A refusal is a `WorkspaceError('invalid-workspace')` with
 * a fixed sentence; nothing from the stream is ever put in a message or a log.
 */

/** ADR-0043: the most a snapshot of an agent's tree may hold (settings constants). */
export const VM_SNAPSHOT_LIMITS = {
  /** Sum of the regular files' sizes. */
  maxBytes: 2 * 1024 ** 3,
  /** Folders, files and links together. */
  maxEntries: 200_000,
} as const;

export interface TarLimits {
  maxBytes: number;
  maxEntries: number;
}

const BLOCK = 512;
const MAX_PATH_BYTES = 4096;
const MAX_PAX_BYTES = 64 * 1024;

const refuse = (message: string): WorkspaceError =>
  new WorkspaceError('invalid-workspace', message);

export const TOO_LARGE =
  "The agent's folder is larger than the app copies out of a VM; move build output to a folder git ignores and declare it as a setup output";
const BAD_ENTRY = "The agent's folder holds an entry the app does not copy out of a VM";
const BAD_STREAM = "The copy of the agent's folder from the VM is not a valid tar stream";

// ---------------------------------------------------------------------------------- packing

export interface PackOptions {
  /** True to leave `rel` (a path relative to the root, `/`-separated) and all below it out. */
  exclude?: (rel: string, name: string, isDir: boolean) => boolean;
  /** Only these relative paths (files or links; their folders are made by the reader). */
  only?: readonly string[];
  limits?: TarLimits;
}

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

function header(input: {
  name: string;
  mode: number;
  size: number;
  type: '0' | '2' | '5' | 'x';
  linkname?: string;
}): Buffer {
  const block = Buffer.alloc(BLOCK, 0);
  block.write(input.name, 0, 100, 'utf8');
  block.write(octal(input.mode, 8), 100, 8, 'ascii');
  block.write(octal(0, 8), 108, 8, 'ascii');
  block.write(octal(0, 8), 116, 8, 'ascii');
  block.write(octal(input.size, 12), 124, 12, 'ascii');
  block.write(octal(0, 12), 136, 12, 'ascii');
  block.fill(0x20, 148, 156);
  block.write(input.type, 156, 1, 'ascii');
  if (input.linkname !== undefined) block.write(input.linkname, 157, 100, 'utf8');
  block.write('ustar\0', 257, 6, 'ascii');
  block.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(octal(sum, 7) + ' ', 148, 8, 'ascii');
  return block;
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) {
    length = String(length).length + Buffer.byteLength(body);
  }
  return `${length}${body}`;
}

function padding(size: number): Buffer {
  const rest = size % BLOCK;
  return Buffer.alloc(rest === 0 ? 0 : BLOCK - rest, 0);
}

/** The header blocks of one entry, with a pax header first when a field does not fit ustar. */
function headersFor(entry: {
  name: string;
  mode: number;
  size: number;
  type: '0' | '2' | '5';
  linkname?: string;
}): Buffer[] {
  const records: string[] = [];
  const ascii = (s: string) => /^[\x20-\x7e]*$/.test(s);
  if (Buffer.byteLength(entry.name) > 99 || !ascii(entry.name)) {
    records.push(paxRecord('path', entry.name));
  }
  if (
    entry.linkname !== undefined &&
    (Buffer.byteLength(entry.linkname) > 99 || !ascii(entry.linkname))
  ) {
    records.push(paxRecord('linkpath', entry.linkname));
  }
  if (entry.size > 0o77777777777) records.push(paxRecord('size', String(entry.size)));
  const blocks: Buffer[] = [];
  if (records.length > 0) {
    const body = Buffer.from(records.join(''), 'utf8');
    blocks.push(header({ name: 'PaxHeader', mode: 0o644, size: body.length, type: 'x' }));
    blocks.push(body, padding(body.length));
  }
  blocks.push(
    header({
      name: records.length > 0 ? entry.name.slice(0, 99).replace(/[^\x20-\x7e]/g, '_') : entry.name,
      mode: entry.mode,
      size: entry.size > 0o77777777777 ? 0 : entry.size,
      type: entry.type,
      ...(entry.linkname !== undefined && {
        linkname: ascii(entry.linkname) ? entry.linkname.slice(0, 99) : '',
      }),
    }),
  );
  return blocks;
}

/**
 * A tar stream of `root` (a host folder), read with `lstat` only: a link is stored as a link and
 * never entered or followed, a file is opened with `O_NOFOLLOW`. Anything else (a socket, a
 * device) refuses the stream. The packer itself never follows a path through a link, so it is
 * safe on a folder whose levels are static (a host-only stage, or a VM folder while its VM is
 * held stopped).
 */
export function packTree(root: string, options: PackOptions = {}): Readable {
  const limits = options.limits ?? VM_SNAPSHOT_LIMITS;
  let entries = 0;
  let bytes = 0;
  const count = (size: number) => {
    entries++;
    bytes += size;
    if (entries > limits.maxEntries || bytes > limits.maxBytes) throw refuse(TOO_LARGE);
  };

  async function* entry(rel: string): AsyncGenerator<Buffer> {
    const full = join(root, ...rel.split('/'));
    const stats = await lstat(full);
    if (stats.isSymbolicLink()) {
      const target = await readlink(full);
      count(0);
      yield* headersFor({ name: rel, mode: 0o777, size: 0, type: '2', linkname: target });
      return;
    }
    if (stats.isFile()) {
      count(stats.size);
      // The permission bits as they are (a read-only attachment copy stays read-only).
      const mode = stats.mode & 0o777;
      yield* headersFor({ name: rel, mode, size: stats.size, type: '0' });
      const fh = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        // Exactly the size in the header: a file that grew or shrank refuses the stream.
        let left = stats.size;
        const chunk = Buffer.alloc(64 * 1024);
        while (left > 0) {
          const { bytesRead } = await fh.read(chunk, 0, Math.min(chunk.length, left), null);
          if (bytesRead === 0) throw refuse('A file changed while the app copied it');
          left -= bytesRead;
          yield Buffer.from(chunk.subarray(0, bytesRead));
        }
      } finally {
        await fh.close();
      }
      yield padding(stats.size);
      return;
    }
    if (stats.isDirectory()) {
      count(0);
      yield* headersFor({ name: `${rel}/`, mode: stats.mode & 0o777, size: 0, type: '5' });
      yield* walk(rel);
      return;
    }
    throw refuse(BAD_ENTRY);
  }

  async function* walk(rel: string): AsyncGenerator<Buffer> {
    const dir = rel === '' ? root : join(root, ...rel.split('/'));
    const names = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const dirent of names) {
      const child = rel === '' ? dirent.name : `${rel}/${dirent.name}`;
      if (options.exclude?.(child, dirent.name, dirent.isDirectory()) === true) continue;
      yield* entry(child);
    }
  }

  async function* all(): AsyncGenerator<Buffer> {
    const top = await lstat(root);
    if (!top.isDirectory()) throw refuse('The folder to copy is not a real folder');
    if (options.only !== undefined) {
      for (const rel of options.only) {
        if (!plainRelative(rel)) throw refuse(BAD_ENTRY);
        // Every level above the entry must be a real folder (`lstat`, from the root down): a link
        // there (one a VM tree's snapshot can hold) would make the read go to wherever it points.
        await assertNoLinkAbove(root, rel); // A missing level fails at the `lstat` below.
        // Only files and links: a folder would be packed whole.
        const stats = await lstat(join(root, ...rel.split('/')));
        if (stats.isDirectory()) continue;
        yield* entry(rel);
      }
    } else {
      yield* walk('');
    }
    yield Buffer.alloc(BLOCK * 2, 0);
  }

  return Readable.from(all(), { objectMode: false });
}

/**
 * Refuses (`invalid-workspace`) when any folder between `root` and `rel` (excluded) is a link or
 * a file. Checked with `lstat` one level at a time from `root`, so nothing is followed. Returns
 * `'missing'` when a level does not exist (nothing to follow there), else `'ok'`. Not racy for a
 * host-only folder (a stage or a snapshot) that nothing else writes.
 */
export async function assertNoLinkAbove(root: string, rel: string): Promise<'ok' | 'missing'> {
  if (!plainRelative(rel)) throw refuse(BAD_ENTRY);
  const parts = rel.split('/');
  let at = root;
  for (const part of parts.slice(0, -1)) {
    at = join(at, part);
    const stats = await lstat(at).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (stats === null) return 'missing';
    if (!stats.isDirectory()) {
      throw refuse("A path in the copy of the agent's folder goes through a link or a file");
    }
  }
  return 'ok';
}

/** A `/`-separated relative path with no empty, `.` or `..` part and no NUL. */
export function plainRelative(rel: string): boolean {
  if (rel === '' || rel.startsWith('/') || rel.includes('\0') || rel.includes('\\')) return false;
  return rel.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

// -------------------------------------------------------------------------------- extraction

/** A pull reader over a byte stream: exactly `n` bytes, or null at a clean end. */
class Pull {
  private chunks: Buffer[] = [];
  private size = 0;
  private done = false;
  private readonly iterator: AsyncIterator<Buffer | string>;

  constructor(stream: AsyncIterable<Buffer | string>) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  private async fill(n: number): Promise<void> {
    while (this.size < n && !this.done) {
      const next = await this.iterator.next();
      if (next.done === true) {
        this.done = true;
        break;
      }
      const chunk = typeof next.value === 'string' ? Buffer.from(next.value) : next.value;
      this.chunks.push(chunk);
      this.size += chunk.length;
    }
  }

  /** Up to `n` bytes (fewer only at the end of the stream). */
  async read(n: number): Promise<Buffer> {
    await this.fill(Math.min(n, 64 * 1024));
    const take = Math.min(n, this.size);
    const all = Buffer.concat(this.chunks);
    this.chunks = take < all.length ? [all.subarray(take)] : [];
    this.size = all.length - take;
    return all.subarray(0, take);
  }

  async exact(n: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    let got = 0;
    while (got < n) {
      const part = await this.read(n - got);
      if (part.length === 0) throw refuse(BAD_STREAM);
      parts.push(part);
      got += part.length;
    }
    return Buffer.concat(parts);
  }

  async drain(): Promise<void> {
    // The rest after the end blocks (tar pads to a record size): read and dropped.
    for (;;) {
      const part = await this.read(64 * 1024);
      if (part.length === 0) return;
    }
  }
}

function field(block: Buffer, offset: number, length: number): string {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? length : end).toString('utf8');
}

function numeric(block: Buffer, offset: number, length: number): number {
  const raw = block.subarray(offset, offset + length);
  if (((raw[0] ?? 0) & 0x80) !== 0) {
    // GNU base-256: refused above 2^53.
    let value = 0;
    for (let i = 1; i < raw.length; i++) {
      value = value * 256 + (raw[i] ?? 0);
      if (value > Number.MAX_SAFE_INTEGER) throw refuse(BAD_STREAM);
    }
    return value;
  }
  const text = raw.toString('ascii').replace(/\0.*$/s, '').trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw refuse(BAD_STREAM);
  return parseInt(text, 8);
}

function checksumOk(block: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
  return numeric(block, 148, 8) === sum;
}

function parsePax(body: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at);
    if (space === -1) throw refuse(BAD_STREAM);
    const length = Number(body.subarray(at, space).toString('ascii'));
    if (!Number.isInteger(length) || length <= space - at || at + length > body.length) {
      throw refuse(BAD_STREAM);
    }
    const record = body.subarray(space + 1, at + length - 1).toString('utf8');
    if (body[at + length - 1] !== 0x0a) throw refuse(BAD_STREAM);
    const eq = record.indexOf('=');
    if (eq <= 0) throw refuse(BAD_STREAM);
    out.set(record.slice(0, eq), record.slice(eq + 1));
    at += length;
  }
  return out;
}

/** A member name as a plain relative path, or '' for the archive's own top (`.` or `./`). */
function memberPath(name: string): string | null {
  let rel = name;
  while (rel.startsWith('./')) rel = rel.slice(2);
  while (rel.endsWith('/')) rel = rel.slice(0, -1);
  if (rel === '.' || rel === '') return '';
  if (Buffer.byteLength(rel) > MAX_PATH_BYTES) return null;
  return plainRelative(rel) ? rel : null;
}

/**
 * Extracts a tar stream into `into` (an empty host-only folder that only this call writes). See
 * the module comment for what it refuses. Resolves when the stream's end blocks were read; rejects
 * on the first refusal (the caller removes `into`).
 */
export async function extractTar(
  stream: AsyncIterable<Buffer | string>,
  into: string,
  limits: TarLimits = VM_SNAPSHOT_LIMITS,
  options: { keepModes?: boolean } = {},
): Promise<{ entries: number; bytes: number }> {
  const pull = new Pull(stream);
  /** What this extraction made, by relative path. Nothing else exists under `into`. */
  const made = new Map<string, 'dir' | 'file' | 'link'>();
  let entries = 0;
  let bytes = 0;
  let pax: Map<string, string> | null = null;

  const fullOf = (rel: string) => join(into, ...rel.split('/'));

  /** Makes every parent of `rel` as a folder, refusing one that is a file or a link. */
  async function parents(rel: string): Promise<void> {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      const kind = made.get(dir);
      if (kind === 'dir') continue;
      // A parent that is a link (or a file) would put the entry wherever the link points.
      if (kind !== undefined) throw refuse(BAD_ENTRY);
      await mkdir(fullOf(dir), { mode: 0o700 });
      made.set(dir, 'dir');
    }
  }

  for (;;) {
    const block = await pull.exact(BLOCK).catch(() => null);
    if (block === null) throw refuse(BAD_STREAM);
    if (block.every((b) => b === 0)) {
      const second = await pull.exact(BLOCK).catch(() => null);
      if (second === null || !second.every((b) => b === 0)) throw refuse(BAD_STREAM);
      await pull.drain();
      return { entries, bytes };
    }
    if (!checksumOk(block)) throw refuse(BAD_STREAM);
    const type = String.fromCharCode(block[156] ?? 0);
    let size = numeric(block, 124, 12);
    if (type === 'x') {
      if (size > MAX_PAX_BYTES || pax !== null) throw refuse(BAD_STREAM);
      pax = parsePax(await pull.exact(size));
      await pull.exact(padding(size).length);
      continue;
    }
    const ext: Map<string, string> = pax ?? new Map<string, string>();
    pax = null;
    if (type !== '0' && type !== '\0' && type !== '5' && type !== '2') {
      // Hard links, devices, FIFOs, global or GNU long-name headers, sparse files: never.
      throw refuse(BAD_ENTRY);
    }
    const prefix = field(block, 345, 155);
    const baseName = field(block, 0, 100);
    const name = ext.get('path') ?? (prefix === '' ? baseName : `${prefix}/${baseName}`);
    if (ext.has('size')) {
      const parsed = Number(ext.get('size'));
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw refuse(BAD_STREAM);
      size = parsed;
    }
    const rel = memberPath(name);
    if (rel === null) throw refuse(BAD_ENTRY);
    entries++;
    if (entries > limits.maxEntries) throw refuse(TOO_LARGE);

    if (type === '5') {
      if (size !== 0) throw refuse(BAD_STREAM);
      if (rel === '') continue;
      const kind = made.get(rel);
      if (kind === 'dir') continue;
      if (kind !== undefined) throw refuse(BAD_ENTRY);
      await parents(rel);
      await mkdir(fullOf(rel), { mode: 0o700 });
      made.set(rel, 'dir');
      continue;
    }
    if (rel === '' || made.has(rel)) throw refuse(BAD_ENTRY);
    await parents(rel);

    if (type === '2') {
      if (size !== 0) throw refuse(BAD_STREAM);
      const target = ext.get('linkpath') ?? field(block, 157, 100);
      if (target === '' || target.includes('\0') || Buffer.byteLength(target) > MAX_PATH_BYTES) {
        throw refuse(BAD_ENTRY);
      }
      // Stored as a link, never followed: nothing later is written through it (`parents`).
      await symlink(target, fullOf(rel));
      made.set(rel, 'link');
      continue;
    }

    bytes += size;
    if (bytes > limits.maxBytes) throw refuse(TOO_LARGE);
    const header = numeric(block, 100, 8) & 0o777;
    // A snapshot keeps only the executable bit (all git records); `keepModes` is for tests that
    // play the VM's `tar`, which keeps the bits.
    const mode = options.keepModes === true ? header : (header & 0o111) !== 0 ? 0o755 : 0o644;
    // A new file only (`O_EXCL`), never through a final link (`O_NOFOLLOW`).
    const fh = await open(
      fullOf(rel),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    );
    made.set(rel, 'file');
    try {
      let left = size;
      while (left > 0) {
        const part = await pull.read(Math.min(left, 64 * 1024));
        if (part.length === 0) throw refuse(BAD_STREAM);
        await fh.write(part);
        left -= part.length;
      }
    } finally {
      await fh.close();
    }
    await pull.exact(padding(size).length);
  }
}

/** True when `path` is `root` or inside it, compared as text. */
export function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
