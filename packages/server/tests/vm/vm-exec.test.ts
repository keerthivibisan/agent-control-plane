// ADR-0043 §6: the host reaches a project's VM folder only through `sbx exec` while the VM may run
// (`vm-exec.ts`), and acts on the folder itself only while sbx says the VM is stopped and the
// machine-wide lock holds it so (`useVm`). A fake sbx and a fake spawn only: never the real `sbx`.
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { VM_PLACE_SCRIPT, projectVmName } from '@acp/core';
import { createVmExec, createVmGateway, type VmGateway } from '../../src/vm/vm-exec.js';
import type { PolicyBinding, PolicyVerdict } from '../../src/vm/policy-enforcer.js';
import type { VmExecLock } from '../../src/vm/types.js';
import type { VmSpawnFn } from '../../src/vm/agent-runtime.js';
import { VmRefusedError, WorkspaceError } from '../../src/workspace/index.js';
import { OTHER, PROJECT, setupVm } from './fakes.js';

describe('useVm (ADR-0043 §6)', () => {
  it('a running VM: `running` with a lease that blocks another project’s switch; then released', async () => {
    const h = setupVm();
    h.sbx.add(h.nameOf(PROJECT), 'running', [`${h.projectsDir}/${PROJECT}`]);
    h.repo.insert({
      projectId: PROJECT,
      name: h.nameOf(PROJECT),
      memoryMiB: 3072,
      workspace: `${h.projectsDir}/${PROJECT}`,
    });
    h.sbx.add(h.nameOf(OTHER), 'stopped', [`${h.projectsDir}/${OTHER}`]);
    h.repo.insert({
      projectId: OTHER,
      name: h.nameOf(OTHER),
      memoryMiB: 3072,
      workspace: `${h.projectsDir}/${OTHER}`,
    });
    let blocked: unknown;
    const value = await h.service.useVm(PROJECT, {
      running: async (name) => {
        // While the folder is worked on, another project's start may not stop this VM.
        blocked = await h.service.start(OTHER).catch((error: unknown) => error);
        return `in ${name}`;
      },
      stopped: () => Promise.resolve('host'),
    });
    expect(value).toBe(`in ${h.nameOf(PROJECT)}`);
    expect(blocked).toMatchObject({ code: 'vm_in_use' });
    expect(h.sbx.sandboxes.get(h.nameOf(PROJECT))?.status).toBe('running');
    // Released afterwards: the switch now goes ahead.
    await h.service.start(OTHER);
    expect(h.sbx.sandboxes.get(h.nameOf(PROJECT))?.status).toBe('stopped');
  });

  it('a stopped or absent VM: `stopped` runs while the lock is held, so no start runs meanwhile', async () => {
    const h = setupVm();
    h.sbx.add(h.nameOf(PROJECT), 'stopped', [`${h.projectsDir}/${PROJECT}`]);
    h.repo.insert({
      projectId: PROJECT,
      name: h.nameOf(PROJECT),
      memoryMiB: 3072,
      workspace: `${h.projectsDir}/${PROJECT}`,
    });
    let release!: () => void;
    const hostWork = new Promise<void>((resolve) => (release = resolve));
    const order: string[] = [];
    const using = h.service.useVm(PROJECT, {
      running: () => Promise.resolve('vm'),
      stopped: async () => {
        order.push('host start');
        await hostWork;
        order.push('host end');
        return 'host';
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    const starting = h.service.ensureRunning(PROJECT).then((r) => {
      order.push('ensureRunning');
      return r;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(['host start']);
    release();
    expect(await using).toBe('host');
    expect((await starting).ok).toBe(true);
    expect(order).toEqual(['host start', 'host end', 'ensureRunning']);

    // A project with no sandbox at all: the host may act too.
    const h2 = setupVm();
    expect(
      await h2.service.useVm(PROJECT, {
        running: () => Promise.resolve('vm'),
        stopped: () => Promise.resolve('host'),
      }),
    ).toBe('host');
  });

  it('refuses a state that is neither running nor stopped, and sbx not answering', async () => {
    const h = setupVm();
    h.sbx.add(h.nameOf(PROJECT), 'starting', []);
    const ops = {
      running: () => Promise.resolve('vm'),
      stopped: () => Promise.resolve('host'),
    };
    await expect(h.service.useVm(PROJECT, ops)).rejects.toMatchObject({ code: 'vm_state_unknown' });
    h.sbx.fail.list = 'timeout';
    await expect(h.service.useVm(PROJECT, ops)).rejects.toMatchObject({ code: 'sbx_unavailable' });
  });
});

interface Spawned {
  file: string;
  args: string[];
  stdin: Buffer;
  options: Record<string, unknown>;
}

/** A spawn whose child reads its stdin, writes `stdout`, and exits with `code`. */
function fakeSpawn(behave: { code?: number; stdout?: Buffer; hang?: boolean }) {
  const spawned: Spawned[] = [];
  const spawn: VmSpawnFn = (file, args, options) => {
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const record: Spawned = {
      file,
      args,
      stdin: Buffer.alloc(0),
      options: options as Record<string, unknown>,
    };
    spawned.push(record);
    Object.assign(child, { stdin, stdout, stderr, pid: undefined, kill: () => true });
    const chunks: Buffer[] = [];
    stdin.on('data', (c: Buffer) => chunks.push(c));
    const finish = () => {
      record.stdin = Buffer.concat(chunks);
      if (behave.hang === true) return;
      stdout.end(behave.stdout ?? Buffer.alloc(0));
      stderr.end('sbx says: /secret/path');
      setImmediate(() => child.emit('close', behave.code ?? 0));
    };
    if ((options.stdio as unknown[])[0] === 'pipe') stdin.on('finish', finish);
    else setImmediate(finish);
    return child;
  };
  return { spawn, spawned };
}

/** A lock that says the VM is in `state`, generation `generation`; it records each use. */
function fakeLock(
  vm: { state: 'running' | 'down' | 'unknown'; generation: number },
  /** What the policy check answers; each call is recorded in `held`. */
  holds: PolicyVerdict | (() => Promise<PolicyVerdict>) = 'holds',
) {
  const uses: string[] = [];
  const held: PolicyBinding[] = [];
  const lock: VmExecLock = {
    withExecLock: (projectId, run) => {
      uses.push(projectId);
      return run({
        name: projectVmName(projectId),
        ...vm,
        policyHolds: (binding) => {
          held.push(binding);
          return typeof holds === 'function' ? holds() : Promise.resolve(holds);
        },
      });
    },
  };
  return { lock, uses, held };
}

const ARGS = ['--no-input', 'exec', '-i', 'acp-p-p1', 'bash', '-c', VM_PLACE_SCRIPT, 'acp-place'];

describe('createVmGateway (ADR-0043 §6)', () => {
  it('runs sbx with the argv, no shell, its stdin streamed in, and a filtered environment', async () => {
    const { spawn, spawned } = fakeSpawn({});
    const gateway = createVmGateway({
      lock: fakeLock({ state: 'running', generation: 1 }).lock,
      spawn,
      env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-x', GH_TOKEN: 't', HOME: '/h' },
    });
    const result = await gateway.run('p1', ARGS, {
      stdin: Readable.from([Buffer.from('tar-bytes')]),
    });
    expect(result).toEqual({ kind: 'ran', code: 0, failure: null, generation: 1 });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.file).toBe('sbx');
    expect(spawned[0]?.args).toEqual(ARGS);
    expect(spawned[0]?.stdin.toString()).toBe('tar-bytes');
    expect(spawned[0]?.options.shell).toBe(false);
    const env = spawned[0]?.options.env as Record<string, string>;
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
  });

  it.each([
    ['down', 'not-running'],
    ['unknown', 'unknown'],
  ] as const)('starts nothing when the VM is %s under the lock', async (state, why) => {
    const { spawn, spawned } = fakeSpawn({});
    const gateway = createVmGateway({ lock: fakeLock({ state, generation: 1 }).lock, spawn });
    expect(await gateway.run('p1', ARGS)).toEqual({ kind: 'refused', why });
    const launched = await gateway.launch('p1', ARGS, { env: {}, generation: 1 });
    expect(launched).toEqual({ ok: false, why });
    expect(spawned).toEqual([]);
  });

  it('launch checks the policy binding under the lock before it spawns (ADR-0043 §6)', async () => {
    const binding: PolicyBinding = { kind: 'applied', sha256: 'a'.repeat(64) };
    const ok = fakeSpawn({});
    const held = fakeLock({ state: 'running', generation: 1 }, 'holds');
    const launched = await createVmGateway({ lock: held.lock, spawn: ok.spawn }).launch(
      'p1',
      ARGS,
      { env: {}, generation: 1, policy: binding, readyMs: 5 },
    );
    expect(launched.ok).toBe(true);
    expect(held.held).toEqual([binding]);
    expect(ok.spawned).toHaveLength(1);

    const refused = fakeSpawn({});
    const changed = fakeLock({ state: 'running', generation: 1 }, 'changed');
    expect(
      await createVmGateway({ lock: changed.lock, spawn: refused.spawn }).launch('p1', ARGS, {
        env: {},
        generation: 1,
        policy: binding,
      }),
    ).toEqual({ ok: false, why: 'policy' });
    expect(changed.held).toEqual([binding]);
    expect(refused.spawned).toEqual([]);

    const none = fakeSpawn({});
    const unbound = fakeLock({ state: 'running', generation: 1 }, 'changed');
    const plain = await createVmGateway({ lock: unbound.lock, spawn: none.spawn }).launch(
      'p1',
      ARGS,
      { env: {}, generation: 1, readyMs: 5 },
    );
    expect(plain.ok).toBe(true);
    expect(unbound.held).toEqual([]);
  });

  it('launch refuses with a retryable code when the policy could not be verified (ADR-0043 §7)', async () => {
    const binding: PolicyBinding = { kind: 'unenforced', sha256: 'a'.repeat(64) };
    const { spawn, spawned } = fakeSpawn({});
    const lock = fakeLock({ state: 'running', generation: 1 }, 'unverified');
    expect(
      await createVmGateway({ lock: lock.lock, spawn }).launch('p1', ARGS, {
        env: {},
        generation: 1,
        policy: binding,
      }),
    ).toEqual({ ok: false, why: 'policy-unverified' });
    expect(spawned).toEqual([]);
  });

  it('launch does not spawn when the stop came while the policy was being checked', async () => {
    const binding: PolicyBinding = { kind: 'applied', sha256: 'a'.repeat(64) };
    const { spawn, spawned } = fakeSpawn({});
    const stop = new AbortController();
    // The check awaits sbx; the stop arrives during that wait and the answer is still "holds".
    const lock = fakeLock({ state: 'running', generation: 1 }, () => {
      stop.abort();
      return Promise.resolve('holds' as const);
    });
    expect(
      await createVmGateway({ lock: lock.lock, spawn }).launch('p1', ARGS, {
        env: {},
        generation: 1,
        policy: binding,
        signal: stop.signal,
      }),
    ).toEqual({ ok: false, why: 'cancelled' });
    expect(lock.held).toEqual([binding]);
    expect(spawned).toEqual([]);
  });

  it('starts nothing for another generation, another VM, or a command that is not an exec', async () => {
    const { spawn, spawned } = fakeSpawn({});
    const gateway = createVmGateway({
      lock: fakeLock({ state: 'running', generation: 2 }).lock,
      spawn,
    });
    expect(await gateway.run('p1', ARGS, { generation: 1 })).toEqual({
      kind: 'refused',
      why: 'stale',
    });
    expect(await gateway.launch('p1', ARGS, { env: {}, generation: 1 })).toEqual({
      ok: false,
      why: 'stale',
    });
    expect(await gateway.run('p2', ARGS)).toEqual({ kind: 'refused', why: 'bad-argv' });
    expect(await gateway.run('p1', ['--no-input', 'stop', 'acp-p-p1'])).toEqual({
      kind: 'refused',
      why: 'bad-argv',
    });
    expect(spawned).toEqual([]);
  });

  it('hands stdout to the consumer; a refusing consumer rejects; a hang is ended at its limit', async () => {
    const ok = fakeSpawn({ stdout: Buffer.from('out') });
    let seen = '';
    const lock = fakeLock({ state: 'running', generation: 0 }).lock;
    await createVmGateway({ lock, spawn: ok.spawn }).run('p1', ARGS, {
      stdout: async (out) => {
        for await (const c of out) seen += String(c);
      },
    });
    expect(seen).toBe('out');
    const refusing = fakeSpawn({ stdout: Buffer.from('hostile') });
    await expect(
      createVmGateway({ lock, spawn: refusing.spawn }).run('p1', ARGS, {
        stdout: () => Promise.reject(new WorkspaceError('invalid-workspace', 'no')),
      }),
    ).rejects.toThrow('no');
    const hung = fakeSpawn({ hang: true });
    expect(
      await createVmGateway({ lock, spawn: hung.spawn }).run('p1', ARGS, { timeoutMs: 20 }),
    ).toEqual({ kind: 'ran', code: null, failure: 'timeout', generation: 0 });
  });
});

describe('createVmExec (ADR-0043 §6)', () => {
  const deps = (gateway: VmGateway) => ({
    service: {
      ensureRunning: () => Promise.resolve({ ok: false as const, reason: 'unused' }),
      useVm: <T>(_: string, ops: { stopped: () => Promise<T> }) => ops.stopped(),
    },
    repo: { get: () => undefined },
    gateway,
  });

  it('runs through the gateway; a non-zero exit or a refusal rejects with a fixed sentence', async () => {
    const lock = fakeLock({ state: 'running', generation: 0 });
    const ok = fakeSpawn({});
    await createVmExec(deps(createVmGateway({ lock: lock.lock, spawn: ok.spawn }))).run('p1', ARGS);
    expect(lock.uses).toEqual(['p1']);
    const bad = fakeSpawn({ code: 2 });
    await expect(
      createVmExec(deps(createVmGateway({ lock: lock.lock, spawn: bad.spawn }))).run('p1', ARGS),
    ).rejects.toBeInstanceOf(WorkspaceError);
    const down = fakeSpawn({});
    await expect(
      createVmExec(
        deps(
          createVmGateway({
            lock: fakeLock({ state: 'down', generation: 0 }).lock,
            spawn: down.spawn,
          }),
        ),
      ).run('p1', ARGS),
    ).rejects.toThrow('not running');
    expect(down.spawned).toEqual([]);
  });

  it('says why a command was refused (VmRefusedError), and honours the generation it is given', async () => {
    const exec = (state: 'running' | 'down' | 'unknown', generation: number, spawn: VmSpawnFn) =>
      createVmExec(deps(createVmGateway({ lock: fakeLock({ state, generation }).lock, spawn })));
    const never = fakeSpawn({});
    const whyOf = async (run: Promise<void>): Promise<string> => {
      try {
        await run;
      } catch (error) {
        return error instanceof VmRefusedError ? error.why : 'other';
      }
      return 'none';
    };

    expect(await whyOf(exec('down', 3, never.spawn).run('p1', ARGS))).toBe('not-running');
    expect(await whyOf(exec('unknown', 3, never.spawn).run('p1', ARGS))).toBe('unknown');
    // The VM is generation 3 now; the caller read its state in generation 2.
    expect(await whyOf(exec('running', 3, never.spawn).run('p1', ARGS, { generation: 2 }))).toBe(
      'stale',
    );
    expect(never.spawned).toEqual([]);
    // The same generation runs; no generation asked for runs too.
    const ok = fakeSpawn({});
    expect(await whyOf(exec('running', 3, ok.spawn).run('p1', ARGS, { generation: 3 }))).toBe(
      'none',
    );
    expect(await whyOf(exec('running', 3, ok.spawn).run('p1', ARGS))).toBe('none');
    expect(ok.spawned).toHaveLength(2);
    // Still a WorkspaceError for a caller that only knows that.
    await expect(
      exec('running', 3, never.spawn).run('p1', ARGS, { generation: 2 }),
    ).rejects.toBeInstanceOf(WorkspaceError);
  });
});
