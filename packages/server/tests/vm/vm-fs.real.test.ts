import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projectVmName } from '@acp/core';
import { createProjectVmService } from '../../src/vm/project-vm-service.js';
import { createSbxClient } from '../../src/vm/sbx-client.js';
import { VM_ARGV, createVmExec, createVmGateway } from '../../src/vm/vm-exec.js';
import { createVmLayout } from '../../src/workspace/index.js';
import { createFakeRepo } from './fakes.js';

/**
 * ADR-0043 §6 against the real `sbx`: a folder placed from a host tar stream into the VM, a
 * snapshot streamed back out and read by the strict extractor, an in-VM overwrite and removal.
 * Opt in with ACP_SANDBOX_TESTS=1 on a machine with Docker Sandboxes signed in. One microVM and a
 * temp data folder; both are removed in `afterAll`. No `claude` runs: only `bash`, `mkdir`, `tar`
 * and `rm` inside the VM.
 */
const enabled = process.env.ACP_SANDBOX_TESTS === '1';
const ID = `realfs-${randomBytes(4).toString('hex')}`;
const NAME = projectVmName(ID);

describe.skipIf(!enabled)('VM folder through tar streams (real sbx)', { timeout: 900_000 }, () => {
  const dataDir = enabled ? realpathSync(mkdtempSync(join(tmpdir(), 'acp-vm-fs-real-'))) : '';
  const repo = createFakeRepo([ID]);
  const service = createProjectVmService({
    repo,
    projects: { getById: (id) => (id === ID ? { id } : undefined) },
    sbx: createSbxClient(),
    dataDir,
    logger: { log: () => undefined },
    now: () => new Date(),
  });
  const exec = createVmExec({ service, repo, gateway: createVmGateway({ lock: service }) });
  const layout = createVmLayout({
    dataDir,
    projectRootOf: (id) => repo.get(id)?.workspace,
    exec,
    argv: VM_ARGV,
  });
  let workspace = '';

  beforeAll(async () => {
    const created = await service.create(ID, { memoryMiB: 1024 });
    expect(created.status).toBe('running');
    workspace = repo.get(ID)?.workspace ?? '';
    expect(workspace).not.toBe('');
  }, 600_000);

  afterAll(async () => {
    try {
      await service.remove(ID);
    } catch {
      // Fall through to the direct removal.
    }
    try {
      execFileSync('sbx', ['--no-input', 'rm', '--force', NAME], { stdio: 'ignore' });
    } catch {
      // Already removed.
    }
    if (dataDir !== '') rmSync(dataDir, { recursive: true, force: true });
  }, 120_000);

  it('places, snapshots, overwrites and removes inside the VM', async () => {
    const staged = join(await layout.stage(), 'tree');
    mkdirSync(join(staged, 'src'), { recursive: true });
    writeFileSync(join(staged, 'src', 'a.txt'), 'a\n');
    writeFileSync(join(staged, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(staged, `${'long-name-'.repeat(15)}.txt`), 'long\n');
    symlinkSync('/etc/passwd', join(staged, 'link'));
    mkdirSync(join(staged, '.git'));
    writeFileSync(join(staged, '.git', 'HEAD'), 'x\n');
    mkdirSync(join(staged, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(staged, 'node_modules', 'dep', 'i.js'), 'x\n');

    const tree = await layout.place(staged, join(workspace, 'worktrees', 'r'), 'a');
    // The VM's mkdir and tar made it; the host sees it through the shared folder.
    expect(readFileSync(join(tree, 'src', 'a.txt'), 'utf8')).toBe('a\n');
    expect(lstatSync(join(tree, 'run.sh')).mode & 0o111).not.toBe(0);
    expect(readlinkSync(join(tree, 'link'))).toBe('/etc/passwd');
    // A second placement at a taken path is refused by the VM.
    const again = join(await layout.stage(), 'tree');
    mkdirSync(again);
    await expect(layout.place(again, join(workspace, 'worktrees', 'r'), 'a')).rejects.toThrow();

    const copy = await layout.snapshot(tree, { names: ['node_modules'], paths: ['src/skip'] });
    try {
      expect(readFileSync(join(copy, 'src', 'a.txt'), 'utf8')).toBe('a\n');
      expect(readFileSync(join(copy, `${'long-name-'.repeat(15)}.txt`), 'utf8')).toBe('long\n');
      expect(readlinkSync(join(copy, 'link'))).toBe('/etc/passwd');
      expect(lstatSync(join(copy, 'run.sh')).mode & 0o111).not.toBe(0);
      expect(() => lstatSync(join(copy, '.git'))).toThrow();
      expect(() => lstatSync(join(copy, 'node_modules'))).toThrow();

      writeFileSync(join(copy, 'src', 'a.txt'), 'merged\n');
      writeFileSync(join(copy, 'new.txt'), 'new\n');
      await layout.overwrite(tree, copy, ['src/a.txt', 'new.txt'], ['run.sh']);
      expect(readFileSync(join(tree, 'src', 'a.txt'), 'utf8')).toBe('merged\n');
      expect(readFileSync(join(tree, 'new.txt'), 'utf8')).toBe('new\n');
      expect(() => lstatSync(join(tree, 'run.sh'))).toThrow();
    } finally {
      await layout.dropSnapshot(copy);
    }

    expect(await layout.remove(tree)).toBe('removed');
    expect(() => lstatSync(tree)).toThrow();
  });
});
