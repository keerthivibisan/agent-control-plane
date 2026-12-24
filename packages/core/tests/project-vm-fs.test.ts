// ADR-0043 §6: the argument arrays of the in-VM file commands. Pure: nothing runs.
import { describe, expect, it } from 'vitest';
import {
  ProjectVmArgvError,
  VM_OVERWRITE_MAX_PATHS,
  VM_OVERWRITE_SCRIPT,
  VM_PLACE_SCRIPT,
  VM_REMOVE_SCRIPT,
  sbxVmOverwriteArgv,
  sbxVmPlaceArgv,
  sbxVmRemoveArgv,
  sbxVmSnapshotArgv,
} from '../src/index.js';

const W = '/data/projects/p1';
const name = 'acp-p-p1';

describe('in-VM file commands (ADR-0043 §6)', () => {
  it('place: a new folder in its parent, the tar on stdin', () => {
    expect(
      sbxVmPlaceArgv({ name, workspace: W, parent: `${W}/runs/r`, target: `${W}/runs/r/u` }),
    ).toEqual([
      '--no-input',
      'exec',
      '-i',
      name,
      'bash',
      '-c',
      VM_PLACE_SCRIPT,
      'acp-place',
      `${W}/runs/r`,
      `${W}/runs/r/u`,
    ]);
    // `mkdir` (not `-p`) makes the new folder: it fails on anything already there.
    expect(VM_PLACE_SCRIPT).toContain('mkdir -m 755 -- "$2"');
    expect(VM_PLACE_SCRIPT).toContain('--no-same-owner');
  });

  it('refuses paths outside the workspace, the workspace itself, `..` and odd characters', () => {
    const bad: [string, string][] = [
      ['/data/projects', '/data/projects/x'],
      [W, W],
      ['/elsewhere', '/elsewhere/x'],
      [`${W}/a`, `${W}/a/../../p2/x`],
      [`${W}/a`, `${W}/b/x`],
      [`${W}/a`, `${W}/a/-x`],
      [`${W}/a`, `${W}/a/x:y`],
      [`${W}/a`, `${W}/a/x\ny`],
      ['/data/projects/p10', '/data/projects/p10/x'],
    ];
    for (const [parent, target] of bad) {
      expect(() => sbxVmPlaceArgv({ name, workspace: W, parent, target })).toThrow(
        ProjectVmArgvError,
      );
    }
    expect(() => sbxVmRemoveArgv({ name, workspace: W, path: W })).toThrow(ProjectVmArgvError);
    expect(() => sbxVmRemoveArgv({ name, workspace: W, path: '/data/projects/p1x/y' })).toThrow(
      ProjectVmArgvError,
    );
    expect(() =>
      sbxVmPlaceArgv({ name: 'not-ours', workspace: W, parent: `${W}/a`, target: `${W}/a/b` }),
    ).toThrow(ProjectVmArgvError);
  });

  it('remove: `rm -rf` of one path inside the workspace', () => {
    expect(sbxVmRemoveArgv({ name, workspace: W, path: `${W}/worktrees/r/a` })).toEqual([
      '--no-input',
      'exec',
      name,
      'bash',
      '-c',
      VM_REMOVE_SCRIPT,
      'acp-remove',
      `${W}/worktrees/r/a`,
    ]);
    expect(VM_REMOVE_SCRIPT).toBe('exec rm -rf -- "$1"');
  });

  it('overwrite: plain relative paths only, never under `.git`, at most a batch', () => {
    const tree = `${W}/worktrees/r/a`;
    expect(sbxVmOverwriteArgv({ name, workspace: W, tree, remove: ['src/a.ts', '-odd'] })).toEqual([
      '--no-input',
      'exec',
      '-i',
      name,
      'bash',
      '-c',
      VM_OVERWRITE_SCRIPT,
      'acp-overwrite',
      tree,
      'src/a.ts',
      '-odd',
    ]);
    expect(VM_OVERWRITE_SCRIPT).toContain('rm -rf -- "$@"');
    for (const p of ['../x', '/abs', 'a//b', 'a/./b', '.git/config', '.git', '']) {
      expect(() => sbxVmOverwriteArgv({ name, workspace: W, tree, remove: [p] })).toThrow(
        ProjectVmArgvError,
      );
    }
    const many = Array.from({ length: VM_OVERWRITE_MAX_PATHS + 1 }, (_, i) => `f${i}`);
    expect(() => sbxVmOverwriteArgv({ name, workspace: W, tree, remove: many })).toThrow(
      ProjectVmArgvError,
    );
  });

  it('snapshot: GNU tar to stdout, pax format, `.git` and the names left out, literal patterns', () => {
    const tree = `${W}/worktrees/r/a`;
    expect(
      sbxVmSnapshotArgv({
        name,
        workspace: W,
        tree,
        names: ['node_modules', '.git'],
        paths: ['apps/web/dist'],
      }),
    ).toEqual([
      '--no-input',
      'exec',
      name,
      'tar',
      '-c',
      '-f',
      '-',
      '--format=pax',
      '--one-file-system',
      '--no-wildcards',
      '--no-anchored',
      '--exclude=.git',
      '--exclude=node_modules',
      '--anchored',
      '--exclude=./apps/web/dist',
      '-C',
      tree,
      '.',
    ]);
    expect(() =>
      sbxVmSnapshotArgv({ name, workspace: W, tree, names: ['a/b'], paths: [] }),
    ).toThrow(ProjectVmArgvError);
    expect(() =>
      sbxVmSnapshotArgv({ name, workspace: W, tree, names: [], paths: ['../x'] }),
    ).toThrow(ProjectVmArgvError);
    expect(() => sbxVmSnapshotArgv({ name, workspace: W, tree: W, names: [], paths: [] })).toThrow(
      ProjectVmArgvError,
    );
  });
});
