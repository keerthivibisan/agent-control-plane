import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXECUTION_LIMITS,
  DEP_CACHE_ENV,
  DEP_CACHE_KEEP,
  DEP_CACHE_MOUNT,
  DockerArgvError,
  ExecutionSettingsSchema,
  HarnessStatusSchema,
  depCacheEnabled,
  depCacheInitArgv,
  depVolumeCreateArgv,
  depVolumeListArgv,
  depVolumeName,
  depVolumeRemoveArgv,
  dockerRunArgv,
  isDepVolumeOf,
  isLockfileName,
  type DockerRunInput,
} from '../src/index.js';
import { DependencyCacheRequestSchema } from '../src/api/index.js';

/*
 * ADR-0045: the dependency cache of setup steps. Pure argument builders, names and the lockfile
 * rule, with hostile project ids and paths. Nothing here starts Docker.
 */

const KEY = '0123456789abcdef';
const ROOT = '/home/user/.agent-control-plane/worktrees/run-1/helper-1';
const NAME = 'acp-check-0b9f2c1e-7a4d-4e2b-9c1a-5d6e7f8a9b0c';

function input(over: Partial<DockerRunInput> = {}): DockerRunInput {
  return {
    image: 'node:22',
    name: NAME,
    runId: 'run-1',
    projectId: 'proj-1',
    user: { uid: 501, gid: 20 },
    limits: DEFAULT_EXECUTION_LIMITS,
    network: 'none',
    root: ROOT,
    workdir: ROOT,
    argv: ['pnpm', 'install'],
    ...over,
  };
}

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(DockerArgvError);
    return (error as DockerArgvError).code;
  }
};

describe('isLockfileName', () => {
  it('accepts the lockfiles of ADR-0045 §3', () => {
    for (const name of [
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'bun.lockb',
      'requirements.txt',
      'requirements-dev.txt',
      'requirements_test.txt',
      'poetry.lock',
      'uv.lock',
      'Pipfile.lock',
      'Cargo.lock',
      'go.sum',
      'Gemfile.lock',
    ]) {
      expect(isLockfileName(name), name).toBe(true);
    }
  });

  it('refuses everything else, paths and look-alikes included', () => {
    for (const name of [
      'package.json',
      'Cargo.toml',
      'go.mod',
      'requirements',
      'requirements.md',
      'xrequirements.txt',
      'Requirements.txt',
      'requirements/base.txt',
      'requirements\n.txt',
      'requirements .txt',
      '../package-lock.json',
      'sub/yarn.lock',
      'PACKAGE-LOCK.JSON',
      '',
    ]) {
      expect(isLockfileName(name), JSON.stringify(name)).toBe(false);
    }
  });
});

describe('the volume name', () => {
  it('is acp-deps-<projectId>-<key>', () => {
    expect(depVolumeName('proj-1', KEY)).toBe(`acp-deps-proj-1-${KEY}`);
    expect(DEP_CACHE_KEEP).toBe(2);
  });

  it('refuses a project id or key that could change its meaning', () => {
    for (const id of [
      '',
      '--rm',
      '-x',
      '.x',
      'a b',
      'a;b',
      'a/b',
      '../x',
      'a\nb',
      'a,b',
      'x'.repeat(200),
    ]) {
      expect(
        codeOf(() => depVolumeName(id, KEY)),
        JSON.stringify(id),
      ).toBe('invalid-cache');
    }
    for (const key of [
      '',
      'ABCDEF0123456789',
      '0123456789abcde',
      '0123456789abcdef0',
      'zzzzzzzzzzzzzzzz',
    ]) {
      expect(
        codeOf(() => depVolumeName('proj-1', key)),
        key,
      ).toBe('invalid-cache');
    }
  });

  it("matches only the project's own volumes, exactly", () => {
    expect(isDepVolumeOf('proj-1', `acp-deps-proj-1-${KEY}`)).toBe(true);
    // Another project whose id starts with this one's id plus a key-like tail.
    expect(isDepVolumeOf('proj-1', `acp-deps-proj-1-${KEY}-${KEY}`)).toBe(false);
    expect(isDepVolumeOf('proj-1', `acp-deps-proj-1-${KEY}x`)).toBe(false);
    expect(isDepVolumeOf('proj-1', `acp-deps-proj-2-${KEY}`)).toBe(false);
    expect(isDepVolumeOf('proj-1', `acp-deps-proj-1-${KEY.toUpperCase()}`)).toBe(false);
    expect(isDepVolumeOf('proj-1', `acp-check-proj-1-${KEY}`)).toBe(false);
    expect(isDepVolumeOf('proj-1', 'proj-1')).toBe(false);
    expect(isDepVolumeOf('proj-1', '')).toBe(false);
    // The project `proj-1-0123456789abcdef`'s volume is not `proj-1`'s.
    expect(isDepVolumeOf('proj-1', depVolumeName(`proj-1-${KEY}`, KEY))).toBe(false);
    expect(isDepVolumeOf('proj-1-0123456789abcdef', depVolumeName('proj-1', KEY))).toBe(false);
    // A hostile id never matches anything.
    expect(isDepVolumeOf('--rm', `acp-deps---rm-${KEY}`)).toBe(false);
  });
});

