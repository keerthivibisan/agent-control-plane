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
