import { spawn as nodeSpawn } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_EXECUTION_LIMITS,
  DEP_CACHE_ENV,
  MAX_CHECK_OUTPUT_BYTES,
  type ExecutionSettings,
  type HarnessCheck,
  type HarnessSetupStep,
  depVolumeName,
} from '@acp/core';
import { describe, expect, it } from 'vitest';
import { depCacheKey } from '../../src/harness/dep-cache.js';
import {
  BRANCH_CHECK_NOTE,
  ChecksShutdown,
  DOCKER_RUN_FAILED_NOTE,
  EXECUTION_UNREADABLE_NOTE,
  createCheckRunner,
  dockerImageMissingNote,
  dockerUnavailableNote,
  setupFailureNote,
  type CheckSpawnFn,
  type CheckSpawnOptions,
  type DepVolumeInput,
  type DockerClient,
} from '../../src/harness/index.js';
import { tempDir, write } from '../workspace/helpers.js';

/**
 * ADR-0041: the Docker backend of the check runner. The real `docker` is never started: `docker`
 * is a fake client for preflight/kill/remove, and every `docker run` is answered by a small Node
 * script that reads the command after the image from the argv the runner built.
 */

const IMAGE = 'acp-test/image:1';
const posix = process.platform !== 'win32';

const FAKE_RUN = [
  `const args = process.argv.slice(2);`,
  `const cmd = args[args.indexOf('${IMAGE}') + 2];`,
  `if (cmd === 'pass') console.log('ok');`,
  `else if (cmd === 'fail') { console.error('boom'); process.exit(3); }`,
  `else if (cmd === 'hang') { console.log('started'); setInterval(() => {}, 1000); }`,
  `else if (cmd === 'exit125') process.exit(125);`,
  `else if (cmd === 'noisy') {`,
  `  for (let i = 0; i < 1500; i++) console.log('line ' + i + ' ' + 'x'.repeat(70));`,
  `  console.log('final api_key=sk_live_abcdef123456');`,
  `}`,
].join('\n');

interface Call {
  file: string;
  args: string[];
  options: CheckSpawnOptions;
}

interface Fakes {
  spawn: CheckSpawnFn;
  calls: Call[];
  docker: DockerClient;
  availableCalls: number;
  imageCalls: string[];
  killed: string[];
  removed: string[];
  /** ADR-0045: each cache volume made ready, each sweep after a setup run. */
  prepared: DepVolumeInput[];
  swept: { projectId: string; keep: number | undefined; lastUsed: (v: string) => string | null }[];
}

function fakes(opts: {
  scriptDir: string;
  down?: string;
  image?: 'present' | 'missing' | 'unavailable';
  /** What `prepareDepVolume` answers (default: ready). */
  volumeReady?: boolean;
}): Fakes {
  const script = join(opts.scriptDir, 'fake-run.mjs');
  write(opts.scriptDir, 'fake-run.mjs', FAKE_RUN);
  const f: Fakes = {
    calls: [],
    availableCalls: 0,
    imageCalls: [],
    killed: [],
    removed: [],
    prepared: [],
    swept: [],
    spawn: (file, args, options) => {
      f.calls.push({ file, args: [...args], options });
      // Only `docker run` is faked; a host command runs as itself.
      if (file === 'docker') return nodeSpawn(process.execPath, [script, ...args], options);
      return nodeSpawn(file, args, options);
    },
    docker: {
      available: () => {
        f.availableCalls += 1;
        return Promise.resolve(
          opts.down === undefined
            ? { ok: true, version: '27.0' }
            : { ok: false, reason: opts.down },
        );
      },
      imageExists: (image) => {
        f.imageCalls.push(image);
        return Promise.resolve(opts.image ?? 'present');
      },
      kill: (name) => {
        f.killed.push(name);
        return Promise.resolve(true);
      },
      remove: (name) => {
        f.removed.push(name);
        return Promise.resolve(true);
      },
      sweep: () => Promise.resolve({ removed: 0 }),
      prepareDepVolume: (input) => {
        f.prepared.push(input);
        return Promise.resolve(opts.volumeReady ?? true);
      },
      sweepDepVolumes: (projectId, lastUsed, keep) => {
        f.swept.push({ projectId, keep, lastUsed });
        return Promise.resolve({ removed: [] });
      },
      removeDepVolumes: () => Promise.resolve({ removed: [] }),
    },
  };
  return f;
}

