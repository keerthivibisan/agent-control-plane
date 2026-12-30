import { spawn as nodeSpawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CHECK_CONTAINER_NAME,
  DOCKER_NOT_INSTALLED,
  DOCKER_NOT_RUNNING,
  DOCKER_NO_ANSWER,
  createDockerClient,
} from '../../src/harness/docker.js';
import type { CheckSpawnFn, CheckSpawnOptions } from '../../src/harness/runner.js';
import { tempDir, write } from '../workspace/helpers.js';

/**
 * `docker` is a small Node script in a temp folder, driven by a scenario file. The real binary is
 * never started. The script runs as a real child process, so the module's process-group kill is
 * safe.
 */

const FAKE_DOCKER = `
import { appendFileSync, readFileSync } from 'node:fs';
const state = process.env.FAKE_DOCKER_STATE;
const args = process.argv.slice(2);
appendFileSync(state + '/calls.log', JSON.stringify(args) + '\\n');
const s = JSON.parse(readFileSync(state + '/scenario.json', 'utf8'));
if (s.hang) setInterval(() => {}, 1000);
else run();
function run() {
  const rest = args.slice(args.indexOf('--') + 1);
  // Like the real CLI: with the daemon down every command fails.
  if (s.down) { process.stderr.write('Cannot connect to the Docker daemon\\n'); process.exit(1); }
  if (args[0] === 'version') {
    console.log('29.2.0');
  } else if (args[0] === 'image') {
    if ((s.images ?? []).includes(args[args.length - 1])) console.log('sha256:abc');
    else process.exit(1);
  } else if (args[0] === 'ps') {
    if (s.psFail) process.exit(1);
    if (s.psRounds) {
      // The Nth listing prints the Nth round, so a test can show a sweep listing again.
      const n = readFileSync(state + '/calls.log', 'utf8').split('\\n')
        .filter((l) => l.startsWith('["ps"')).length - 1;
      process.stdout.write(s.psRounds[n] ?? '');
    } else process.stdout.write(s.psOutput ?? '');
  } else if (args[0] === 'volume') {
    if (args[1] === 'ls') {
      if (s.volumeLsFail) process.exit(1);
      process.stdout.write(s.volumes ?? '');
    } else if (args[1] === 'create') {
      if (s.volumeCreateFail) process.exit(1);
    } else if (args[1] === 'rm') {
      const stuck = s.volumesInUse ?? [];
      for (const name of rest) if (!stuck.includes(name)) console.log(name);
      process.exit(rest.some((name) => stuck.includes(name)) ? 1 : 0);
    }
  } else if (args[0] === 'run') {
    process.exit(s.runCode ?? 0);
  } else if (args[0] === 'kill' || (args[0] === 'rm' && s.nameResult)) {
    if (s.nameResult === 'gone') { process.stderr.write('Error: No such container: x\\n'); process.exit(1); }
    if (s.nameResult === 'fail') { process.stderr.write('permission denied\\n'); process.exit(1); }
  } else if (args[0] === 'rm') {
    const gone = s.gone ?? [];
    for (const id of rest) if (!gone.includes(id)) console.log(id);
    process.exit(rest.some((id) => gone.includes(id)) ? 1 : 0);
  }
}
`;

interface Scenario {
  down?: boolean;
  hang?: boolean;
  images?: string[];
  psOutput?: string;
  psRounds?: string[];
  psFail?: boolean;
  gone?: string[];
  /** How `docker kill <name>` and `docker rm -f <name>` end. */
  nameResult?: 'gone' | 'fail';
  /** ADR-0045: what `docker volume ls` prints, `volumeLsFail`: it fails. */
  volumes?: string;
  volumeLsFail?: boolean;
  volumeCreateFail?: boolean;
  /** Volumes `docker volume rm` cannot remove (a container uses them). */
  volumesInUse?: string[];
  /** The exit code of every `docker run` (the cache volume's ownership container). */
  runCode?: number;
}

interface SpawnCall {
  file: string;
  args: string[];
  options: CheckSpawnOptions;
}