describe('the docker volume commands', () => {
  const volume = `acp-deps-proj-1-${KEY}`;

  it('creates a volume with both labels', () => {
    expect(depVolumeCreateArgv('proj-1', volume)).toEqual([
      'volume',
      'create',
      '--label',
      'acp.project=proj-1',
      '--label',
      'acp.kind=deps',
      '--',
      volume,
    ]);
  });

  it('lists by both labels and prints the labels for the name check', () => {
    expect(depVolumeListArgv('proj-1')).toEqual([
      'volume',
      'ls',
      '--filter',
      'label=acp.project=proj-1',
      '--filter',
      'label=acp.kind=deps',
      '--format',
      '{{.Name}}\t{{.Label "acp.project"}}\t{{.Label "acp.kind"}}',
    ]);
    expect(codeOf(() => depVolumeListArgv('--all'))).toBe('invalid-cache');
  });

  it("removes only the project's own volumes, after `--`", () => {
    const other = `acp-deps-proj-2-${KEY}`;
    expect(depVolumeRemoveArgv('proj-1', [volume])).toEqual(['volume', 'rm', '--', volume]);
    expect(codeOf(() => depVolumeRemoveArgv('proj-1', [volume, other]))).toBe('invalid-cache');
    expect(codeOf(() => depVolumeRemoveArgv('proj-1', ['-f']))).toBe('invalid-cache');
    expect(codeOf(() => depVolumeRemoveArgv('proj-1', ['--all']))).toBe('invalid-cache');
    expect(codeOf(() => depVolumeRemoveArgv('proj-1', []))).toBe('invalid-cache');
    expect(codeOf(() => depVolumeCreateArgv('proj-1', other))).toBe('invalid-cache');
  });
});

describe('depCacheInitArgv', () => {
  const base = {
    image: 'node:22',
    name: NAME,
    projectId: 'proj-1',
    volume: `acp-deps-proj-1-${KEY}`,
    user: { uid: 501, gid: 20 },
  };

  it('is the one root container, with no network, only CHOWN and only the volume', () => {
    const argv = depCacheInitArgv(base);
    expect(argv).toEqual([
      'run',
      '--rm',
      '--pull',
      'never',
      '--name',
      NAME,
      '--label',
      'acp.project=proj-1',
      '--network',
      'none',
      '--user',
      '0:0',
      '--cap-drop',
      'ALL',
      '--cap-add',
      'CHOWN',
      '--security-opt',
      'no-new-privileges',
      '--read-only',
      '--pids-limit',
      '64',
      '--memory',
      '256m',
      '--memory-swap',
      '256m',
      '--cpus',
      '0.5',
      '--mount',
      `type=volume,source=acp-deps-proj-1-${KEY},target=${DEP_CACHE_MOUNT}`,
      '--entrypoint',
      'chown',
      'node:22',
      '501:20',
      DEP_CACHE_MOUNT,
    ]);
    // The entrypoint is docker's own option, before the image; only the two chown arguments follow it.
    expect(argv.indexOf('--entrypoint')).toBeLessThan(argv.indexOf('node:22'));
    expect(argv.slice(argv.indexOf('node:22') + 1)).toEqual(['501:20', DEP_CACHE_MOUNT]);
    // No bind mount of any checkout, and no environment.
    expect(argv.join(' ')).not.toContain('type=bind');
    expect(argv).not.toContain('--env');
  });

  it('refuses root as the target user, a foreign volume, a hostile name or image', () => {
    expect(codeOf(() => depCacheInitArgv({ ...base, user: { uid: 0, gid: 0 } }))).toBe(
      'invalid-user',
    );
    expect(codeOf(() => depCacheInitArgv({ ...base, user: { uid: 501, gid: -1 } }))).toBe(
      'invalid-user',
    );
    expect(codeOf(() => depCacheInitArgv({ ...base, user: { uid: 1.5, gid: 1 } }))).toBe(
      'invalid-user',
    );
    expect(codeOf(() => depCacheInitArgv({ ...base, volume: `acp-deps-proj-2-${KEY}` }))).toBe(
      'invalid-cache',
    );
    expect(codeOf(() => depCacheInitArgv({ ...base, name: 'acp-check-A B' }))).toBe('invalid-name');
    expect(codeOf(() => depCacheInitArgv({ ...base, image: '--privileged' }))).toBe(
      'invalid-image',
    );
    expect(codeOf(() => depCacheInitArgv({ ...base, image: '' }))).toBe('invalid-image');
  });
});