const settings =
  (network: 'none' | 'bridge' = 'bridge') =>
  (): ExecutionSettings => ({
    backend: 'docker',
    image: IMAGE,
    limits: DEFAULT_EXECUTION_LIMITS,
    network,
  });

let seq = 0;
const ids = (): string => `id-${++seq}`;
const base = { projectId: 'p1', runId: 'r1', agentRunId: 'a1' };

const check = (id: string, argv: string[], over: Partial<HarnessCheck> = {}): HarnessCheck => ({
  id,
  name: `Check ${id}`,
  argv,
  timeoutSec: 30,
  required: true,
  ...over,
});

const step = (
  id: string,
  argv: string[],
  over: Partial<HarnessSetupStep> = {},
): HarnessSetupStep => ({ id, name: `Step ${id}`, argv, timeoutSec: 30, ...over });

function setup(): { root: string; scriptDir: string } {
  const root = tempDir('acp-docker-root-');
  mkdirSync(join(root, 'pkg'));
  return { root, scriptDir: tempDir('acp-docker-fake-') };
}

function runnerFor(f: Fakes, over: Partial<Parameters<typeof createCheckRunner>[0]> = {}) {
  return createCheckRunner({
    spawn: f.spawn,
    docker: f.docker,
    execution: settings(),
    user: () => ({ uid: 501, gid: 20 }),
    newId: ids,
    killGraceMs: 200,
    env: { PATH: process.env['PATH'] },
    ...over,
  });
}

const networkOf = (args: string[]): string | undefined => args[args.indexOf('--network') + 1];

