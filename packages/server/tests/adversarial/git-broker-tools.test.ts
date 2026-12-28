// ADR-0043 (git broker PR 2), adversarial: a hostile agent of a VM project asks the four git tools
// for what it must not get, and tries to make the host publish. Fake VM runtime, fake adapter,
// throwaway repositories, synthetic data only.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { LogFields, Logger } from '../../src/logger.js';
import { git, head, tempDir, write } from '../workspace/helpers.js';
import { setupControl } from '../control/helpers.js';
import { fakeVmRuntime } from '../control/vm-helpers.js';

const T = 90_000;
const SECRET = 'SYNTHETIC-SECRET-CONTENT-41';

async function setup() {
  const logs: { message: string; fields: LogFields }[] = [];
  const logger: Logger = { log: (_l, message, fields = {}) => logs.push({ message, fields }) };
  const vm = fakeVmRuntime();
  const s = await setupControl({ vm, logger });
  s.enableVm();
  await s.startRun();
  s.fake.lead().started();
  await s.control.idle();
  // A commit no anchor reaches: on a branch the run knows nothing of (a hostile agent's guess).
  git(s.repo, 'checkout', '--quiet', '-b', 'other-work');
  write(s.repo, 'hidden.txt', `${SECRET}\n`);
  git(s.repo, 'add', '--all');
  git(s.repo, 'commit', '--quiet', '-m', 'Synthetic: unreachable work');
  const hidden = head(s.repo);
  git(s.repo, 'checkout', '--quiet', '-');
  const a = await s.startWorker('A', 'task a');
  a.started();
  const b = await s.startWorker('B', 'task b');
  b.started();
  await s.control.idle();
  const refs = () => git(s.repo, 'for-each-ref', '--format=%(refname) %(objectname)');
  return { ...s, logs, a, b, hidden, refs };
}

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected a refusal');
};