function setup(scenario: Scenario = {}): {
  spawn: CheckSpawnFn;
  calls: SpawnCall[];
  logged: () => string[][];
} {
  const root = tempDir('acp-docker-');
  write(root, 'fake-docker.mjs', FAKE_DOCKER);
  write(root, 'state/scenario.json', JSON.stringify(scenario));
  const stateDir = join(root, 'state');
  const calls: SpawnCall[] = [];
  return {
    calls,
    spawn: (file, args, options) => {
      calls.push({ file, args: [...args], options });
      return nodeSpawn(process.execPath, [join(root, 'fake-docker.mjs'), ...args], {
        ...options,
        env: { ...options.env, FAKE_DOCKER_STATE: stateDir },
      });
    },
    logged: () => {
      try {
        const text = readFileSync(join(stateDir, 'calls.log'), 'utf8');
        return text
          .split('\n')
          .filter((l) => l !== '')
          .map((l) => JSON.parse(l) as string[]);
      } catch {
        return [];
      }
    },
  };
}

const notInstalled: CheckSpawnFn = (_file, _args, options) =>
  nodeSpawn('acp-no-such-binary-xyz', [], options);

const hex = (c: string): string => c.repeat(64);

function expectDockerCall(call: SpawnCall | undefined, args: string[]): void {
  expect(call?.file).toBe('docker');
  expect(call?.args).toEqual(args);
  expect(call?.options.shell).toBe(false);
  expect(call?.options.detached).toBe(process.platform !== 'win32');
}