describe('createCheckRunner with the Docker backend', { timeout: 30_000 }, () => {
  it('spawns docker with the exact argv for a passing check', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    const runner = createCheckRunner({
      spawn: f.spawn,
      docker: f.docker,
      execution: settings(),
      user: () => ({ uid: 501, gid: 20 }),
      newId: () => 'one',
      killGraceMs: 200,
      env: { PATH: process.env['PATH'] },
    });
    const [result] = await runner.run({ ...base, root, checks: [check('c', ['pnpm', 'pass'])] });
    const real = realpathSync(root);
    expect(result?.status).toBe('passed');
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.file).toBe('docker');
    expect(f.calls[0]?.args).toEqual([
      'run',
      '--rm',
      '--pull',
      'never',
      '--name',
      'acp-check-one',
      '--label',
      'acp.run=r1',
      '--label',
      'acp.project=p1',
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
      `type=bind,source=${real},target=${real}`,
      '-w',
      real,
      '--env',
      'HOME=/tmp',
      IMAGE,
      'pnpm',
      'pass',
    ]);
    expect(f.calls[0]?.options.shell).toBe(false);
    expect(f.calls[0]?.options.detached).toBe(posix);
  });

  it("uses the check's folder as the working directory", async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    const [result] = await runnerFor(f).run({
      ...base,
      root,
      checks: [check('c', ['pnpm', 'pass'], { cwd: 'pkg' })],
    });
    expect(result?.status).toBe('passed');
    const args = f.calls[0]?.args ?? [];
    expect(args[args.indexOf('-w') + 1]).toBe(join(realpathSync(root), 'pkg'));
  });

  it('records a failing check with its exit code and output', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    const [result] = await runnerFor(f).run({
      ...base,
      root,
      checks: [check('c', ['pnpm', 'fail'])],
    });
    expect(result?.status).toBe('failed');
    expect(result?.exitCode).toBe(3);
    expect(result?.outputTail).toContain('boom');
  });

  it('gives a check no network even when the project setting is bridge', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    await runnerFor(f).run({ ...base, root, checks: [check('c', ['pnpm', 'pass'])] });
    const args = f.calls[0]?.args ?? [];
    expect(networkOf(args)).toBe('none');
    expect(args.filter((a) => a === '--network')).toHaveLength(1);
  });

  describe('setup network', () => {
    it.each([
      ['bridge', 'bridge'],
      ['none', 'none'],
    ] as const)('with the setting %s a network step gets --network %s', async (setting, want) => {
      const { root, scriptDir } = setup();
      const f = fakes({ scriptDir });
      const runner = runnerFor(f, { execution: settings(setting) });
      const [result] = await runner.runSetup({
        ...base,
        root,
        commit: null,
        networkAllowed: true,
        steps: [step('s', ['pnpm', 'pass'], { network: true })],
      });
      expect(result?.status).toBe('passed');
      expect(networkOf(f.calls[0]?.args ?? [])).toBe(want);
    });

    it('refuses a network step when the project switch is off, without touching Docker', async () => {
      const { root, scriptDir } = setup();
      const f = fakes({ scriptDir });
      const [result] = await runnerFor(f).runSetup({
        ...base,
        root,
        commit: null,
        networkAllowed: false,
        steps: [step('s', ['pnpm', 'pass'], { network: true })],
      });
      expect(result?.status).toBe('refused');
      expect(f.calls).toHaveLength(0);
      expect(f.availableCalls).toBe(0);
    });
  });

  it('stops a timed-out container by name and removes it', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    const [result] = await runnerFor(f, { newId: () => 'slow' }).run({
      ...base,
      root,
      checks: [check('c', ['pnpm', 'hang'], { timeoutSec: 1 })],
    });
    expect(result?.status).toBe('timed-out');
    expect(f.killed).toEqual(['acp-check-slow']);
    expect(f.removed).toEqual(['acp-check-slow']);
  });

  describe('abort', () => {
    async function abortAfterStart(reason?: unknown) {
      const { root, scriptDir } = setup();
      const f = fakes({ scriptDir });
      const controller = new AbortController();
      const pending = runnerFor(f, { newId: () => 'stopme' }).run({
        ...base,
        root,
        signal: controller.signal,
        checks: [check('a', ['pnpm', 'hang']), check('b', ['pnpm', 'pass'])],
      });
      while (f.calls.length === 0) await new Promise((r) => setTimeout(r, 10));
      controller.abort(reason);
      return { results: await pending, f };
    }

    it('records an aborted check as error, skips the rest and cleans up the container', async () => {
      const { results, f } = await abortAfterStart();
      expect(results.map((r) => r.status)).toEqual(['error', 'skipped']);
      expect(f.killed).toEqual(['acp-check-stopme']);
      expect(f.removed).toEqual(['acp-check-stopme']);
      expect(f.calls).toHaveLength(1);
    });

    it('records a shutdown abort as interrupted', async () => {
      const { results, f } = await abortAfterStart(new ChecksShutdown());
      expect(results.map((r) => r.status)).toEqual(['interrupted', 'interrupted']);
      expect(f.killed).toEqual(['acp-check-stopme']);
      expect(f.removed).toEqual(['acp-check-stopme']);
    });
  });

  describe('Docker not available', () => {
    const reason = 'Docker is installed but not running.';

    it('records every check as error and starts nothing', async () => {
      const { root, scriptDir } = setup();
      const f = fakes({ scriptDir, down: reason });
      const results = await runnerFor(f).run({
        ...base,
        root,
        checks: [check('a', ['pnpm', 'pass']), check('b', ['pnpm', 'pass'])],
      });
      expect(results.map((r) => r.status)).toEqual(['error', 'error']);
      for (const r of results) {
        expect(r.outputTail).toContain(reason);
        expect(r.outputTail).toContain('Not run: Docker is not available');
        expect(r.outputTail).toContain(dockerUnavailableNote(reason));
      }
      expect(f.calls).toHaveLength(0);
    });

    it('refuses the first setup step and does not try the rest', async () => {
      const { root, scriptDir } = setup();
      const f = fakes({ scriptDir, down: reason });
      const results = await runnerFor(f).runSetup({
        ...base,
        root,
        commit: null,
        networkAllowed: false,
        steps: [step('a', ['pnpm', 'pass']), step('b', ['pnpm', 'pass'])],
      });
      expect(results).toHaveLength(1);
      const [first] = results;
      expect(first?.status).toBe('refused');
      expect(f.calls).toHaveLength(0);
      if (first === undefined) throw new Error('no result');
      expect(setupFailureNote(first)).toBe(
        "Setup step 'Step a' was not run: Docker or its image is not available.",
      );
    });
  });

  describe('image preflight', () => {
    it('records a missing image as error and starts nothing', async () => {
      const { root, scriptDir } = setup();
      const f = fakes({ scriptDir, image: 'missing' });
      const [result] = await runnerFor(f).run({
        ...base,
        root,
        checks: [check('c', ['pnpm', 'pass'])],
      });
      expect(result?.status).toBe('error');
      expect(result?.outputTail).toContain(
        `Not run: the Docker image '${IMAGE}' is not on this computer`,
      );
      expect(result?.outputTail).toContain(dockerImageMissingNote(IMAGE));
      expect(f.calls).toHaveLength(0);
    });

    it('treats an unanswered image check as Docker not available', async () => {
      const { root, scriptDir } = setup();
      const f = fakes({ scriptDir, image: 'unavailable' });
      const [result] = await runnerFor(f).run({
        ...base,
        root,
        checks: [check('c', ['pnpm', 'pass'])],
      });
      expect(result?.status).toBe('error');
      expect(result?.outputTail).toContain('Not run: Docker is not available');
      expect(f.calls).toHaveLength(0);
    });

    it('runs the preflight once per call', async () => {
      const { root, scriptDir } = setup();
      const f = fakes({ scriptDir });
      const results = await runnerFor(f).run({
        ...base,
        root,
        checks: [check('a', ['pnpm', 'pass']), check('b', ['pnpm', 'pass'])],
      });
      expect(results.map((r) => r.status)).toEqual(['passed', 'passed']);
      expect(f.availableCalls).toBe(1);
      expect(f.imageCalls).toEqual([IMAGE]);
    });
  });

  it('records exit code 125 as a Docker error, not a failed check', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    const [result] = await runnerFor(f).run({
      ...base,
      root,
      checks: [check('c', ['pnpm', 'exit125'])],
    });
    expect(result?.status).toBe('error');
    expect(result?.exitCode).toBeNull();
    expect(result?.outputTail).toContain(DOCKER_RUN_FAILED_NOTE);
  });

  it('keeps only the last 16 KiB of output and redacts secrets', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    const [result] = await runnerFor(f).run({
      ...base,
      root,
      checks: [check('c', ['pnpm', 'noisy'])],
    });
    expect(result?.status).toBe('passed');
    const tail = result?.outputTail ?? '';
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(MAX_CHECK_OUTPUT_BYTES);
    expect(tail).toContain('final');
    expect(tail).not.toContain('sk_live_abcdef123456');
  });

  it('does not start a container for a checkout path Docker cannot mount', async () => {
    const parent = tempDir('acp-docker-comma-');
    const root = join(parent, 'a,b');
    mkdirSync(root);
    const f = fakes({ scriptDir: tempDir('acp-docker-fake-') });
    const [result] = await runnerFor(f).run({
      ...base,
      root,
      checks: [check('c', ['pnpm', 'pass'])],
    });
    expect(result?.status).toBe('error');
    expect(result?.outputTail).toContain('cannot be mounted');
    expect(f.calls.filter((c) => c.file === 'docker')).toHaveLength(0);
  });

  const users: [string, () => { uid: number; gid: number } | null, string][] = [
    ['root', () => ({ uid: 0, gid: 0 }), 'never run as root'],
    ['no ids', () => null, 'gives no user id'],
  ];
  it.each(users)('refuses to run as %s', async (_name, user, note) => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    const [result] = await runnerFor(f, { user }).run({
      ...base,
      root,
      checks: [check('c', ['pnpm', 'pass'])],
    });
    expect(result?.status).toBe('error');
    expect(result?.outputTail).toContain(note);
    expect(f.calls).toHaveLength(0);
  });

  it('refuses a branch-changing check before it asks Docker anything', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    const [result] = await runnerFor(f).run({
      ...base,
      root,
      checks: [check('c', ['git', 'checkout', 'main'])],
    });
    expect(result?.status).toBe('error');
    expect(result?.outputTail).toContain(BRANCH_CHECK_NOTE);
    expect(f.calls).toHaveLength(0);
    expect(f.availableCalls).toBe(0);
  });

  it('runs the check itself on the host backend and never asks Docker', async () => {
    const { root, scriptDir } = setup();
    write(root, 'ok.mjs', "console.log('host ok');");
    const f = fakes({ scriptDir });
    const runner = createCheckRunner({
      spawn: f.spawn,
      docker: f.docker,
      newId: ids,
      env: { PATH: process.env['PATH'] },
    });
    const [result] = await runner.run({ ...base, root, checks: [check('c', ['node', 'ok.mjs'])] });
    expect(result?.status).toBe('passed');
    expect(result?.outputTail).toContain('host ok');
    expect(f.calls.map((c) => c.file)).toEqual(['node']);
    expect(f.availableCalls).toBe(0);
  });

  it('records an unreadable execution setting as error and starts nothing', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    const runner = runnerFor(f, {
      execution: () => {
        throw new Error('no such project');
      },
    });
    const [result] = await runner.run({ ...base, root, checks: [check('c', ['pnpm', 'pass'])] });
    expect(result?.status).toBe('error');
    expect(result?.outputTail).toContain(EXECUTION_UNREADABLE_NOTE);
    expect(f.calls).toHaveLength(0);
  });

  it('holds the result until Docker has stopped and removed a stopped container', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    let releaseKill: (ok: boolean) => void = () => undefined;
    const order: string[] = [];
    f.docker.kill = (name) => {
      order.push(`kill ${name}`);
      return new Promise((resolve) => (releaseKill = resolve));
    };
    f.docker.remove = (name) => {
      order.push(`remove ${name}`);
      return Promise.resolve(true);
    };
    let settled = false;
    const pending = runnerFor(f, { newId: () => 'held' })
      .run({ ...base, root, checks: [check('c', ['pnpm', 'hang'], { timeoutSec: 1 })] })
      .then((r) => ((settled = true), r));
    // Well past the time limit and the client's SIGTERM: still waiting on `docker kill`.
    await new Promise((r) => setTimeout(r, 1800));
    expect(settled).toBe(false);
    expect(order).toEqual(['kill acp-check-held']);
    releaseKill(true);
    const [result] = await pending;
    expect(result?.status).toBe('timed-out');
    expect(order).toEqual(['kill acp-check-held', 'remove acp-check-held']);
  });

  it('says so when Docker does not confirm the stopped container was removed', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    f.docker.remove = () => Promise.resolve(false);
    const [result] = await runnerFor(f).run({
      ...base,
      root,
      checks: [check('c', ['pnpm', 'hang'], { timeoutSec: 1 })],
    });
    expect(result?.status).toBe('timed-out');
    expect(result?.outputTail).toContain('it may still be running');
  });

  it('starts nothing when the run is stopped during the Docker preflight', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    let answer: () => void = () => undefined;
    f.docker.available = () =>
      new Promise((resolve) => (answer = () => resolve({ ok: true, version: '27.0' })));
    const controller = new AbortController();
    const pending = runnerFor(f).run({
      ...base,
      root,
      signal: controller.signal,
      checks: [check('c', ['pnpm', 'pass'])],
    });
    await new Promise((r) => setTimeout(r, 50));
    controller.abort();
    answer();
    const [result] = await pending;
    expect(result?.status).toBe('error');
    expect(result?.outputTail).toContain('Not run: the run was stopped.');
    expect(f.calls).toHaveLength(0);
  });

  it('refuses a setup step whose container cannot be prepared, and says why', async () => {
    const outer = tempDir('acp-docker-root-');
    const root = join(outer, 'a,b');
    mkdirSync(root);
    const f = fakes({ scriptDir: tempDir('acp-docker-fake-') });
    const results = await runnerFor(f).runSetup({
      ...base,
      root,
      steps: [step('install', ['pnpm', 'pass']), step('build', ['pnpm', 'pass'])],
      networkAllowed: false,
      commit: null,
    });
    expect(results.map((r) => r.status)).toEqual(['refused']);
    expect(setupFailureNote(results[0] ?? { name: '', status: 'error', exitCode: null })).toBe(
      "Setup step 'Step install' was not run: its container could not be prepared.",
    );
    expect(f.calls).toHaveLength(0);
  });
});

