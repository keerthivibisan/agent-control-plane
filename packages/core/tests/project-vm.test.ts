import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROJECT_VM_MEMORY_MIB,
  PROJECT_VM_MAX_MEMORY_MIB,
  PROJECT_VM_MIN_MEMORY_MIB,
  PROJECT_VM_NAME,
  ProjectVmArgvError,
  ProjectVmSettingsSchema,
  ProjectVmStatusSchema,
  parseSbxList,
  projectVmName,
  projectVmStatusOf,
  sbxCreateArgv,
  sbxListArgv,
  sbxRemoveArgv,
  sbxStartArgv,
  sbxStopArgv,
  sbxVersionArgv,
} from '../src/index.js';

/*
 * ADR-0043: the project VM's name, settings, `sbx` argument arrays and `sbx ls --json` parser.
 * Synthetic names and paths only; nothing here runs `sbx`.
 */

const UUID = '0b9f2c1e-7a4d-4e2b-9c1a-5d6e7f8a9b0c';
const NAME = `acp-p-${UUID}`;
const FOLDER = `/home/user/.agent-control-plane/projects/${UUID}`;

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProjectVmArgvError) return error.code;
    throw error;
  }
  throw new Error('expected a ProjectVmArgvError');
}

describe('projectVmName', () => {
  it('names a VM after a UUID project id', () => {
    expect(projectVmName(UUID)).toBe(NAME);
    expect(PROJECT_VM_NAME.test(projectVmName(UUID))).toBe(true);
  });

  it('lowercases the id and accepts a short one', () => {
    expect(projectVmName('Shape')).toBe('acp-p-shape');
    expect(projectVmName('p1')).toBe('acp-p-p1');
  });

  it('refuses an id that cannot be a VM name', () => {
    for (const id of ['', 'a_b', 'a/b', 'a b', 'a.b', '../x', '-x', 'x\n', 'ünï', 'a'.repeat(58)]) {
      expect(
        codeOf(() => projectVmName(id)),
        JSON.stringify(id),
      ).toBe('invalid-name');
    }
  });

  it('accepts the longest id the pattern allows', () => {
    expect(projectVmName('a'.repeat(57))).toHaveLength(63);
  });
});

describe('PROJECT_VM_NAME', () => {
  it('matches only names the app makes', () => {
    expect(PROJECT_VM_NAME.test('acp-p-shape')).toBe(true);
    for (const name of [
      'acp-check-x',
      'acp-p-',
      'acp-p--x',
      'ACP-P-X',
      'acp-p-X',
      'acp-p-a_b',
      'xacp-p-a',
      'acp-p-a\n',
      'other',
    ]) {
      expect(PROJECT_VM_NAME.test(name), name).toBe(false);
    }
  });
});

describe('ProjectVmSettingsSchema', () => {
  it('defaults to 3 GiB', () => {
    expect(ProjectVmSettingsSchema.parse({})).toEqual({ memoryMiB: DEFAULT_PROJECT_VM_MEMORY_MIB });
    expect(DEFAULT_PROJECT_VM_MEMORY_MIB).toBe(3072);
  });

  it('accepts the limits and refuses outside them', () => {
    for (const memoryMiB of [PROJECT_VM_MIN_MEMORY_MIB, 1024, PROJECT_VM_MAX_MEMORY_MIB]) {
      expect(ProjectVmSettingsSchema.parse({ memoryMiB })).toEqual({ memoryMiB });
    }
    for (const memoryMiB of [511, 32_769, 0, -1, 1024.5, Number.NaN, '1024', null]) {
      expect(ProjectVmSettingsSchema.safeParse({ memoryMiB }).success, String(memoryMiB)).toBe(
        false,
      );
    }
  });
});

describe('ProjectVmStatusSchema', () => {
  it('lists the five statuses', () => {
    expect(ProjectVmStatusSchema.options).toEqual([
      'absent',
      'creating',
      'running',
      'stopped',
      'unavailable',
    ]);
  });
});