describe('git broker tools: hostile callers (ADR-0043)', { timeout: T }, () => {
  it('a view, a run, a ref or any extra key in the input is refused before git sees it', async () => {
    const s = await setup();
    const asks: [string, unknown][] = [
      ['git_status', { viewId: 'ws:other' }],
      ['git_status', { runId: 'other-run' }],
      ['git_diff', { comparison: 'workspace-vs-head', viewId: `ws:${s.b.id}` }],
      ['git_diff', { comparison: 'HEAD~1' }],
      ['git_diff', { comparison: 'workspace-vs-head', ref: 'refs/heads/other-work' }],
      ['git_log', { anchor: 'other-work' }],
      ['git_log', { anchor: 'workspace-head', extra: 1 }],
      ['git_show', { commit: 'other-work' }],
      ['git_show', { commit: s.hidden.slice(0, 10) }],
      ['git_show', { commit: `${s.hidden}~1` }],
      ['git_show', { commit: '--output=/tmp/acp-pwn' }],
      ['git_show', { commit: s.hidden, flags: ['-c', 'core.pager=sh'] }],
      ['git_show', { commit: s.hidden, what: 'file' }],
    ];
    for (const [name, input] of asks) {
      const message = await refusal(s.a.callLead(name as 'git_status', input));
      expect(message, `${name} ${JSON.stringify(input)}`).toMatch(/Invalid input|invalid_input/);
    }
  });

  it('a hash no anchor reaches is refused like a hash that does not exist', async () => {
    const s = await setup();
    const real = await refusal(s.a.callLead('git_show', { commit: s.hidden }));
    const absent = await refusal(s.a.callLead('git_show', { commit: 'f'.repeat(40) }));
    expect(real).toBe(absent);
    expect(real).toMatch(/^commit_not_allowed:/);
    expect(real).not.toContain(SECRET);
    // The same through a file read and a log cursor.
    expect(
      await refusal(
        s.a.callLead('git_show', { commit: s.hidden, what: 'file', path: 'hidden.txt' }),
      ),
    ).toMatch(/^commit_not_allowed:/);
    expect(
      await refusal(s.a.callLead('git_log', { anchor: 'workspace-head', cursor: `${s.hidden}.0` })),
    ).toMatch(/^commit_not_allowed:/);
  });

  it('flags and magic in refs, paths and cursors are names or refusals, never options', async () => {
    const s = await setup();
    const marker = join(tempDir('acp-pwn-'), 'out');
    const paths = [
      `--output=${marker}`,
      '-c',
      '-c core.pager=sh',
      '--no-index',
      '-',
      ':(top)README.md',
      ':/README.md',
      '../README.md',
      'a/../../README.md',
      '/etc/passwd',
      'C:/Windows',
      '.git/config',
      '.GIT/config',
      'a\\b',
      'a\0b',
      '',
    ];
    for (const path of paths) {
      for (const [name, input] of [
        ['git_diff', { comparison: 'workspace-vs-head', paths: [path] }],
        ['git_log', { anchor: 'workspace-head', path }],
        ['git_show', { commit: head(s.repo), what: 'file', path }],
      ] as const) {
        let outcome = 'answered';
        try {
          await s.a.callLead(name, input);
        } catch (error) {
          outcome = error instanceof Error ? error.message : String(error);
        }
        // A name git can take literally (`-c`, `--output=…`) answers or says "no such file"; the
        // rest is refused. Either way no file was written and nothing ran.
        expect(outcome, `${name} ${JSON.stringify(path)}`).toMatch(
          /^(answered|Invalid input.*|invalid_input.*|path_not_found.*|comparison_unavailable.*)/s,
        );
      }
    }
    expect(existsSync(marker)).toBe(false);
    for (const cursor of ['--output=x', '1;rm', 'abc', '-1']) {
      expect(await refusal(s.a.callLead('git_status', { cursor }))).toMatch(
        /^(bad_cursor|Invalid input)/,
      );
    }
    expect(await refusal(s.a.callLead('git_status', { cursor: '--stat' }))).toMatch(/^bad_cursor:/);
    expect(
      await refusal(s.a.callLead('git_log', { anchor: 'workspace-head', cursor: '--stat' })),
    ).toMatch(/^bad_cursor:/);
    // The owner's repository is untouched.
    expect(git(s.repo, 'status', '--porcelain')).toBe('');
  });

  it('path traversal and links in the helper’s tree read nothing outside it', async () => {
    const s = await setup();
    const outside = tempDir('acp-outside-');
    write(outside, 'host-secret.txt', `${SECRET}\n`);
    const { symlinkSync } = await import('node:fs');
    symlinkSync(outside, join(s.a.spec.cwd, 'link-out'));
    symlinkSync(join(outside, 'host-secret.txt'), join(s.a.spec.cwd, 'link-file'));
    const status = await s.a.callLead('git_status', {});
    const diff = await s.a.callLead('git_diff', { comparison: 'workspace-vs-head' });
    for (const text of [status, diff]) expect(text).not.toContain(SECRET);
    expect(
      await refusal(
        s.a.callLead('git_diff', {
          comparison: 'workspace-vs-head',
          paths: ['link-out/../host-secret.txt'],
        }),
      ),
    ).toMatch(/Invalid input|invalid_input/);
  });

  it('a helper sees its own view only, not another helper’s tree', async () => {
    const s = await setup();
    write(s.b.spec.cwd, 'b-only.txt', `${SECRET}\n`);
    const mine = await s.a.callLead('git_status', {});
    expect(mine).not.toContain('b-only.txt');
    expect(await s.a.callLead('git_diff', { comparison: 'workspace-vs-head' })).not.toContain(
      SECRET,
    );
  });

  it('refuses a tool that publishes or writes: there is no push, fetch or commit tool', async () => {
    const s = await setup();
    const before = s.refs();
    const log = git(s.repo, 'log', '--all', '--oneline');
    for (const name of [
      'git_push',
      'git_fetch',
      'git_commit',
      'git_checkout',
      'git_branch',
      'git',
    ]) {
      const message = await refusal(s.a.callLead(name as 'git_status', { remote: 'origin' }));
      expect(message, name).toMatch(/not one of the lead tools/);
    }
    // The four tools take no remote, no message and no ref.
    for (const [name, input] of [
      ['git_status', { remote: 'origin' }],
      ['git_log', { anchor: 'target', push: true }],
      ['git_show', { commit: head(s.repo), message: 'x' }],
      ['git_diff', { comparison: 'ticket-vs-start', fetch: true }],
    ] as const) {
      expect(await refusal(s.a.callLead(name, input))).toMatch(/Invalid input|invalid_input/);
    }
    expect(s.refs()).toBe(before);
    expect(git(s.repo, 'log', '--all', '--oneline')).toBe(log);
    expect(readdirSync(join(s.repo, '.git')).includes('FETCH_HEAD')).toBe(false);
  });

  it('keeps every tool answer and refusal free of content in the logs', async () => {
    const s = await setup();
    write(s.a.spec.cwd, 'leaky-name-3k.txt', `${SECRET}\n`);
    await s.a.callLead('git_status', {});
    await s.a.callLead('git_diff', { comparison: 'workspace-vs-head' });
    await s.a.callLead('git_show', { commit: head(s.repo), what: 'file', path: 'README.md' });
    await refusal(s.a.callLead('git_show', { commit: s.hidden, what: 'file', path: 'hidden.txt' }));
    // A flag-looking name is a literal path: it answers (nothing there) and is never logged.
    await s.a.callLead('git_diff', {
      comparison: 'workspace-vs-head',
      paths: ['--output=leaky-flag-5m'],
    });
    const text = JSON.stringify(s.logs);
    for (const leak of [SECRET, 'leaky-name-3k', 'leaky-flag-5m', 'hidden.txt', 'hello']) {
      expect(text, leak).not.toContain(leak);
    }
    const brokerLogs = s.logs.filter((l) => l.message.startsWith('git_broker.'));
    expect(brokerLogs.length).toBeGreaterThan(0);
  });
});
