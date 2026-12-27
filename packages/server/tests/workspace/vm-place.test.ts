// ADR-0043 §6: the host never writes into a folder a project's VM can change. It builds in a
// host-only stage folder and sends the result as one tar stream into the VM, whose own `tar`
// extracts it into a new folder (`mkdir` there refuses a taken path). The VM is played by
// `emulatedVm` (the real argv; the effect done on the temp folders). Throwaway repositories only.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WorkspaceError,
  createVmLayout,
  createWorkspaceManager,
  type WorkspaceErrorCode,
} from '../../src/workspace/index.js';
import { git, head, makeRepo, spyingGit, tempDir } from './helpers.js';
import { emulatedVm } from './vm-reach.js';

const GIT_TIMEOUT_MS = 30_000;
const RUN = '3f1c2a9e-0b4d-4c55-9b0e-5a7d2f1e8c01';
const AGENT = 'b7e4d2a1-6c3f-4e8a-9d10-2f5b7c9e0a12';
const A = 'proj-a';

async function codeOf(promise: Promise<unknown>): Promise<WorkspaceErrorCode> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WorkspaceError) return error.code;
    throw error;
  }
  throw new Error('expected a WorkspaceError');
}

function vmData() {
  const dataDir = tempDir('acp-place-data-');
  const folder = join(dataDir, 'projects', A);
  const parent = join(folder, 'runs', RUN);
  mkdirSync(folder, { recursive: true });
  const vm = emulatedVm((id) => (id === A ? folder : undefined));
  const layout = createVmLayout({
    dataDir,
    projectRootOf: () => folder,
    exec: vm.exec,
    argv: vm.argv,
  });
  return { dataDir, folder, parent, vm, layout };
}

