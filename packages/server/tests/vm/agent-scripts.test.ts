import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { VM_AGENT_NOTHING_ALIVE, VM_AGENT_START_SCRIPT, VM_AGENT_STOP_SCRIPT } from '@acp/core';

/*
 * ADR-0043: the fixed scripts that start and stop an agent inside the VM, run for real under bash
 * against throwaway processes (synthetic ids; no VM, no cgroup, no `sbx`; the cgroup steps need a
 * Linux VM with cgroup v2 and are not run here). The agent has sudo in its VM, so the scripts
 * contain nothing: the host's guarantees never depend on them. These tests only check what the
 * scripts do.
 */

describe.skipIf(process.platform === 'win32')('the agent scripts under bash', () => {
  const ids: string[] = [];
  const children: ChildProcess[] = [];
  const id = () => {
    const made = `acptest-${process.pid}-${String(ids.length)}-${Date.now().toString(36)}`;
    ids.push(made);
    return made;
  };
  const file = (agentId: string) => `/tmp/acp/${agentId}.pgid`;
  afterEach(() => {
    for (const c of children.splice(0)) {
      try {
        if (c.pid !== undefined) process.kill(-c.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    for (const made of ids.splice(0)) {
      rmSync(file(made), { force: true });
      rmSync(`${file(made)}.ready`, { force: true });
    }
  });

  /** A process in a group of its own, like the agent after `setsid`. */
  function agent(script: string): ChildProcess {
    const child = spawn('sh', ['-c', script], { detached: true, stdio: 'ignore' });
    children.push(child);
    return child;
  }
  const exited = (child: ChildProcess) =>
    new Promise<string>((resolve) =>
      child.once('exit', (code, signal) => resolve(signal ?? `exit ${String(code)}`)),
    );
  const stop = (agentId: string, signal: 'TERM' | 'KILL') =>
    spawnSync('bash', ['-c', VM_AGENT_STOP_SCRIPT, 'acp-stop', agentId, signal], {
      timeout: 20_000,
    }).status;

  it('start: records its own pid as the group and runs the command', () => {
    const agentId = id();
    const out = spawnSync(
      'bash',
      ['-c', VM_AGENT_START_SCRIPT, 'acp-agent', agentId, 'sh', '-c', 'echo "pid=$$"'],
      { encoding: 'utf8', timeout: 20_000 },
    );
    expect(out.status).toBe(0);
    // `exec` keeps the pid: the recorded group is the command's own pid.
    expect(out.stdout.trim()).toBe(`pid=${readFileSync(file(agentId), 'utf8').trim()}`);
  });

  it('TERM stops the group, then exits 0; a TERM-proof process needs KILL, which removes the file', async () => {
    const agentId = id();
    const ready = `${file(agentId)}.ready`;
    // The shell must outlive its `sleep`: `kill(-pgid)` signals the group's members one after the
    // other, so a shell whose only child dies first can see `wait` return and exit 0 before its own
    // KILL arrives (seen under load). The loop starts another `sleep` instead.
    const child = agent(`trap "" TERM; touch "${ready}"; while :; do sleep 60 & wait; done`);
    const done = exited(child);
    writeFileSync(file(agentId), `${String(child.pid)}\n`);
    // TERM must arrive after the trap is in place.
    for (let i = 0; i < 100 && !existsSync(ready); i++) await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(ready)).toBe(true);
    expect(stop(agentId, 'TERM')).toBe(0);
    // It ignores TERM: still there.
    await new Promise((r) => setTimeout(r, 200));
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(stop(agentId, 'KILL')).toBe(0);
    expect(await done).toBe('SIGKILL');
    expect(existsSync(file(agentId))).toBe(false);
  });

  it('TERM ends a process that obeys it, children in the group included', async () => {
    const agentId = id();
    const child = agent('sleep 60 & sleep 60 & wait');
    const done = exited(child);
    writeFileSync(file(agentId), `${String(child.pid)}\n`);
    expect(stop(agentId, 'TERM')).toBe(0);
    await done;
    // Nobody is left in the group (the shell may exit by itself once its children are gone).
    const groupGone = async (): Promise<boolean> => {
      for (let i = 0; i < 50; i++) {
        try {
          process.kill(-(child.pid ?? 0), 0);
        } catch {
          return true;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      return false;
    };
    expect(await groupGone()).toBe(true);
  });

  it('TERM says nothing is alive (and removes the file) when the group is already empty', async () => {
    const agentId = id();
    const child = agent('exit 0');
    await exited(child);
    writeFileSync(file(agentId), `${String(child.pid)}\n`);
    expect(stop(agentId, 'TERM')).toBe(VM_AGENT_NOTHING_ALIVE);
    expect(existsSync(file(agentId))).toBe(false);
    // And when there is no file at all.
    expect(stop(id(), 'TERM')).toBe(VM_AGENT_NOTHING_ALIVE);
    expect(stop(id(), 'KILL')).toBe(0);
  });

  it('ignores a forged group file: a non-number, 0 and 1 signal nothing', () => {
    for (const forged of ['abc', '0', '1', '-1', '12 34', '', '$(touch /tmp/acp/never)']) {
      const agentId = id();
      writeFileSync(file(agentId), `${forged}\n`);
      expect(stop(agentId, 'TERM'), JSON.stringify(forged)).toBe(VM_AGENT_NOTHING_ALIVE);
      expect(stop(agentId, 'KILL'), JSON.stringify(forged)).toBe(0);
    }
    expect(existsSync('/tmp/acp/never')).toBe(false);
  });
});