describe('sbx argument arrays', () => {
  it('builds create exactly', () => {
    expect(sbxCreateArgv({ name: NAME, memoryMiB: 3072, workspace: FOLDER })).toEqual([
      '--no-input',
      'create',
      '--name',
      NAME,
      '--memory',
      '3072m',
      '--skills',
      'off',
      '--no-progress',
      'claude',
      FOLDER,
    ]);
  });

  it('builds the memory flag at both limits', () => {
    const at = (memoryMiB: number) =>
      sbxCreateArgv({ name: 'acp-p-x', memoryMiB, workspace: '/data/x' });
    expect(at(512)).toContain('512m');
    expect(at(32_768)).toContain('32768m');
  });

  it('builds stop, remove, start, list and version exactly', () => {
    expect(sbxStopArgv(NAME)).toEqual(['--no-input', 'stop', NAME, '--json']);
    expect(sbxRemoveArgv(NAME)).toEqual(['--no-input', 'rm', '--force', NAME, '--json']);
    expect(sbxStartArgv(NAME)).toEqual(['--no-input', 'exec', NAME, 'true']);
    expect(sbxListArgv()).toEqual(['--no-input', 'ls', '--json']);
    expect(sbxVersionArgv()).toEqual(['version']);
  });

  it('refuses a hostile name in every builder that takes one', () => {
    const hostile = [
      'ACP-P-X',
      'acp-p-A',
      'acp-p-..',
      'acp-p-a b',
      'acp-p-a/b',
      '-acp-p-x',
      '--force',
      'acp-check-x',
      'acp-p-',
      `acp-p-${'a'.repeat(58)}`,
      '',
      'acp-p-x\n--force',
    ];
    for (const name of hostile) {
      const label = JSON.stringify(name);
      expect(
        codeOf(() => sbxStopArgv(name)),
        label,
      ).toBe('invalid-name');
      expect(
        codeOf(() => sbxRemoveArgv(name)),
        label,
      ).toBe('invalid-name');
      expect(
        codeOf(() => sbxStartArgv(name)),
        label,
      ).toBe('invalid-name');
      expect(
        codeOf(() => sbxCreateArgv({ name, memoryMiB: 1024, workspace: FOLDER })),
        label,
      ).toBe('invalid-name');
    }
  });

  it('refuses a workspace that is not absolute, normalized and plain', () => {
    const bad = [
      'relative/dir',
      '',
      '.',
      '/',
      '//',
      '/a/../b',
      '/a/./b',
      '/a//b',
      '/a/b/',
      '/a:/b',
      '/a/b:ro',
      '/a\nb',
      '/a\rb',
      '/a\0b',
      '/-x',
      '/a/-b',
      '/a/--mount',
      'C:/a',
      '~/a',
    ];
    for (const workspace of bad) {
      expect(
        codeOf(() => sbxCreateArgv({ name: 'acp-p-x', memoryMiB: 1024, workspace })),
        JSON.stringify(workspace),
      ).toBe('invalid-path');
    }
  });

  it('accepts a path with a dash inside a segment', () => {
    expect(
      sbxCreateArgv({ name: 'acp-p-x', memoryMiB: 1024, workspace: '/data/my-app/p-1' }).at(-1),
    ).toBe('/data/my-app/p-1');
  });

  it('refuses a memory size that is out of range or not an integer', () => {
    for (const memoryMiB of [0, 511, 32_769, -512, 1024.5, Number.NaN, Infinity, '1024' as never]) {
      expect(
        codeOf(() => sbxCreateArgv({ name: 'acp-p-x', memoryMiB, workspace: '/data/x' })),
        String(memoryMiB),
      ).toBe('invalid-memory');
    }
  });
});

describe('parseSbxList', () => {
  // A real `sbx ls --json` line from sbx v0.56.0 (spike 2026-12-22).
  const REAL =
    '[{"name":"acp-p-shape","id":"8ad7235b-e029-48e7-8883-2248a06041ba","agent":"shell","status":"running","last_used_at":"2026-12-22T09:54:16.859234Z","mounts":["/tmp/p2:/tmp/p2"],"workspaces":["/tmp/p2"],"memory":"1g","memory_mib":1024,"created_at":"2026-12-22T09:54:14Z"}]';

  it('reads the real sample', () => {
    expect(parseSbxList(REAL)).toEqual([
      {
        name: 'acp-p-shape',
        status: 'running',
        memoryMiB: 1024,
        workspaces: ['/tmp/p2'],
        createdAt: '2026-12-22T09:54:14Z',
      },
    ]);
  });

  it('reads an empty list', () => {
    expect(parseSbxList('[]')).toEqual([]);
  });

  it('fills what an entry leaves out', () => {
    expect(parseSbxList('[{"name":"acp-p-a","status":"stopped"}]')).toEqual([
      { name: 'acp-p-a', status: 'stopped', memoryMiB: null, workspaces: [], createdAt: null },
    ]);
  });

  it('returns null for output that is not a list of sandboxes', () => {
    for (const out of [
      '',
      'not json',
      'Error: daemon not running',
      '{}',
      '{"sandboxes":[]}',
      'null',
      '"x"',
      '[1]',
      '[null]',
      '[{"status":"running"}]',
      '[{"name":"","status":"running"}]',
      '[{"name":"a"}]',
      '[{"name":"a","status":"running","memory_mib":-1}]',
      '[{"name":"a","status":"running","memory_mib":1.5}]',
      '[{"name":"a","status":"running","workspaces":"/x"}]',
    ]) {
      expect(parseSbxList(out), out).toBeNull();
    }
  });

  it('takes 1000 entries and refuses 1001', () => {
    const entries = (n: number) =>
      JSON.stringify(
        Array.from({ length: n }, (_, i) => ({ name: `acp-p-${i}`, status: 'running' })),
      );
    expect(parseSbxList(entries(1000))).toHaveLength(1000);
    expect(parseSbxList(entries(1001))).toBeNull();
  });
});

describe('projectVmStatusOf', () => {
  const entry = (status: string) => ({
    name: 'acp-p-x',
    status,
    memoryMiB: null,
    workspaces: [],
    createdAt: null,
  });

  it('maps running and stopped', () => {
    expect(projectVmStatusOf(entry('running'))).toBe('running');
    expect(projectVmStatusOf(entry('stopped'))).toBe('stopped');
  });

  it('reads any other word as stopped, never as running', () => {
    for (const word of ['paused', 'creating', 'Running', 'RUNNING', 'exited', 'error', 'x']) {
      expect(projectVmStatusOf(entry(word)), word).toBe('stopped');
    }
  });

  it('reads no entry as absent', () => {
    expect(projectVmStatusOf(undefined)).toBe('absent');
  });
});