describe('VmLayout.place (ADR-0043 §6)', () => {
  it('sends the staged folder into the VM as one tar, into a new folder; the stage folder goes', async () => {
    const { dataDir, parent, vm, layout } = vmData();
    const stage = await layout.stage();
    expect(stage.startsWith(join(dataDir, 'vm-staging'))).toBe(true);
    expect(lstatSync(stage).mode & 0o777).toBe(0o700);
    const staged = join(stage, 'copies');
    mkdirSync(join(staged, 'sub'), { recursive: true });
    writeFileSync(join(staged, 'a.txt'), 'a\n', { mode: 0o444 });
    writeFileSync(join(staged, 'sub', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    symlinkSync('a.txt', join(staged, 'link'));

    const placed = await layout.place(staged, parent, 'fresh');

    expect(placed).toBe(join(parent, 'fresh'));
    expect(vm.commands).toEqual([
      [
        '--no-input',
        'exec',
        '-i',
        'acp-p-proj-a',
        'bash',
        '-c',
        vm.commands[0]?.[6],
        'acp-place',
        parent,
        placed,
      ],
    ]);
    expect(vm.starts).toBe(1);
    expect(readFileSync(join(placed, 'a.txt'), 'utf8')).toBe('a\n');
    expect(lstatSync(join(placed, 'a.txt')).mode & 0o777).toBe(0o444);
    expect(lstatSync(join(placed, 'sub', 'run.sh')).mode & 0o111).not.toBe(0);
    expect(readlinkSync(join(placed, 'link'))).toBe('a.txt');
    expect(existsSync(stage)).toBe(false);
  });

  it('refuses when the VM refuses (something is already at the name); the stage folder goes', async () => {
    const { parent, layout } = vmData();
    mkdirSync(join(parent, 'taken'), { recursive: true });
    const stage = await layout.stage();
    const staged = join(stage, 'copies');
    mkdirSync(staged);

    expect(await codeOf(layout.place(staged, parent, 'taken'))).toBe('invalid-workspace');
    expect(existsSync(stage)).toBe(false);
  });

  it('refuses a path not staged, a parent outside the VM folder or a plain name, before the VM is asked', async () => {
    const { dataDir, parent, vm, layout } = vmData();
    const elsewhere = tempDir('acp-place-elsewhere-');
    const notStaged = join(elsewhere, 'x');
    mkdirSync(notStaged);
    expect(await codeOf(layout.place(notStaged, parent, 'n'))).toBe('invalid-workspace');
    for (const [p, name] of [
      [elsewhere, 'n'],
      [parent, '../n'],
      [join(dataDir, 'projects'), 'other-project'],
      [join(dataDir, 'projects', 'proj-b'), 'n'],
      [`${parent}/../../..`, 'n'],
    ] as const) {
      const staged = join(await layout.stage(), 'copies');
      mkdirSync(staged);
      expect(await codeOf(layout.place(staged, p, name))).toBe('invalid-workspace');
    }
    expect(vm.commands).toEqual([]);
    expect(readdirSync(join(dataDir, 'vm-staging'))).toEqual([]);
  });

  it('refuses every write without a way into the VM (no `exec`)', async () => {
    const { dataDir, folder, parent } = vmData();
    const layout = createVmLayout({ dataDir, projectRootOf: () => folder });
    const staged = join(await layout.stage(), 'copies');
    mkdirSync(staged);
    expect(await codeOf(layout.place(staged, parent, 'n'))).toBe('invalid-workspace');
    expect(await codeOf(layout.remove(join(parent, 'n')))).toBe('invalid-workspace');
    expect(existsSync(parent)).toBe(false);
  });
});

describe(
  'worktrees in a VM folder are added in a stage folder and placed by the VM (ADR-0043 §6)',
  { timeout: GIT_TIMEOUT_MS },
  () => {
    function setup() {
      const { dataDir, folder, vm } = vmData();
      const spy = spyingGit();
      const manager = createWorkspaceManager({
        dataDir,
        git: spy.git,
        projectRootOf: (id) => (id === A ? folder : undefined),
        vmReach: vm,
      });
      return { dataDir, folder, manager, calls: spy.calls, vm };
    }

    it('git never writes in the VM folder; the placed worktree works and is registered there', async () => {
      const { dataDir, folder, manager, calls, vm } = setup();
      const repo = makeRepo();
      const ws = await manager.create(repo, RUN, AGENT, { projectId: A });
      const co = await manager.checkoutCommit(repo, RUN, head(repo), { projectId: A });
      const read = await manager.readCheckout({
        projectId: A,
        projectRoot: repo,
        runId: RUN,
        commit: head(repo),
      });

      for (const call of calls) {
        expect(String(call.options.cwd).startsWith(folder)).toBe(false);
        expect((call.args as string[]).some((a) => a.includes(folder))).toBe(false);
      }
      const adds = calls.filter((c) => (c.args as string[]).includes('add'));
      for (const call of adds) {
        expect((call.args as string[]).some((a) => a.startsWith(join(dataDir, 'vm-staging')))).toBe(
          true,
        );
      }
      const placed = vm.commands.filter((c) => c.includes('acp-place')).map((c) => c.at(-1));
      expect(placed).toEqual([ws.path, co.path, read.path]);
      expect(ws.path).toBe(join(folder, 'worktrees', RUN, AGENT));
      expect(read.path).toBe(join(folder, 'read', RUN));
      const listed = git(repo, 'worktree', 'list', '--porcelain');
      for (const path of [ws.path, co.path, read.path])
        expect(listed).toContain(`worktree ${path}\n`);
      expect(listed).not.toContain('vm-staging');
      expect(readdirSync(join(dataDir, 'vm-staging'))).toEqual([]);
      // The helper's tree works through its trusted git folder and a host-only copy.
      writeFileSync(join(ws.path, 'x.txt'), 'x\n');
      const sealed = await manager.seal(ws);
      expect(head(repo, `refs/heads/${ws.branch}`)).toBe(sealed.headCommit);
    });

    it('a placement the VM refuses leaves no branch or registration', async () => {
      const { manager, vm } = setup();
      const repo = makeRepo();
      vm.failNext = true;

      expect(await codeOf(manager.create(repo, RUN, AGENT, { projectId: A }))).toBe(
        'invalid-workspace',
      );
      expect(git(repo, 'branch', '--list', 'acp/*').trim()).toBe('');
      git(repo, 'worktree', 'prune');
      expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    });
  },
);
