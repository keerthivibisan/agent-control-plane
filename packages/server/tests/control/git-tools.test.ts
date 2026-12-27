// ADR-0043 (git broker PR 2): the four git tools of an agent in a VM project, through the control
// service's own tool channel (`spec.leadTools`). Fake VM runtime, fake adapter, temp repositories.
import { describe, expect, it } from 'vitest';
import { GIT_BROKER_TOOL_NAMES, managedToolNames } from '@acp/core';
import type { LogFields, Logger } from '../../src/logger.js';
import { git, head, spyingGit, write } from '../workspace/helpers.js';
import { setupControl } from './helpers.js';
import { fakeVmRuntime } from './vm-helpers.js';

const GIT_TIMEOUT_MS = 60_000;

async function setup(logger?: Logger) {
  const vm = fakeVmRuntime();
  const s = await setupControl({ vm, ...(logger !== undefined && { logger }) });
  s.enableVm();
  const run = await s.startRun();
  s.fake.lead().started();
  await s.control.idle();
  const worker = await s.startWorker();
  worker.started();
  await s.control.idle();
  return { ...s, vm, runId: run.id, worker };
}

describe('git tools of a VM project’s agents (ADR-0043)', { timeout: GIT_TIMEOUT_MS }, () => {
  it('are offered to the lead and a helper in a VM, and to nobody on the host', async () => {
    const s = await setup();
    for (const agent of [s.fake.lead(), s.worker]) {
      expect(agent.spec.vm).toBeDefined();
      for (const name of GIT_BROKER_TOOL_NAMES)
        expect(managedToolNames(agent.spec)).toContain(name);
    }
    const host = await setupControl({ vm: fakeVmRuntime() });
    await host.startRun();
    host.fake.lead().started();
    await host.control.idle();
    const hostWorker = await host.startWorker();
    expect(hostWorker.spec.vm).toBeUndefined();
    const valid = {
      git_status: {},
      git_diff: { comparison: 'workspace-vs-head' },
      git_log: { anchor: 'workspace-start' },
      git_show: { commit: 'a'.repeat(40) },
    } as const;
    for (const name of GIT_BROKER_TOOL_NAMES) {
      expect(managedToolNames(hostWorker.spec)).not.toContain(name);
      // Even if an adapter offered it, the host refuses an agent that holds no VM.
      await expect(hostWorker.callLead(name, valid[name as keyof typeof valid])).rejects.toThrow(
        /only available to agents that run in their project VM/,
      );
    }
  });

  it('answers a helper’s git_status and git_diff from its own tree', async () => {
    const s = await setup();
    write(s.worker.spec.cwd, 'new.txt', 'brand new\n');
    write(s.worker.spec.cwd, 'README.md', 'hello\nmore\n');

    const status = await s.worker.callLead('git_status', {});
    expect(status).toContain('2 changed file(s)');
    expect(status).toContain('untracked new.txt');
    expect(status).toContain('modified README.md (+1 -0)');

    const diff = await s.worker.callLead('git_diff', {
      comparison: 'workspace-vs-head',
      paths: ['README.md'],
    });
    expect(diff).toContain('+more');
    expect(diff).not.toContain('brand new');
  });

  it('answers git_log and git_show from the commits the helper’s view reaches', async () => {
    const s = await setup();
    const start = head(s.repo);
    const log = await s.worker.callLead('git_log', { anchor: 'workspace-start' });
    expect(log).toContain(start);
    const shown = await s.worker.callLead('git_show', {
      commit: start,
      what: 'file',
      path: 'README.md',
    });
    expect(shown).toContain('hello');
    // A run without a ticket branch has no ticket anchor: an honest refusal, not an empty list.
    await expect(s.worker.callLead('git_log', { anchor: 'ticket-tip' })).rejects.toThrow(
      /comparison_unavailable/,
    );
  });

  it('cuts a long patch at 32 KiB and says so', async () => {
    const s = await setup();
    write(s.worker.spec.cwd, 'big.txt', `${'x'.repeat(99)}\n`.repeat(1500));
    const diff = await s.worker.callLead('git_diff', { comparison: 'workspace-vs-head' });
    expect(diff).toContain('(cut: ask again with fewer paths)');
    expect(Buffer.byteLength(diff)).toBeLessThan(40 * 1024);
  });

  it('shows each helper its own tree only, and never the other’s files', async () => {
    const s = await setup();
    const other = await s.startWorker('Second', 'Another task');
    other.started();
    await s.control.idle();
    write(s.worker.spec.cwd, 'mine.txt', 'one\n');
    write(other.spec.cwd, 'theirs.txt', 'two\n');
    const mine = await s.worker.callLead('git_status', {});
    const theirs = await other.callLead('git_status', {});
    expect(mine).toContain('mine.txt');
    expect(mine).not.toContain('theirs.txt');
    expect(theirs).toContain('theirs.txt');
    expect(theirs).not.toContain('mine.txt');
  });

  it('refuses a second read of the same tree while one runs, with the busy code', async () => {
    const s = await setup();
    write(s.worker.spec.cwd, 'a.txt', 'a\n');
    const results = await Promise.allSettled([
      s.worker.callLead('git_status', {}),
      s.worker.callLead('git_status', {}),
    ]);
    const refused = results.filter((r) => r.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect(String((refused[0] as PromiseRejectedResult).reason)).toMatch(/busy/);
    // The next read works.
    expect(await s.worker.callLead('git_status', {})).toContain('a.txt');
  });

  it('reads the tree only in the VM generation the agent was prepared in', async () => {
    const s = await setup();
    write(s.worker.spec.cwd, 'g.txt', 'g\n');
    // The emulated VM is in generation 1.
    s.vm.generationOf = () => 99;
    await expect(s.worker.callLead('git_status', {})).rejects.toThrow(/^vm_changed:/);
    // Commits need no VM: the same agent can still read history.
    await expect(s.worker.callLead('git_log', { anchor: 'workspace-start' })).resolves.toContain(
      head(s.repo),
    );
    s.vm.generationOf = () => 1;
    expect(await s.worker.callLead('git_status', {})).toContain('g.txt');
  });

  it('refuses a tree read when the agent’s VM generation is not known, and still reads commits', async () => {
    const s = await setup();
    write(s.worker.spec.cwd, 'g.txt', 'g\n');
    const since = s.vm.prepares.length;
    s.vm.generationOf = () => undefined;
    await expect(s.worker.callLead('git_status', {})).rejects.toThrow(/^generation_unknown:/);
    await expect(
      s.worker.callLead('git_diff', { comparison: 'workspace-vs-head' }),
    ).rejects.toThrow(/^generation_unknown:/);
    await expect(
      s.worker.callLead('git_diff', { comparison: 'workspace-vs-start' }),
    ).rejects.toThrow(/^generation_unknown:/);
    // Commits need no VM and no generation.
    expect(await s.worker.callLead('git_log', { anchor: 'workspace-start' })).toContain(
      head(s.repo),
    );
    expect(s.vm.prepares.length).toBe(since);
    // Known again: the same read works.
    s.vm.generationOf = () => 1;
    expect(await s.worker.callLead('git_status', {})).toContain('g.txt');
  });

  it('changes nothing in the owner’s repository', async () => {
    const s = await setup();
    const before = git(s.repo, 'for-each-ref') + git(s.repo, 'count-objects', '-v');
    write(s.worker.spec.cwd, 'x.txt', 'x\n');
    await s.worker.callLead('git_status', {});
    await s.worker.callLead('git_diff', { comparison: 'workspace-vs-start' });
    await s.worker.callLead('git_log', { anchor: 'workspace-head' });
    expect(git(s.repo, 'for-each-ref') + git(s.repo, 'count-objects', '-v')).toBe(before);
    expect(git(s.repo, 'status', '--porcelain')).toBe('');
  });

  it('logs ids and codes, never a path or a line of what it read', async () => {
    const logs: { message: string; fields: LogFields }[] = [];
    const s = await setup({
      log: (_level, message, fields = {}) => logs.push({ message, fields }),
    });
    write(s.worker.spec.cwd, 'secret-name-7q.txt', 'SECRET-CONTENT-9z\n');
    await s.worker.callLead('git_status', {});
    await s.worker.callLead('git_diff', { comparison: 'workspace-vs-head' });
    await s.worker.callLead('git_show', { commit: head(s.repo), what: 'file', path: 'README.md' });
    await expect(s.worker.callLead('git_show', { commit: 'f'.repeat(40) })).rejects.toThrow();
    const text = JSON.stringify(logs);
    expect(text).not.toContain('SECRET-CONTENT-9z');
    expect(text).not.toContain('secret-name-7q');
    expect(text).not.toContain('hello');
    expect(logs.some((l) => l.message === 'git_broker.read')).toBe(true);
  });
});

describe(
  'every git call of a tool answer is read-only (ADR-0043)',
  { timeout: GIT_TIMEOUT_MS },
  () => {
    it('uses no system config, no lazy fetch and no transport, whichever tool and view', async () => {
      const spy = spyingGit();
      const vm = fakeVmRuntime();
      const s = await setupControl({ vm, overrides: { git: spy.git } });
      s.enableVm();
      await s.startRun();
      s.fake.lead().started();
      await s.control.idle();
      const worker = await s.startWorker();
      worker.started();
      await s.control.idle();
      write(worker.spec.cwd, 'z.txt', 'z\n');

      const start = head(s.repo);
      spy.calls.length = 0;
      await worker.callLead('git_status', {});
      await worker.callLead('git_diff', { comparison: 'workspace-vs-start' });
      await worker.callLead('git_log', { anchor: 'workspace-start' });
      await worker.callLead('git_show', { commit: start });
      // The lead's view as well: its start-commit and ticket lookups run the same way.
      await s.fake
        .lead()
        .callLead('git_log', { anchor: 'target' })
        .catch(() => undefined);

      // What the service itself asked of git (the manager has its own runner): view lookups and the
      // broker's reads. Every one of them is read-only.
      const gitCalls = spy.calls.filter((c) => c.file === 'git');
      expect(gitCalls.length).toBeGreaterThan(4);
      const lookups = gitCalls.filter((c) => JSON.stringify(c.args).includes('^{commit}'));
      expect(lookups.length).toBeGreaterThan(0);
      for (const call of gitCalls) {
        const env = (call.options as { env?: Record<string, string> }).env ?? {};
        const label = JSON.stringify(call.args);
        expect(env['GIT_NO_LAZY_FETCH'], label).toBe('1');
        expect(env['GIT_ALLOW_PROTOCOL'], label).toBe('');
        expect(env['GIT_CONFIG_NOSYSTEM'], label).toBe('1');
        expect(call.args as string[], label).toContain('protocol.allow=never');
      }
    });
  },
);
