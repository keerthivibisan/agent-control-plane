import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CheckSpawnFn, CheckSpawnOptions } from '../../src/harness/runner.js';
import type { LogFields, LogLevel, Logger } from '../../src/logger.js';
import {
  SBX_NOT_INSTALLED,
  SBX_NOT_WORKING,
  SBX_NO_ANSWER,
  createSbxClient,
} from '../../src/vm/sbx-client.js';
import { tempDir, write } from '../workspace/helpers.js';

/**
 * `sbx` is a small Node script in a temp folder, driven by a scenario file. The real binary is
 * never started. The script runs as a real child process, so the module's process-group kill is
 * safe (a fake pid would not be).
 */

const SECRET = 'SBX-SECRET-OUTPUT-/Users/someone/private';
const NAME = 'acp-p-alpha';
const WORKSPACE = '/data/projects/alpha';

const FAKE_SBX = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const state = process.env.FAKE_SBX_STATE;
const args = process.argv.slice(2);
appendFileSync(state + '/calls.log', JSON.stringify(args) + '\\n');
const s = JSON.parse(readFileSync(state + '/scenario.json', 'utf8'));
const verb = args.find((a) => !a.startsWith('--')) ?? '';
const cmd = verb === 'ls' || verb === 'version' || verb === 'create' ? verb : verb;
if (s.hang === cmd || s.hang === '*') {
  // A helper in the same process group, like sbx's own children: the kill must reach it too.
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(state + '/pids.json', JSON.stringify({ main: process.pid, helper: helper.pid }));
  setInterval(() => {}, 1000);
} else {
  run();
}
function run() {
  let out;
  if (cmd === 'ls') {
    const n = readFileSync(state + '/calls.log', 'utf8').split('\\n')
      .filter((l) => l !== '' && JSON.parse(l).includes('ls')).length - 1;
    const outputs = s.ls ?? ['[]'];
    out = outputs[Math.min(n, outputs.length - 1)];
  } else if (cmd === 'version') {
    out = s.version ?? 'Client Version:  v0.57.0\\nServer Version:  v0.57.0\\n';
  } else {
    out = s.stdout ?? '';
  }
  // Exit only once every byte is flushed to the pipe: an immediate exit can cut a large fixture
  // short, and a cut-short fixture would make the output-cap test pass for the wrong reason.
  process.stderr.write(s.stderr ?? '', () => {
    process.stdout.write(out, () => {
      writeFileSync(state + '/wrote.json', JSON.stringify({ bytes: Buffer.byteLength(out) }));
      process.exit((s.exit ?? {})[cmd] ?? 0);
    });
  });
}
`;

interface Scenario {
  /** The command that never answers ('*' for all of them). */
  hang?: string;
  /** Stdout of each `ls` call in turn; the last one repeats. */
  ls?: string[];
  version?: string;
  /** Written to stderr by every command. */
  stderr?: string;
  /** Written to stdout by commands other than `ls` and `version`. */
  stdout?: string;
  /** Exit code by command word (`create`, `exec`, `stop`, `rm`, `ls`, `version`). */
  exit?: Record<string, number>;
}

interface SpawnCall {
  file: string;
  args: string[];
  options: CheckSpawnOptions;
}

function setup(scenario: Scenario = {}): {
  spawn: CheckSpawnFn;
  calls: SpawnCall[];
  stateDir: string;
  /** The argument arrays the fake `sbx` itself received. */
  received: () => string[][];
} {
  const root = tempDir('acp-sbx-');
  write(root, 'fake-sbx.mjs', FAKE_SBX);
  write(root, 'state/scenario.json', JSON.stringify(scenario));
  const stateDir = join(root, 'state');
  const calls: SpawnCall[] = [];
  return {
    calls,
    stateDir,
    spawn: (file, args, options) => {
      calls.push({ file, args: [...args], options });
      return nodeSpawn(process.execPath, [join(root, 'fake-sbx.mjs'), ...args], {
        ...options,
        env: { ...options.env, FAKE_SBX_STATE: stateDir },
      });
    },
    received: () => {
      try {
        return readFileSync(join(stateDir, 'calls.log'), 'utf8')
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

const throwing: CheckSpawnFn = () => {
  throw Object.assign(new Error(`cannot start ${SECRET}`), { code: 'EACCES' });
};

interface LogRecord {
  level: LogLevel;
  message: string;
  fields: LogFields;
}

function recordingLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  return {
    records,
    logger: {
      log(level, message, fields = {}) {
        records.push({ level, message, fields });
      },
    },
  };
}

function entry(name: string, status: string): Record<string, unknown> {
  return { name, status, memory_mib: 1024, workspaces: [WORKSPACE], created_at: '2026-12-22' };
}

function listing(...entries: Record<string, unknown>[]): string {
  return JSON.stringify(entries);
}

function isGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

function expectSbxCall(call: SpawnCall | undefined, args: string[]): void {
  expect(call?.file).toBe('sbx');
  expect(call?.args).toEqual(args);
  expect(call?.options.shell).toBe(false);
  expect(call?.options.detached).toBe(process.platform !== 'win32');
  expect(call?.options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
}

describe('createSbxClient', { timeout: 30_000 }, () => {
  describe('available', () => {
    it('reads the version from the vX.Y.Z token', async () => {
      const { spawn, calls } = setup();
      expect(await createSbxClient({ spawn }).available()).toEqual({
        ok: true,
        version: 'v0.57.0',
      });
      expect(calls).toHaveLength(1);
      expectSbxCall(calls[0], ['version']);
    });

    it('reads a version printed on one line, with a pre-release suffix', async () => {
      const { spawn } = setup({ version: 'sbx version v1.2.3-rc.1 (abc123)\n' });
      expect(await createSbxClient({ spawn }).available()).toEqual({
        ok: true,
        version: 'v1.2.3-rc.1',
      });
    });

    it('reports not working when the output has no version token', async () => {
      const { spawn } = setup({ version: `something else ${SECRET}\n` });
      expect(await createSbxClient({ spawn }).available()).toEqual({
        ok: false,
        reason: SBX_NOT_WORKING,
      });
    });

    it('reports not working on an error exit, even when it printed a version', async () => {
      const { spawn } = setup({ exit: { version: 1 } });
      expect(await createSbxClient({ spawn }).available()).toEqual({
        ok: false,
        reason: SBX_NOT_WORKING,
      });
    });

    it('reports not installed when the sbx command is missing', async () => {
      expect(await createSbxClient({ spawn: notInstalled }).available()).toEqual({
        ok: false,
        reason: SBX_NOT_INSTALLED,
      });
    });

    it('reports no answer from an sbx that never answers', async () => {
      const { spawn } = setup({ hang: 'version' });
      const result = await createSbxClient({ spawn, timeoutMs: 300 }).available();
      expect(result).toEqual({ ok: false, reason: SBX_NO_ANSWER });
    });

    it('reports not working when sbx cannot be started', async () => {
      expect(await createSbxClient({ spawn: throwing }).available()).toEqual({
        ok: false,
        reason: SBX_NOT_WORKING,
      });
    });
  });

  describe('list', () => {
    it('runs sbx ls --json and parses the sandboxes', async () => {
      const { spawn, calls } = setup({
        ls: [listing(entry(NAME, 'running'), entry('other', 'stopped'))],
      });
      const result = await createSbxClient({ spawn }).list();
      expectSbxCall(calls[0], ['--no-input', 'ls', '--json']);
      expect(result).toEqual({
        ok: true,
        value: [
          {
            name: NAME,
            status: 'running',
            memoryMiB: 1024,
            workspaces: [WORKSPACE],
            createdAt: '2026-12-22',
          },
          {
            name: 'other',
            status: 'stopped',
            memoryMiB: 1024,
            workspaces: [WORKSPACE],
            createdAt: '2026-12-22',
          },
        ],
      });
    });

    it('returns an empty list for no sandboxes', async () => {
      const { spawn } = setup({ ls: ['[]'] });
      expect(await createSbxClient({ spawn }).list()).toEqual({ ok: true, value: [] });
    });

    it('reports bad output for JSON that is not a list of sandboxes', async () => {
      for (const ls of ['not json', '{"name":"x"}', '[{"status":"running"}]', '']) {
        const { spawn } = setup({ ls: [ls] });
        expect(await createSbxClient({ spawn }).list()).toEqual({
          ok: false,
          failure: 'bad-output',
        });
      }
    });

    it('reports bad output, not a smaller list, for output cut at the cap', async () => {
      // A valid JSON array above 64 KiB: only its first 64 KiB is read, so it must not parse.
      const many = Array.from({ length: 800 }, (_, i) => entry(`acp-p-big-${i}`, 'stopped'));
      const text = listing(...many);
      expect(text.length).toBeGreaterThan(64 * 1024);
      // The fixture is valid and complete JSON, so `bad-output` can only come from the cap.
      expect(Array.isArray(JSON.parse(text))).toBe(true);
      const { spawn, stateDir } = setup({ ls: [text] });
      expect(await createSbxClient({ spawn }).list()).toEqual({ ok: false, failure: 'bad-output' });
      // The fake flushed every byte before it exited: the client really saw more than its cap.
      const wrote = JSON.parse(readFileSync(join(stateDir, 'wrote.json'), 'utf8')) as {
        bytes: number;
      };
      expect(wrote.bytes).toBe(Buffer.byteLength(text));
      expect(wrote.bytes).toBeGreaterThan(64 * 1024);
    });

    it('maps an error exit, a missing sbx and a spawn failure', async () => {
      const { spawn } = setup({ exit: { ls: 2 } });
      expect(await createSbxClient({ spawn }).list()).toEqual({ ok: false, failure: 'exit' });
      expect(await createSbxClient({ spawn: notInstalled }).list()).toEqual({
        ok: false,
        failure: 'not-installed',
      });
      expect(await createSbxClient({ spawn: throwing }).list()).toEqual({
        ok: false,
        failure: 'spawn',
      });
    });

    it('does not read the list of a command that failed', async () => {
      const { spawn } = setup({ exit: { ls: 1 }, ls: [listing(entry(NAME, 'running'))] });
      expect(await createSbxClient({ spawn }).list()).toEqual({ ok: false, failure: 'exit' });
    });
  });

  describe('commands', () => {
    it('runs sbx create with the exact argv from core', async () => {
      const { spawn, calls } = setup();
      const result = await createSbxClient({ spawn }).create({
        name: NAME,
        memoryMiB: 1024,
        workspace: WORKSPACE,
      });
      expect(result).toEqual({ ok: true, value: undefined });
      expect(calls).toHaveLength(1);
      expectSbxCall(calls[0], [
        '--no-input',
        'create',
        '--name',
        NAME,
        '--memory',
        '1024m',
        '--skills',
        'off',
        '--no-progress',
        'claude',
        WORKSPACE,
      ]);
    });

    it('runs sbx exec <name> true to start', async () => {
      const { spawn, calls } = setup();
      expect(await createSbxClient({ spawn }).start(NAME)).toEqual({ ok: true, value: undefined });
      expect(calls).toHaveLength(1);
      expectSbxCall(calls[0], ['--no-input', 'exec', NAME, 'true']);
    });

    it('runs sbx stop with the exact argv', async () => {
      const { spawn, calls } = setup();
      expect(await createSbxClient({ spawn }).stop(NAME)).toEqual({ ok: true, value: undefined });
      expect(calls).toHaveLength(1);
      expectSbxCall(calls[0], ['--no-input', 'stop', NAME, '--json']);
    });

    it('runs sbx rm --force with the exact argv', async () => {
      const { spawn, calls } = setup();
      expect(await createSbxClient({ spawn }).remove(NAME)).toEqual({ ok: true, value: undefined });
      expect(calls).toHaveLength(1);
      expectSbxCall(calls[0], ['--no-input', 'rm', '--force', NAME, '--json']);
    });

    it('maps an error exit of create and start to exit', async () => {
      const { spawn } = setup({ exit: { create: 1, exec: 1 } });
      const client = createSbxClient({ spawn });
      const input = { name: NAME, memoryMiB: 1024, workspace: WORKSPACE };
      expect(await client.create(input)).toEqual({ ok: false, failure: 'exit' });
      expect(await client.start(NAME)).toEqual({ ok: false, failure: 'exit' });
    });

    it('maps a missing sbx to not-installed for every command', async () => {
      const client = createSbxClient({ spawn: notInstalled });
      const input = { name: NAME, memoryMiB: 1024, workspace: WORKSPACE };
      const missing = { ok: false, failure: 'not-installed' };
      expect(await client.create(input)).toEqual(missing);
      expect(await client.start(NAME)).toEqual(missing);
      expect(await client.stop(NAME)).toEqual(missing);
      expect(await client.remove(NAME)).toEqual(missing);
    });

    it('maps a failure to start sbx to spawn', async () => {
      const client = createSbxClient({ spawn: throwing });
      expect(await client.start(NAME)).toEqual({ ok: false, failure: 'spawn' });
      expect(await client.stop(NAME)).toEqual({ ok: false, failure: 'spawn' });
    });
  });

  describe('arguments core refuses', () => {
    it('starts nothing and returns exit, without throwing', async () => {
      const { spawn, calls } = setup();
      const { logger, records } = recordingLogger();
      const client = createSbxClient({ spawn, logger });
      const refused = { ok: false, failure: 'exit' };
      expect(
        await client.create({ name: 'not-ours', memoryMiB: 1024, workspace: WORKSPACE }),
      ).toEqual(refused);
      expect(await client.create({ name: NAME, memoryMiB: 1024, workspace: 'relative' })).toEqual(
        refused,
      );
      expect(await client.create({ name: NAME, memoryMiB: 1, workspace: WORKSPACE })).toEqual(
        refused,
      );
      expect(await client.start('--help')).toEqual(refused);
      expect(await client.stop('other-sandbox')).toEqual(refused);
      expect(await client.remove('other-sandbox')).toEqual(refused);
      // Not even an `ls`: a refused name is never read as "already gone".
      expect(calls).toHaveLength(0);
      expect(records.map((r) => r.fields.argvError)).toEqual([
        'invalid-name',
        'invalid-path',
        'invalid-memory',
        'invalid-name',
        'invalid-name',
        'invalid-name',
      ]);
      expect(records.every((r) => r.message === 'sbx.command_failed')).toBe(true);
    });
  });

  describe('stop', () => {
    it('is done after one command when sbx exits 0', async () => {
      const { spawn, received } = setup();
      await createSbxClient({ spawn }).stop(NAME);
      expect(received().map((a) => a[1])).toEqual(['stop']);
    });

    it('is success when sbx fails because the VM is already stopped', async () => {
      const { spawn, received } = setup({
        exit: { stop: 1 },
        ls: [listing(entry(NAME, 'stopped'))],
      });
      expect(await createSbxClient({ spawn }).stop(NAME)).toEqual({ ok: true, value: undefined });
      expect(received().map((a) => a[1])).toEqual(['stop', 'ls']);
    });

    it('is success when sbx fails because the VM is gone', async () => {
      const { spawn } = setup({ exit: { stop: 1 }, ls: [listing(entry('other', 'running'))] });
      expect(await createSbxClient({ spawn }).stop(NAME)).toEqual({ ok: true, value: undefined });
    });

    it('fails when sbx fails and the VM still runs', async () => {
      const { spawn } = setup({ exit: { stop: 1 }, ls: [listing(entry(NAME, 'running'))] });
      expect(await createSbxClient({ spawn }).stop(NAME)).toEqual({ ok: false, failure: 'exit' });
    });

    it('fails when sbx fails and the VM is in a state other than stopped', async () => {
      const { spawn } = setup({ exit: { stop: 1 }, ls: [listing(entry(NAME, 'stopping'))] });
      expect(await createSbxClient({ spawn }).stop(NAME)).toEqual({ ok: false, failure: 'exit' });
    });

    it('fails, and does not guess, when sbx fails and ls cannot be read', async () => {
      const { spawn } = setup({ exit: { stop: 1, ls: 1 }, ls: ['[]'] });
      expect(await createSbxClient({ spawn }).stop(NAME)).toEqual({ ok: false, failure: 'exit' });
      const garbled = setup({ exit: { stop: 1 }, ls: ['garbled'] });
      expect(await createSbxClient({ spawn: garbled.spawn }).stop(NAME)).toEqual({
        ok: false,
        failure: 'exit',
      });
    });

    it('does not ask ls after a timeout', async () => {
      const { spawn, received } = setup({ hang: 'stop' });
      const result = await createSbxClient({ spawn, timeoutMs: 300 }).stop(NAME);
      expect(result).toEqual({ ok: false, failure: 'timeout' });
      expect(received().map((a) => a[1])).toEqual(['stop']);
    });
  });

  describe('remove', () => {
    it('is success when sbx fails because the VM is already gone', async () => {
      const { spawn, received } = setup({ exit: { rm: 1 }, ls: ['[]'] });
      expect(await createSbxClient({ spawn }).remove(NAME)).toEqual({ ok: true, value: undefined });
      expect(received().map((a) => a[1])).toEqual(['rm', 'ls']);
    });

    it('fails when sbx fails and the VM is still listed, stopped or not', async () => {
      for (const status of ['running', 'stopped']) {
        const { spawn } = setup({ exit: { rm: 1 }, ls: [listing(entry(NAME, status))] });
        expect(await createSbxClient({ spawn }).remove(NAME)).toEqual({
          ok: false,
          failure: 'exit',
        });
      }
    });

    it('fails when sbx fails and ls cannot be read', async () => {
      const { spawn } = setup({ exit: { rm: 1, ls: 1 } });
      expect(await createSbxClient({ spawn }).remove(NAME)).toEqual({ ok: false, failure: 'exit' });
    });
  });

  describe('time limits', () => {
    it('kills the whole process group when a command times out', async () => {
      const { spawn, stateDir } = setup({ hang: 'ls' });
      const result = await createSbxClient({ spawn, timeoutMs: 400 }).list();
      expect(result).toEqual({ ok: false, failure: 'timeout' });
      const pidsFile = join(stateDir, 'pids.json');
      expect(existsSync(pidsFile)).toBe(true);
      const pids = JSON.parse(readFileSync(pidsFile, 'utf8')) as { main: number; helper: number };
      // The kill is a signal: give the OS a moment to reap both processes.
      for (let i = 0; i < 50 && !(isGone(pids.main) && isGone(pids.helper)); i++) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(isGone(pids.main)).toBe(true);
      expect(isGone(pids.helper)).toBe(true);
    });

    it('gives create its own, longer limit', async () => {
      const input = { name: NAME, memoryMiB: 1024, workspace: WORKSPACE };
      // A short `timeoutMs` does not cut a create short: it ends only at `createTimeoutMs`.
      const a = setup({ hang: 'create' });
      const started = Date.now();
      const slow = await createSbxClient({
        spawn: a.spawn,
        timeoutMs: 60_000,
        createTimeoutMs: 500,
      }).create(input);
      expect(slow).toEqual({ ok: false, failure: 'timeout' });
      expect(Date.now() - started).toBeLessThan(20_000);
      // And a short `createTimeoutMs` does not cut the other commands short.
      const b = setup({ hang: 'ls' });
      const t0 = Date.now();
      const list = await createSbxClient({
        spawn: b.spawn,
        timeoutMs: 500,
        createTimeoutMs: 60_000,
      }).list();
      expect(list).toEqual({ ok: false, failure: 'timeout' });
      expect(Date.now() - t0).toBeLessThan(20_000);
    });

    it('lets a create finish that takes longer than the other commands may', async () => {
      const { spawn } = setup();
      const client = createSbxClient({ spawn, timeoutMs: 1, createTimeoutMs: 20_000 });
      const input = { name: NAME, memoryMiB: 1024, workspace: WORKSPACE };
      expect(await client.create(input)).toEqual({ ok: true, value: undefined });
    });
  });

  describe('environment', () => {
    it('drops ACP_ and GIT_ variables and passes the rest', async () => {
      const { spawn, calls } = setup();
      const env = {
        PATH: process.env.PATH,
        ACP_HOOK_TOKEN: 'secret-token',
        ACP_DATA_DIR: '/data',
        GIT_DIR: '/elsewhere',
        HOME: '/h',
        UNSET: undefined,
      };
      await createSbxClient({ spawn, env }).available();
      const passed = calls[0]?.options.env ?? {};
      expect(passed.PATH).toBe(process.env.PATH);
      expect(passed.HOME).toBe('/h');
      expect(Object.keys(passed).some((k) => /^(acp_|git_)/i.test(k))).toBe(false);
      expect(JSON.stringify(passed)).not.toContain('secret-token');
      expect('UNSET' in passed).toBe(false);
    });

    it('starts the process in the working folder, with no window', async () => {
      const { spawn, calls } = setup();
      await createSbxClient({ spawn }).available();
      expect(calls[0]?.options.cwd).toBe(process.cwd());
      expect(calls[0]?.options.windowsHide).toBe(true);
    });
  });

  describe('logging', () => {
    it('never puts sbx output in a log record', async () => {
      // Every command prints the secret on stdout and stderr, and fails.
      const { spawn } = setup({
        stdout: SECRET,
        stderr: SECRET,
        exit: { create: 1, exec: 1, stop: 1, rm: 1, ls: 1, version: 1 },
        version: SECRET,
      });
      const { logger, records } = recordingLogger();
      const client = createSbxClient({ spawn, logger });
      await client.available();
      await client.list();
      await client.create({ name: NAME, memoryMiB: 1024, workspace: WORKSPACE });
      await client.start(NAME);
      await client.stop(NAME);
      await client.remove(NAME);
      expect(records.length).toBeGreaterThan(0);
      expect(JSON.stringify(records)).not.toContain('SBX-SECRET');
      expect(JSON.stringify(records)).not.toContain('/Users/someone');
    });

    it('logs the failure kind and exit code of a failed command', async () => {
      const { spawn } = setup({ exit: { create: 3 } });
      const { logger, records } = recordingLogger();
      await createSbxClient({ spawn, logger }).create({
        name: NAME,
        memoryMiB: 1024,
        workspace: WORKSPACE,
      });
      expect(records).toEqual([
        {
          level: 'warn',
          message: 'sbx.command_failed',
          fields: { command: 'create', failure: 'exit', exitCode: 3 },
        },
      ]);
    });

    it('logs a spawn failure by class and code only', async () => {
      const { logger, records } = recordingLogger();
      await createSbxClient({ spawn: throwing, logger }).list();
      expect(records[0]).toEqual({
        level: 'warn',
        message: 'sbx.spawn_failed',
        fields: { errorName: 'Error', errorCode: 'EACCES' },
      });
      expect(JSON.stringify(records)).not.toContain('SBX-SECRET');
    });

    it('logs nothing for a command that succeeded', async () => {
      const { spawn } = setup({ ls: [listing(entry(NAME, 'running'))] });
      const { logger, records } = recordingLogger();
      const client = createSbxClient({ spawn, logger });
      await client.available();
      await client.list();
      await client.start(NAME);
      await client.stop(NAME);
      expect(records).toEqual([]);
    });
  });

  describe('policy (ADR-0043 §7)', () => {
    const RULE_ID = '7af915ab-2282-4e26-9f45-c80c082c540f';
    const rule = (i: number, over: Record<string, unknown> = {}) => ({
      id: `rule-${String(i)}`,
      name: `rule-${String(i)}`,
      policy_id: 'a02ff081-a305-4541-9fdc-af11fbba6c1c',
      scope: `sandbox:${NAME}`,
      applies_to: `sandbox:${NAME}`,
      resource_type: 'network',
      decision: 'allow',
      resources: [`host-${String(i)}.example.org:443`],
      origin: 'scoped',
      layer: 'local',
      status: 'active',
      editable: true,
      sandbox_id: NAME,
      provenance: { created_via: 'cli' },
      actions: ['net:connect:tcp'],
      ...over,
    });
    const rulesJson = (...rules: unknown[]) => JSON.stringify({ rules });

    it('policyRules runs sbx policy ls --json for the global rules, or a VM’s', async () => {
      const { spawn, calls } = setup({ stdout: rulesJson(rule(1, { scope: 'global' })) });
      const client = createSbxClient({ spawn });
      expect(await client.policyRules()).toMatchObject({
        ok: true,
        value: [{ id: 'rule-1', scope: 'global', decision: 'allow' }],
      });
      expectSbxCall(calls[0], ['--no-input', 'policy', 'ls', '--json']);
      await client.policyRules(NAME);
      expectSbxCall(calls[1], ['--no-input', 'policy', 'ls', NAME, '--json']);
    });

    it('policyRules reads a listing far above the 64 KiB cap of the other commands', async () => {
      const many = Array.from({ length: 300 }, (_, i) => rule(i));
      const text = rulesJson(...many);
      expect(text.length).toBeGreaterThan(64 * 1024);
      const { spawn } = setup({ stdout: text });
      const result = await createSbxClient({ spawn }).policyRules(NAME);
      expect(result.ok && result.value).toHaveLength(300);
    });

    it('policyRules reports bad output, not fewer rules, for output cut at its cap', async () => {
      const many = Array.from({ length: 3000 }, (_, i) => rule(i));
      const text = rulesJson(...many);
      expect(text.length).toBeGreaterThan(1024 * 1024);
      const { spawn } = setup({ stdout: text });
      expect(await createSbxClient({ spawn }).policyRules(NAME)).toEqual({
        ok: false,
        failure: 'bad-output',
      });
    });

    it('policyRules maps bad output, an error exit, a missing sbx and a refused name', async () => {
      for (const stdout of ['', 'not json', '[]', '{"rules":[{"id":"x"}]}']) {
        const { spawn } = setup({ stdout });
        expect(await createSbxClient({ spawn }).policyRules()).toEqual({
          ok: false,
          failure: 'bad-output',
        });
      }
      const failing = setup({ stdout: rulesJson(), exit: { policy: 1 } });
      expect(await createSbxClient({ spawn: failing.spawn }).policyRules()).toEqual({
        ok: false,
        failure: 'exit',
      });
      expect(await createSbxClient({ spawn: notInstalled }).policyRules()).toEqual({
        ok: false,
        failure: 'not-installed',
      });
      const refused = setup();
      expect(await createSbxClient({ spawn: refused.spawn }).policyRules('other-sandbox')).toEqual({
        ok: false,
        failure: 'exit',
      });
      expect(refused.calls).toHaveLength(0);
    });

    it('policyAllow runs sbx policy allow with the exact argv and reads the new rule id', async () => {
      const { spawn, calls } = setup({
        stdout: `Added rule ${RULE_ID} to policy local (scope: sandbox:${NAME}): example.com [tcp]\n`,
      });
      expect(await createSbxClient({ spawn }).policyAllow(NAME, 'Example.com:443')).toEqual({
        ok: true,
        value: { kind: 'added', ruleId: RULE_ID },
      });
      expectSbxCall(calls[0], [
        '--no-input',
        'policy',
        'allow',
        'network',
        '--sandbox',
        NAME,
        '--protocol',
        'tcp',
        'example.com:443',
      ]);
    });

    it('policyAllow reads "already covered" as success with no new rule', async () => {
      const { spawn } = setup({
        stdout: `Already covered in policy local (scope: sandbox:${NAME}): example.com [tcp] (by rule "${RULE_ID}")\n`,
      });
      expect(await createSbxClient({ spawn }).policyAllow(NAME, 'example.com')).toEqual({
        ok: true,
        value: { kind: 'covered' },
      });
    });

    it('policyAllow does not call an answer it cannot read a success', async () => {
      const { spawn } = setup({ stdout: `done ${SECRET}\n` });
      const { logger, records } = recordingLogger();
      expect(await createSbxClient({ spawn, logger }).policyAllow(NAME, 'example.com')).toEqual({
        ok: false,
        failure: 'bad-output',
      });
      expect(JSON.stringify(records)).not.toContain(SECRET);
      const failing = setup({ stdout: 'Added rule x to policy y', exit: { policy: 1 } });
      expect(
        await createSbxClient({ spawn: failing.spawn }).policyAllow(NAME, 'a.example.org'),
      ).toEqual({
        ok: false,
        failure: 'exit',
      });
    });

    it('policyRemove runs sbx policy rm with the exact argv', async () => {
      const { spawn, calls } = setup({ stdout: `Removed rule from policy local: id=${RULE_ID}\n` });
      expect(await createSbxClient({ spawn }).policyRemove(NAME, RULE_ID)).toEqual({
        ok: true,
        value: undefined,
      });
      expectSbxCall(calls[0], [
        '--no-input',
        'policy',
        'rm',
        'network',
        '--force',
        '--sandbox',
        NAME,
        '--id',
        RULE_ID,
      ]);
      const failing = setup({ exit: { policy: 1 } });
      expect(await createSbxClient({ spawn: failing.spawn }).policyRemove(NAME, RULE_ID)).toEqual({
        ok: false,
        failure: 'exit',
      });
    });

    it('starts nothing for a host, a name or a rule id core refuses', async () => {
      const { spawn, calls } = setup();
      const { logger, records } = recordingLogger();
      const client = createSbxClient({ spawn, logger });
      const refused = { ok: false, failure: 'exit' };
      for (const host of ['--help', '**', '203.0.113.7', 'a.example.org;ls', '']) {
        expect(await client.policyAllow(NAME, host), host).toEqual(refused);
      }
      expect(await client.policyAllow('default', 'a.example.org')).toEqual(refused);
      expect(await client.policyRemove(NAME, '--all')).toEqual(refused);
      expect(await client.policyRemove('other-sandbox', RULE_ID)).toEqual(refused);
      expect(calls).toHaveLength(0);
      expect(records.every((r) => r.message === 'sbx.command_failed')).toBe(true);
    });
  });
});
