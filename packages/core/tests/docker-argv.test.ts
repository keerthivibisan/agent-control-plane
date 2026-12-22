import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXECUTION_LIMITS,
  DockerArgvError,
  dockerRunArgv,
  type DockerArgvErrorCode,
  type DockerRunInput,
} from '../src/index.js';

/*
 * ADR-0041 §3–4: the `docker run` argument array for a harness setup step or check. Synthetic
 * ids and paths only; nothing here starts Docker.
 */

const ROOT = '/home/user/.agent-control-plane/worktrees/run-1/helper-1';
const SHA = 'a'.repeat(64);

function input(over: Partial<DockerRunInput> = {}): DockerRunInput {
  return {
    image: 'node:22',
    name: 'acp-check-0b9f2c1e-7a4d-4e2b-9c1a-5d6e7f8a9b0c',
    runId: 'run-1',
    projectId: 'proj-1',
    user: { uid: 501, gid: 20 },
    limits: DEFAULT_EXECUTION_LIMITS,
    network: 'none',
    root: ROOT,
    workdir: `${ROOT}/packages/web`,
    argv: ['pnpm', 'test'],
    ...over,
  };
}

function codeOf(over: Partial<DockerRunInput>): DockerArgvErrorCode | null {
  try {
    dockerRunArgv(input(over));
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(DockerArgvError);
    return (error as DockerArgvError).code;
  }
}