describe('createDockerClient', { timeout: 30_000 }, () => {
  describe('available', () => {
    it('reports the server version when docker answers', async () => {
      const { spawn } = setup();
      expect(await createDockerClient({ spawn }).available()).toEqual({
        ok: true,
        version: '29.2.0',
      });
    });

    it('reports not running when the daemon is down', async () => {
      const { spawn } = setup({ down: true });
      expect(await createDockerClient({ spawn }).available()).toEqual({
        ok: false,
        reason: DOCKER_NOT_RUNNING,
      });
    });

    it('reports not installed when the docker command is missing', async () => {
      expect(await createDockerClient({ spawn: notInstalled }).available()).toEqual({
        ok: false,
        reason: DOCKER_NOT_INSTALLED,
      });
    });

    it('gives up on a docker that never answers', async () => {
      const { spawn } = setup({ hang: true });
      const result = await createDockerClient({ spawn, timeoutMs: 300 }).available();
      expect(result).toEqual({ ok: false, reason: DOCKER_NO_ANSWER });
    });
  });

  describe('commands', () => {
    it('runs docker version with the exact argv', async () => {
      const { spawn, calls } = setup();
      await createDockerClient({ spawn }).available();
      expect(calls).toHaveLength(1);
      expectDockerCall(calls[0], ['version', '--format', '{{.Server.Version}}']);
    });

    it('runs docker image inspect with the exact argv', async () => {
      const { spawn, calls } = setup({ images: ['node:22'] });
      await createDockerClient({ spawn }).imageExists('node:22');
      expectDockerCall(calls[0], ['image', 'inspect', '--format', '{{.Id}}', '--', 'node:22']);
    });

    it('runs docker kill with the exact argv', async () => {
      const { spawn, calls } = setup();
      await createDockerClient({ spawn }).kill('acp-check-abc');
      expect(calls).toHaveLength(1);
      expectDockerCall(calls[0], ['kill', '--', 'acp-check-abc']);
    });

    it('runs docker rm -f with the exact argv', async () => {
      const { spawn, calls } = setup();
      await createDockerClient({ spawn }).remove('acp-check-abc');
      expect(calls).toHaveLength(1);
      expectDockerCall(calls[0], ['rm', '-f', '--', 'acp-check-abc']);
    });

    it('runs docker ps with the exact argv', async () => {
      const { spawn, calls } = setup();
      await createDockerClient({ spawn }).sweep(new Set(['p1']));
      expectDockerCall(calls[0], [
        'ps',
        '--all',
        '--no-trunc',
        '--filter',
        'label=acp.project',
        '--format',
        '{{.ID}}\t{{.Label "acp.project"}}',
      ]);
    });
  });

  it('filters ACP_ and GIT_ variables out of the environment', async () => {
    const { spawn, calls } = setup();
    const env = { PATH: process.env.PATH, ACP_SECRET: 'x', GIT_DIR: 'y', HOME: '/h' };
    await createDockerClient({ spawn, env }).available();
    const passed = calls[0]?.options.env ?? {};
    expect(passed.PATH).toBe(process.env.PATH);
    expect(passed.HOME).toBe('/h');
    expect(passed).not.toHaveProperty('ACP_SECRET');
    expect(passed).not.toHaveProperty('GIT_DIR');
  });

  it("keeps the owner's GitHub tokens out of the docker environment (P9 review)", async () => {
    const { spawn, calls } = setup();
    const env = {
      PATH: process.env.PATH,
      GH_TOKEN: 'x',
      GITHUB_TOKEN: 'x',
      GH_ENTERPRISE_TOKEN: 'x',
      GITHUB_ENTERPRISE_TOKEN: 'x',
      HOME: '/h',
    };
    await createDockerClient({ spawn, env }).available();
    const passed = calls[0]?.options.env ?? {};
    expect(passed.HOME).toBe('/h');
    expect(Object.keys(passed).filter((k) => /token/i.test(k))).toEqual([]);
  });

  describe('imageExists', () => {
    it('is present when the image is on this computer', async () => {
      const { spawn } = setup({ images: ['node:22'] });
      expect(await createDockerClient({ spawn }).imageExists('node:22')).toBe('present');
    });

    it('is missing when the image is not there', async () => {
      const { spawn } = setup({ images: ['node:22'] });
      expect(await createDockerClient({ spawn }).imageExists('node:20')).toBe('missing');
    });

    for (const ref of ['--privileged', 'alpine;id']) {
      it(`treats ${ref} as missing without starting docker`, async () => {
        const { spawn, calls } = setup();
        expect(await createDockerClient({ spawn }).imageExists(ref)).toBe('missing');
        expect(calls).toHaveLength(0);
      });
    }

    it('is unavailable, not missing, when the daemon is down', async () => {
      const { spawn, calls } = setup({ down: true, images: ['node:22'] });
      expect(await createDockerClient({ spawn }).imageExists('node:22')).toBe('unavailable');
      expect(calls.map((c) => c.args[0])).toEqual(['image', 'version']);
    });

    it('is unavailable when docker never answers', async () => {
      const { spawn } = setup({ hang: true });
      const docker = createDockerClient({ spawn, timeoutMs: 300 });
      expect(await docker.imageExists('node:22')).toBe('unavailable');
    });

    it('is unavailable when docker is not installed', async () => {
      expect(await createDockerClient({ spawn: notInstalled }).imageExists('node:22')).toBe(
        'unavailable',
      );
    });
  });

  describe('kill and remove', () => {
    const hostile = ['--rm', 'acp-check-', 'other', 'acp-check-A', 'acp-check-1;id'];

    for (const name of hostile) {
      it(`refuse ${JSON.stringify(name)} without starting docker`, async () => {
        expect(CHECK_CONTAINER_NAME.test(name)).toBe(false);
        const { spawn, calls } = setup();
        const client = createDockerClient({ spawn });
        expect(await client.kill(name)).toBe(false);
        expect(await client.remove(name)).toBe(false);
        expect(calls).toHaveLength(0);
      });
    }

    it('say the container is gone when Docker stopped or removed it', async () => {
      const client = createDockerClient({ spawn: setup().spawn });
      expect(await client.kill('acp-check-abc')).toBe(true);
      expect(await client.remove('acp-check-abc')).toBe(true);
    });

    it('treat a container that is already gone as gone', async () => {
      const client = createDockerClient({ spawn: setup({ nameResult: 'gone' }).spawn });
      expect(await client.kill('acp-check-abc')).toBe(true);
      expect(await client.remove('acp-check-abc')).toBe(true);
    });

    it('report false when Docker refused, could not be reached or is missing', async () => {
      for (const client of [
        createDockerClient({ spawn: setup({ nameResult: 'fail' }).spawn }),
        createDockerClient({ spawn: setup({ down: true }).spawn }),
        createDockerClient({ spawn: setup({ hang: true }).spawn, timeoutMs: 300 }),
        createDockerClient({ spawn: notInstalled }),
      ]) {
        expect(await client.kill('acp-check-abc')).toBe(false);
        expect(await client.remove('acp-check-abc')).toBe(false);
      }
    });
  });

  describe('sweep', () => {
    const rows = (lines: string[]): string => lines.join('\n') + '\n';

    it('removes only hex ids of known projects', async () => {
      const [a, b, c] = [hex('a'), hex('b'), hex('c')];
      const { spawn, logged } = setup({
        psOutput: rows([
          `${a}\tp1`,
          `${b}\tp9`,
          'zzz\tp1',
          'abc123\tp1',
          '',
          `${c}\tp1`,
          `${hex('d')}`,
        ]),
      });
      const result = await createDockerClient({ spawn }).sweep(new Set(['p1']));
      expect(result).toEqual({ removed: 2 });
      expect(logged().filter((args) => args[0] === 'rm')).toEqual([['rm', '-f', '--', a, c]]);
    });

    it('does not count a container that was already gone', async () => {
      const [a, c] = [hex('a'), hex('c')];
      const { spawn } = setup({ psOutput: rows([`${a}\tp1`, `${c}\tp1`]), gone: [a] });
      expect(await createDockerClient({ spawn }).sweep(new Set(['p1']))).toEqual({ removed: 1 });
    });

    it('removes in batches of 50', async () => {
      const ids = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(64, '0'));
      const { spawn, logged } = setup({ psOutput: rows(ids.map((id) => `${id}\tp1`)) });
      const result = await createDockerClient({ spawn }).sweep(new Set(['p1']));
      const removals = logged().filter((args) => args[0] === 'rm');
      expect(removals).toHaveLength(2);
      expect(removals[0]).toEqual(['rm', '-f', '--', ...ids.slice(0, 50)]);
      expect(removals[1]).toEqual(['rm', '-f', '--', ids[50]]);
      expect(result).toEqual({ removed: 51 });
    });

    it('lists again after a listing cut short by the output cap, never acting on a partial row', async () => {
      // About 200 KiB of rows: well past the 64 KiB cap, in several pipe chunks.
      const ids = Array.from({ length: 3000 }, (_, i) => (i + 1).toString(16).padStart(64, '0'));
      const { spawn, logged } = setup({
        psRounds: [rows(ids.map((id) => `${id}\tp1`)), ''],
      });
      const result = await createDockerClient({ spawn }).sweep(new Set(['p1']));
      const calls = logged();
      expect(calls.filter((args) => args[0] === 'ps')).toHaveLength(2);
      const removed = calls.filter((args) => args[0] === 'rm').flatMap((args) => args.slice(3));
      expect(removed.length).toBeGreaterThan(0);
      expect(removed.length).toBeLessThan(ids.length);
      for (const id of removed) expect(ids).toContain(id);
      expect(result).toEqual({ removed: removed.length });
    });

    it('removes nothing when listing fails', async () => {
      const { spawn, logged } = setup({ psFail: true, psOutput: `${hex('a')}\tp1\n` });
      expect(await createDockerClient({ spawn }).sweep(new Set(['p1']))).toEqual({ removed: 0 });
      expect(logged().filter((args) => args[0] === 'rm')).toEqual([]);
    });
  });
});