describe('dockerRunArgv with a dependency cache (setup steps)', () => {
  const volume = `acp-deps-proj-1-${KEY}`;

  it('adds the volume mount after the checkout mount and the cache environment after HOME', () => {
    const plain = dockerRunArgv(input());
    const argv = dockerRunArgv(input({ depCache: { volume } }));
    const image = argv.indexOf('node:22');
    const mountAt = argv.indexOf(`type=volume,source=${volume},target=${DEP_CACHE_MOUNT}`);
    expect(mountAt).toBeGreaterThan(0);
    expect(argv[mountAt - 1]).toBe('--mount');
    expect(argv[mountAt - 2]).toBe(`type=bind,source=${ROOT},target=${ROOT}`);
    const env = argv.flatMap((a, i) => (argv[i - 1] === '--env' ? [a] : []));
    expect(env).toEqual([
      'HOME=/tmp',
      'XDG_CACHE_HOME=/acp-cache/xdg',
      'npm_config_cache=/acp-cache/npm',
      'npm_config_store_dir=/acp-cache/pnpm-store',
      'PIP_CACHE_DIR=/acp-cache/pip',
      'CARGO_HOME=/acp-cache/cargo',
      'GOMODCACHE=/acp-cache/go',
    ]);
    expect(DEP_CACHE_ENV).toHaveLength(6);
    // Yarn Berry's own cacheFolder (zero-installs) must stay as the project sets it.
    expect(DEP_CACHE_ENV.map(([name]) => name)).not.toContain('YARN_CACHE_FOLDER');
    expect(argv.join(' ')).not.toContain('YARN');
    // Everything docker reads comes before the image; the step's own argv is untouched after it.
    expect(mountAt).toBeLessThan(image);
    expect(argv.slice(image)).toEqual(['node:22', 'pnpm', 'install']);
    // Without the cache, the same input has none of it.
    expect(plain.join(' ')).not.toContain('acp-cache');
    expect(plain.join(' ')).not.toContain('type=volume');
  });

  it("refuses a volume that is not the project's own", () => {
    for (const bad of [
      `acp-deps-proj-2-${KEY}`,
      `acp-deps-proj-1-${KEY}-${KEY}`,
      'acp-deps-proj-1-nothex',
      '/etc',
      `${ROOT},target=/`,
      '',
    ]) {
      expect(
        codeOf(() => dockerRunArgv(input({ depCache: { volume: bad } }))),
        bad,
      ).toBe('invalid-cache');
    }
  });

  it('keeps hostile project ids and paths out, with or without a cache', () => {
    for (const projectId of ['--rm', 'a b', 'p;rm -rf /', 'p\nq', 'p,q']) {
      expect(
        codeOf(() => dockerRunArgv(input({ projectId, depCache: { volume } }))),
      ).not.toBeNull();
    }
    for (const root of [`${ROOT},readonly`, `${ROOT}"x`, `${ROOT}\nx`, `${ROOT}/../x`, '/']) {
      expect(
        codeOf(() => dockerRunArgv(input({ root, workdir: root, depCache: { volume } }))),
        root,
      ).toBe('invalid-path');
    }
  });
});

describe('the setting', () => {
  const docker = {
    backend: 'docker',
    image: 'node:22',
    limits: DEFAULT_EXECUTION_LIMITS,
    network: 'none',
  } as const;

  it('is on unless switched off, and only for the docker backend', () => {
    expect(depCacheEnabled({ backend: 'host' })).toBe(false);
    expect(depCacheEnabled(docker)).toBe(true);
    expect(depCacheEnabled({ ...docker, cacheDeps: true })).toBe(true);
    expect(depCacheEnabled({ ...docker, cacheDeps: false })).toBe(false);
  });

  it('keeps a setting stored before it as it was, and refuses a non-boolean', () => {
    expect(ExecutionSettingsSchema.parse(docker)).not.toHaveProperty('cacheDeps');
    expect(ExecutionSettingsSchema.parse({ ...docker, cacheDeps: false }).backend).toBe('docker');
    expect(ExecutionSettingsSchema.safeParse({ ...docker, cacheDeps: 'no' }).success).toBe(false);
  });

  it('is part of the harness status, and the request is closed', () => {
    const base = {
      state: 'ready',
      checkedAt: '2026-12-20T10:00:00.000Z',
      problems: [],
      checks: [],
    };
    const execution = { backend: 'docker', image: 'node:22', ready: true, cacheDeps: false };
    expect(HarnessStatusSchema.parse({ ...base, execution }).execution).toEqual(execution);
    expect(DependencyCacheRequestSchema.parse({ enabled: false })).toEqual({ enabled: false });
    expect(DependencyCacheRequestSchema.safeParse({ enabled: 'yes' }).success).toBe(false);
    expect(DependencyCacheRequestSchema.safeParse({ enabled: true, image: 'x' }).success).toBe(
      false,
    );
    expect(DependencyCacheRequestSchema.safeParse({}).success).toBe(false);
  });
});