describe('dockerRunArgv (ADR-0041)', () => {
  it('builds the exact argument array for a check', () => {
    expect(dockerRunArgv(input())).toEqual([
      'run',
      '--rm',
      '--pull',
      'never',
      '--name',
      'acp-check-0b9f2c1e-7a4d-4e2b-9c1a-5d6e7f8a9b0c',
      '--label',
      'acp.run=run-1',
      '--label',
      'acp.project=proj-1',
      '--network',
      'none',
      '--user',
      '501:20',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '512',
      '--memory',
      '4096m',
      '--memory-swap',
      '4096m',
      '--cpus',
      '2',
      '--mount',
      `type=bind,source=${ROOT},target=${ROOT}`,
      '-w',
      `${ROOT}/packages/web`,
      '--env',
      'HOME=/tmp',
      'node:22',
      'pnpm',
      'test',
    ]);
  });

  it('labels "Run checks now" on the main branch as run main, with the checkout as workdir', () => {
    const argv = dockerRunArgv(input({ runId: null, workdir: ROOT }));
    expect(argv).toContain('acp.run=main');
    expect(argv[argv.indexOf('-w') + 1]).toBe(ROOT);
  });

  it('passes the bridge network and the limits through for an allowed setup step', () => {
    const argv = dockerRunArgv(
      input({
        network: 'bridge',
        limits: { pids: 64, memoryMiB: 256, cpus: 0.5 },
        argv: ['pnpm', 'install', '--frozen-lockfile'],
      }),
    );
    expect(argv.slice(argv.indexOf('--network'), argv.indexOf('--network') + 2)).toEqual([
      '--network',
      'bridge',
    ]);
    expect(argv).toEqual(expect.arrayContaining(['64', '256m', '0.5']));
    expect(argv.slice(-4)).toEqual(['node:22', 'pnpm', 'install', '--frozen-lockfile']);
  });

  it('keeps hostile arguments verbatim, one element each, after the image', () => {
    const hostile = ['make', '$(rm -rf /)', '--privileged', '-v', '/:/host', '; id', '`id`'];
    const argv = dockerRunArgv(input({ argv: hostile }));
    const image = argv.indexOf('node:22');
    expect(argv.slice(image + 1)).toEqual(hostile);
    // Nothing before the image came from the project's argv.
    expect(argv.slice(0, image)).not.toContain('--privileged');
    expect(argv.slice(0, image)).not.toContain('/:/host');
    expect(argv.filter((a) => a === '--privileged')).toHaveLength(1);
  });

  it('never builds shell text', () => {
    const argv = dockerRunArgv(input({ argv: ['pnpm', 'run', 'lint', 'fix'] }));
    expect(argv).not.toContain('sh');
    expect(argv).not.toContain('-c');
    expect(argv).not.toContain('pnpm run lint fix');
    expect(argv.some((a) => a.includes('pnpm '))).toBe(false);
  });

  it('accepts real image references', () => {
    for (const image of [
      'node:22',
      'alpine',
      'library/node:22-bookworm-slim',
      'ghcr.io/acme/acp-sandbox:1.2',
      'localhost:5000/a/b',
      'registry:5000/team/img:v1',
      `localhost:5000/a/b@sha256:${SHA}`,
      `node@sha256:${SHA}`,
      'my_org/my-image__x:TAG_1.0-rc',
    ]) {
      expect(codeOf({ image }), image).toBeNull();
    }
  });

  it('refuses hostile and malformed image references', () => {
    for (const image of [
      '--privileged',
      '-v/:/x',
      '-',
      'alpine;id',
      'alpine $(id)',
      'alpine`id`',
      'alpine|id',
      'Alpine',
      'Registry.io/a',
      'alpine\n',
      'alpine\0',
      ' alpine',
      '',
      'a'.repeat(256),
      'alpine@sha256:abc',
      `alpine@md5:${SHA}`,
      '../x',
      'a/../b',
      'alpine:',
      'alpine:-tag',
      'host:1:2/a',
      'a//b',
      '/alpine',
      'alpine/',
    ]) {
      expect(codeOf({ image }), JSON.stringify(image)).toBe('invalid-image');
    }
  });

  it('refuses hostile checkout paths', () => {
    for (const root of [
      'relative/path',
      '',
      '/',
      '/a/../b',
      '/a/./b',
      '/a//b',
      '/a/b/',
      '/a,b',
      '/a/b,readonly',
      '/a"b',
      '/a\nb',
      '/a\rb',
      '/a\0b',
      'C:\\repo',
    ]) {
      expect(codeOf({ root, workdir: root }), JSON.stringify(root)).toBe('invalid-path');
    }
  });

  it('refuses a working folder outside or beside the checkout', () => {
    for (const workdir of [
      `${ROOT}-evil`,
      `${ROOT}2`,
      '/home/user',
      '/',
      `${ROOT}/../helper-2`,
      `${ROOT}/a,b`,
      'packages/web',
    ]) {
      expect(codeOf({ workdir }), workdir).toBe('invalid-path');
    }
  });

  it('accepts paths with spaces, colons and equals signs, which --mount reads safely', () => {
    const root = '/Users/someone/My Projects/a:b=c';
    expect(codeOf({ root, workdir: `${root}/x` })).toBeNull();
    expect(dockerRunArgv(input({ root, workdir: root }))).toContain(
      `type=bind,source=${root},target=${root}`,
    );
  });

  it('refuses root, negative and fractional user ids', () => {
    for (const user of [
      { uid: 0, gid: 0 },
      { uid: 0, gid: 20 },
      { uid: -1, gid: 20 },
      { uid: 501, gid: -1 },
      { uid: 1.5, gid: 20 },
      { uid: Number.NaN, gid: 20 },
      { uid: 2 ** 53, gid: 20 },
    ]) {
      expect(codeOf({ user }), JSON.stringify(user)).toBe('invalid-user');
    }
  });

  it('refuses limits out of range', () => {
    for (const limits of [
      { pids: 0, memoryMiB: 4096, cpus: 2 },
      { pids: 100_000, memoryMiB: 4096, cpus: 2 },
      { pids: 512, memoryMiB: 1, cpus: 2 },
      { pids: 512, memoryMiB: 4096, cpus: 0 },
      { pids: 512, memoryMiB: 4096, cpus: 1000 },
      { pids: 512.5, memoryMiB: 4096, cpus: 2 },
    ]) {
      expect(codeOf({ limits }), JSON.stringify(limits)).toBe('invalid-limits');
    }
  });

  it('refuses an unknown network', () => {
    for (const network of ['host', 'container:other', 'default', '']) {
      expect(codeOf({ network: network as 'none' }), network).toBe('invalid-network');
    }
  });

  it('refuses invalid names and label values', () => {
    for (const name of ['', 'check-1', 'acp-check-', 'acp-check-A', 'acp-check-1;id', '--rm']) {
      expect(codeOf({ name }), name).toBe('invalid-name');
    }
    for (const projectId of ['', 'p 1', 'p=1', 'p\n1', 'a'.repeat(201)]) {
      expect(codeOf({ projectId }), projectId).toBe('invalid-label');
    }
    expect(codeOf({ runId: 'run,x' })).toBe('invalid-label');
  });

  it("keeps ADR-0017's bare command name rule for the project's command", () => {
    for (const argv of [
      [],
      ['/bin/sh', '-c', 'id'],
      ['sh -c id'],
      ['./run-tests'],
      ['PNPM', 'test'],
      ['-v', 'x'],
      ['pnpm', 'a\0b'],
      ['pnpm', ''],
    ]) {
      expect(codeOf({ argv }), JSON.stringify(argv)).toBe('invalid-argv');
    }
  });
});