/* ADR-0045: the dependency cache is for setup steps on the docker backend, and nothing else. */

describe('the dependency cache of setup steps (ADR-0045)', { timeout: 30_000 }, () => {
  const withCache = (cacheDeps?: boolean) => (): ExecutionSettings => ({
    backend: 'docker',
    image: IMAGE,
    limits: DEFAULT_EXECUTION_LIMITS,
    network: 'bridge',
    ...(cacheDeps !== undefined && { cacheDeps }),
  });
  const lockedCheckout = () => {
    const made = setup();
    write(made.root, 'pnpm-lock.yaml', 'lockfileVersion: 9\n');
    return made;
  };
  const setupInput = (root: string, steps: HarnessSetupStep[]) => ({
    ...base,
    root,
    commit: null,
    networkAllowed: true,
    steps,
  });
  const cacheMounts = (args: string[]): string[] => args.filter((a) => a.startsWith('type=volume'));

  it('mounts the volume and sets the cache variables for a setup step', async () => {
    const { root, scriptDir } = lockedCheckout();
    const f = fakes({ scriptDir });
    const key = await depCacheKey(root);
    const volume = depVolumeName('p1', key ?? '');
    const [result] = await runnerFor(f).runSetup(setupInput(root, [step('s', ['pnpm', 'pass'])]));
    expect(result?.status).toBe('passed');
    expect(f.prepared).toEqual([
      expect.objectContaining({
        projectId: 'p1',
        volume,
        image: IMAGE,
        user: { uid: 501, gid: 20 },
      }),
    ]);
    const args = f.calls[0]?.args ?? [];
    expect(cacheMounts(args)).toEqual([`type=volume,source=${volume},target=/acp-cache`]);
    const env = args.filter((_, i) => args[i - 1] === '--env');
    expect(env).toEqual(['HOME=/tmp', ...DEP_CACHE_ENV.map(([n, v]) => `${n}=${v}`)]);
    // Yarn Berry's own cacheFolder (zero-installs) stays as the project set it.
    expect(args.some((a) => a.startsWith('YARN_CACHE_FOLDER'))).toBe(false);
    // Every one of those is its own argument, before the image; the step's argv is last.
    expect(args.slice(args.indexOf(IMAGE))).toEqual([IMAGE, 'pnpm', 'pass']);
  });

  it('prepares the volume once for all steps of a call, and keeps the newest two after it', async () => {
    const { root, scriptDir } = lockedCheckout();
    const f = fakes({ scriptDir });
    await runnerFor(f).runSetup(
      setupInput(root, [step('a', ['pnpm', 'pass']), step('b', ['pnpm', 'pass'])]),
    );
    expect(f.prepared).toHaveLength(1);
    expect(f.calls).toHaveLength(2);
    expect(f.calls.map((c) => cacheMounts(c.args))).toEqual([
      cacheMounts(f.calls[0]?.args ?? []),
      cacheMounts(f.calls[0]?.args ?? []),
    ]);
    expect(f.swept).toEqual([
      { projectId: 'p1', keep: 2, lastUsed: expect.any(Function) as (v: string) => string | null },
    ]);
  });

  it('still sweeps after a step that fails', async () => {
    const { root, scriptDir } = lockedCheckout();
    const f = fakes({ scriptDir });
    const [result] = await runnerFor(f).runSetup(setupInput(root, [step('a', ['pnpm', 'fail'])]));
    expect(result?.status).toBe('failed');
    expect(f.swept).toHaveLength(1);
  });

  it('never gives a check the cache, even right after a setup step of the same project', async () => {
    const { root, scriptDir } = lockedCheckout();
    const f = fakes({ scriptDir });
    const runner = runnerFor(f);
    await runner.runSetup(setupInput(root, [step('s', ['pnpm', 'pass'])]));
    const [check1] = await runner.run({ ...base, root, checks: [check('c', ['pnpm', 'pass'])] });
    expect(check1?.status).toBe('passed');
    const [setupCall, checkCall] = f.calls;
    expect(cacheMounts(setupCall?.args ?? [])).toHaveLength(1);
    expect(cacheMounts(checkCall?.args ?? [])).toEqual([]);
    expect((checkCall?.args ?? []).join(' ')).not.toContain('acp-cache');
    for (const [name] of DEP_CACHE_ENV) {
      expect((checkCall?.args ?? []).some((a) => a.startsWith(`${name}=`))).toBe(false);
    }
    // The check did not prepare a volume or sweep either.
    expect(f.prepared).toHaveLength(1);
    expect(f.swept).toHaveLength(1);
  });

  it('is on when the setting has no cacheDeps, and off when it is false', async () => {
    const { root, scriptDir } = lockedCheckout();
    const on = fakes({ scriptDir });
    await runnerFor(on, { execution: withCache() }).runSetup(
      setupInput(root, [step('s', ['pnpm', 'pass'])]),
    );
    expect(cacheMounts(on.calls[0]?.args ?? [])).toHaveLength(1);

    const off = fakes({ scriptDir });
    const [result] = await runnerFor(off, { execution: withCache(false) }).runSetup(
      setupInput(root, [step('s', ['pnpm', 'pass'])]),
    );
    expect(result?.status).toBe('passed');
    expect(off.prepared).toEqual([]);
    expect(off.swept).toEqual([]);
    expect(cacheMounts(off.calls[0]?.args ?? [])).toEqual([]);
    expect((off.calls[0]?.args ?? []).join(' ')).not.toContain('acp-cache');
  });

  it('has no cache without a lockfile', async () => {
    const { root, scriptDir } = setup();
    const f = fakes({ scriptDir });
    await runnerFor(f).runSetup(setupInput(root, [step('s', ['pnpm', 'pass'])]));
    expect(f.prepared).toEqual([]);
    expect(f.swept).toEqual([]);
    expect(cacheMounts(f.calls[0]?.args ?? [])).toEqual([]);
  });

  it('runs the step without the cache when the volume cannot be made ready, never on the host', async () => {
    const { root, scriptDir } = lockedCheckout();
    const f = fakes({ scriptDir, volumeReady: false });
    const [result] = await runnerFor(f).runSetup(setupInput(root, [step('s', ['pnpm', 'pass'])]));
    expect(result?.status).toBe('passed');
    expect(f.calls[0]?.file).toBe('docker');
    expect(cacheMounts(f.calls[0]?.args ?? [])).toEqual([]);
    expect(f.swept).toEqual([]);
  });

  it('does not use the cache for a step that is refused, or when the host is the backend', async () => {
    const { root, scriptDir } = lockedCheckout();
    const refused = fakes({ scriptDir });
    await runnerFor(refused).runSetup({
      ...setupInput(root, [step('s', ['pnpm', 'pass'], { network: true })]),
      networkAllowed: false,
    });
    expect(refused.prepared).toEqual([]);

    const host = fakes({ scriptDir });
    await runnerFor(host, { execution: () => ({ backend: 'host' }) }).runSetup(
      setupInput(root, [step('s', ['pwd'])]),
    );
    expect(host.prepared).toEqual([]);
    expect(host.swept).toEqual([]);
    expect(host.calls.every((c) => c.file !== 'docker')).toBe(true);
  });

  it('does not prepare a cache volume when the platform gives no user id', async () => {
    const { root, scriptDir } = lockedCheckout();
    const f = fakes({ scriptDir });
    await runnerFor(f, { user: () => null }).runSetup(
      setupInput(root, [step('s', ['pnpm', 'pass'])]),
    );
    expect(f.prepared).toEqual([]);
  });

  it('hands the sweep the recorded use, so the newest volumes are the ones kept', async () => {
    const { root, scriptDir } = lockedCheckout();
    const f = fakes({ scriptDir });
    const volume = depVolumeName('p1', (await depCacheKey(root)) ?? '');
    await runnerFor(f, { now: () => new Date('2026-12-09T08:00:00.000Z') }).runSetup(
      setupInput(root, [step('s', ['pnpm', 'pass'])]),
    );
    expect(f.swept[0]?.lastUsed(volume)).toBe('2026-12-09T08:00:00.000Z');
    expect(f.swept[0]?.lastUsed('acp-deps-p1-0000000000000001')).toBeNull();
  });

  it('records the use of the volume for the sweep', async () => {
    const { root, scriptDir } = lockedCheckout();
    const f = fakes({ scriptDir });
    const used: string[] = [];
    await runnerFor(f, {
      depCacheUse: {
        touch: (v) => void used.push(v),
        lastUsed: () => null,
        forget: () => undefined,
        hasProject: () => false,
      },
    }).runSetup(setupInput(root, [step('s', ['pnpm', 'pass'])]));
    expect(used).toEqual([depVolumeName('p1', (await depCacheKey(root)) ?? '')]);
  });
});