/* ADR-0045: the dependency cache volumes, through a scripted `docker`. */

const KEY_A = '0000000000000001';
const KEY_B = '0000000000000002';
const KEY_C = '0000000000000003';
const KEY_D = '0000000000000004';
const vol = (project: string, key: string): string => `acp-deps-${project}-${key}`;
const row = (name: string, project = 'p1', kind = 'deps'): string =>
  `${name}\t${project}\t${kind}\n`;
const removedBy = (logged: string[][]): string[][] =>
  logged.filter((c) => c[0] === 'volume' && c[1] === 'rm').map((c) => c.slice(3));

describe('prepareDepVolume (ADR-0045)', { timeout: 30_000 }, () => {
  const input = {
    projectId: 'p1',
    volume: vol('p1', KEY_A),
    image: 'node:22',
    user: { uid: 501, gid: 20 },
    name: 'acp-check-init-1',
  };

  it('creates the labelled volume, then hands it to the step user in a container', async () => {
    const { spawn, calls, logged } = setup();
    expect(await createDockerClient({ spawn }).prepareDepVolume(input)).toBe(true);
    expect(logged()).toEqual([
      [
        'volume',
        'create',
        '--label',
        'acp.project=p1',
        '--label',
        'acp.kind=deps',
        '--',
        input.volume,
      ],
      expect.arrayContaining([
        'run',
        '--user',
        '0:0',
        '--cap-add',
        'CHOWN',
        '--entrypoint',
        'chown',
        '501:20',
      ]),
    ]);
    for (const call of calls) expect(call.file).toBe('docker');
    expect(calls.every((c) => c.options.shell === false)).toBe(true);
  });

  it('is false, and starts no container, when the volume cannot be created', async () => {
    const { spawn, logged } = setup({ volumeCreateFail: true });
    expect(await createDockerClient({ spawn }).prepareDepVolume(input)).toBe(false);
    expect(logged().map((c) => c[0])).toEqual(['volume']);
  });

  it('is false when the ownership container fails', async () => {
    const { spawn } = setup({ runCode: 125 });
    expect(await createDockerClient({ spawn }).prepareDepVolume(input)).toBe(false);
  });

  it('refuses a foreign volume or root without starting docker', async () => {
    const { spawn, logged } = setup();
    const docker = createDockerClient({ spawn });
    expect(await docker.prepareDepVolume({ ...input, volume: vol('p2', KEY_A) })).toBe(false);
    expect(await docker.prepareDepVolume({ ...input, user: { uid: 0, gid: 0 } })).toBe(false);
    expect(await docker.prepareDepVolume({ ...input, projectId: '--all' })).toBe(false);
    expect(logged()).toEqual([]);
  });
});

describe('sweepDepVolumes (ADR-0045 §4)', { timeout: 30_000 }, () => {
  const used: Record<string, string> = {
    [vol('p1', KEY_A)]: '2026-12-01T00:00:00.000Z',
    [vol('p1', KEY_B)]: '2026-12-03T00:00:00.000Z',
    [vol('p1', KEY_C)]: '2026-12-02T00:00:00.000Z',
    [vol('p1', KEY_D)]: '2026-12-04T00:00:00.000Z',
  };
  const lastUsed = (name: string): string | null => used[name] ?? null;
  const four = Object.keys(used)
    .map((n) => row(n))
    .join('');

  it('lists by both labels and keeps the two newest by last use', async () => {
    const { spawn, logged } = setup({ volumes: four });
    const swept = await createDockerClient({ spawn }).sweepDepVolumes('p1', lastUsed, 2);
    expect(logged()[0]).toEqual([
      'volume',
      'ls',
      '--filter',
      'label=acp.project=p1',
      '--filter',
      'label=acp.kind=deps',
      '--format',
      '{{.Name}}\t{{.Label "acp.project"}}\t{{.Label "acp.kind"}}',
    ]);
    // D (12-04) and B (12-03) stay; C (12-02) and A (12-01) go.
    expect(swept.removed.sort()).toEqual([vol('p1', KEY_A), vol('p1', KEY_C)]);
    // Oldest last: one `volume rm` with C (12-02), then A (12-01).
    expect(removedBy(logged())).toEqual([[vol('p1', KEY_C), vol('p1', KEY_A)]]);
  });

  it('keeps everything when there are two or fewer, and counts only what Docker removed', async () => {
    const two = row(vol('p1', KEY_A)) + row(vol('p1', KEY_B));
    const first = setup({ volumes: two });
    expect(
      await createDockerClient({ spawn: first.spawn }).sweepDepVolumes('p1', lastUsed, 2),
    ).toEqual({
      removed: [],
    });
    expect(removedBy(first.logged())).toEqual([]);

    const busy = setup({ volumes: four, volumesInUse: [vol('p1', KEY_C)] });
    const swept = await createDockerClient({ spawn: busy.spawn }).sweepDepVolumes(
      'p1',
      lastUsed,
      2,
    );
    expect(swept.removed).toEqual([vol('p1', KEY_A)]);
  });

  it('counts a volume with no recorded use as the oldest', async () => {
    const { spawn } = setup({ volumes: four });
    const swept = await createDockerClient({ spawn }).sweepDepVolumes(
      'p1',
      (n) => (n === vol('p1', KEY_D) ? null : (used[n] ?? null)),
      2,
    );
    // D is unknown, so it is the oldest of the four; C and B stay.
    expect(swept.removed.sort()).toEqual([vol('p1', KEY_A), vol('p1', KEY_D)]);
  });

  it('ignores foreign names, look-alikes and wrong labels, even when docker lists them', async () => {
    const hostile =
      // Another project's volume, listed under this project's label by a hostile daemon.
      row(vol('p2', KEY_A)) +
      // A project whose id extends this one's.
      row(`acp-deps-p1-${KEY_A}-${KEY_B}`) +
      row(`acp-deps-p1-${KEY_A}x`) +
      row('acp-deps-p1-ABCDEF0123456789') +
      // The right name with the wrong labels.
      row(vol('p1', KEY_B), 'p2') +
      row(vol('p1', KEY_C), 'p1', 'other') +
      row(vol('p1', KEY_D), '', '') +
      // Not a cache volume at all.
      row('some-user-volume') +
      row('--all') +
      'broken line\n' +
      `${vol('p1', KEY_A)}\tp1\tdeps\textra\n`;
    const { spawn, logged } = setup({ volumes: hostile });
    const swept = await createDockerClient({ spawn }).sweepDepVolumes('p1', () => null, 0);
    expect(swept.removed).toEqual([]);
    expect(removedBy(logged())).toEqual([]);
  });

  it('does nothing when the listing fails or the project id is hostile', async () => {
    const failing = setup({ volumeLsFail: true, volumes: four });
    expect(
      await createDockerClient({ spawn: failing.spawn }).sweepDepVolumes('p1', lastUsed, 2),
    ).toEqual({ removed: [] });
    expect(removedBy(failing.logged())).toEqual([]);

    const hostile = setup({ volumes: four });
    expect(
      await createDockerClient({ spawn: hostile.spawn }).sweepDepVolumes('--all', lastUsed, 2),
    ).toEqual({ removed: [] });
    expect(hostile.logged()).toEqual([]);
  });
});

describe('removeDepVolumes (ADR-0045 §4)', { timeout: 30_000 }, () => {
  it('removes every cache volume of the project and nothing else', async () => {
    const listed =
      row(vol('p1', KEY_A)) +
      row(vol('p1', KEY_B)) +
      row(vol('p2', KEY_C)) +
      row('some-user-volume') +
      row(vol('p1', KEY_D), 'p1', 'other');
    const { spawn, logged } = setup({ volumes: listed });
    const result = await createDockerClient({ spawn }).removeDepVolumes('p1');
    expect(result.removed.sort()).toEqual([vol('p1', KEY_A), vol('p1', KEY_B)]);
    expect(removedBy(logged())).toEqual([[vol('p1', KEY_A), vol('p1', KEY_B)]]);
  });

  it('removes nothing when there is none, and never calls rm without a name', async () => {
    const { spawn, logged } = setup({ volumes: '' });
    expect(await createDockerClient({ spawn }).removeDepVolumes('p1')).toEqual({ removed: [] });
    expect(removedBy(logged())).toEqual([]);
  });
});
