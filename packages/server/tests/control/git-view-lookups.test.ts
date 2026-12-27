// ADR-0043: every git call that builds a broker view (tips, start commits) is read-only, one
// helper makes them all, and what git cannot answer is `unavailable`, never a plainer retry.
import { describe, expect, it } from 'vitest';
import { createViewLookups } from '../../src/control/git-tools.js';
import { GitBrokerError, GitCommandError, type GitRunner } from '../../src/workspace/index.js';
import { git, head, makeRepo, spyingGit } from '../workspace/helpers.js';

const GIT_TIMEOUT_MS = 60_000;
const COMMIT = 'a'.repeat(40);

/** A runner that records each call and answers (or throws) as scripted. */
function scripted(answer: (args: readonly string[]) => string | GitCommandError) {
  const calls: {
    args: readonly string[];
    env: Record<string, string> | undefined;
    cwd?: string;
  }[] = [];
  const runner: GitRunner = (args, options) => {
    calls.push({
      args,
      env: options?.env,
      cwd: options?.cwd,
    });
    const out = answer(args);
    return typeof out === 'string'
      ? Promise.resolve({ stdout: out, stderr: '' } as never)
      : Promise.reject(out);
  };
  return { runner, calls };
}

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (error) {
    if (error instanceof GitBrokerError) return error.code;
    throw error;
  }
  return 'answered';
};

const exit = (code: number) => new GitCommandError('rev-parse', code, 'fatal: ...secret words...');

describe('view lookups (ADR-0043)', { timeout: GIT_TIMEOUT_MS }, () => {
  it('run every call with the read-only environment and configuration, and nothing else', async () => {
    const s = scripted(() => COMMIT);
    const lookups = createViewLookups(s.runner);
    await lookups.branchTip('/repo', 'acp/ticket/one');
    await lookups.requireCommit('/repo', COMMIT);
    expect(s.calls).toHaveLength(2);
    for (const call of s.calls) {
      expect(call.env).toMatchObject({
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_CONFIG_NOSYSTEM: '1',
      });
      expect(call.args).toContain('protocol.allow=never');
      expect(call.args).toContain('core.fsmonitor=false');
      expect(call.cwd).toBe('/repo');
    }
    // A branch is only ever `refs/heads/<name>`, a commit only a full hex id.
    expect(s.calls[0]?.args.at(-1)).toBe('refs/heads/acp/ticket/one^{commit}');
    expect(s.calls[1]?.args.at(-1)).toBe(`${COMMIT}^{commit}`);
  });

  it('answer null for a branch that does not exist, and the tip for one that does', async () => {
    const repo = makeRepo({ 'README.md': 'x\n' });
    git(repo, 'branch', 'feature/x');
    const lookups = createViewLookups(spyingGit().git);
    expect(await lookups.branchTip(repo, 'feature/x')).toBe(head(repo));
    expect(await lookups.branchTip(repo, 'feature/none')).toBeNull();
    expect(await lookups.requireCommit(repo, head(repo))).toBe(head(repo));
  });

  it('refuse a commit the repository does not have, as unavailable', async () => {
    const repo = makeRepo();
    const lookups = createViewLookups(spyingGit().git);
    expect(await codeOf(lookups.requireCommit(repo, COMMIT))).toBe('unavailable');
  });

  it('turn any other git failure into unavailable, with one call and no plainer retry', async () => {
    for (const code of [128, 2, 255]) {
      const s = scripted(() => exit(code));
      const lookups = createViewLookups(s.runner);
      expect(await codeOf(lookups.branchTip('/repo', 'main'))).toBe('unavailable');
      expect(await codeOf(lookups.requireCommit('/repo', COMMIT))).toBe('unavailable');
      expect(s.calls).toHaveLength(2);
    }
    const spawnFailure = scripted(() => {
      throw new Error('spawn failed: /secret/path');
    });
    // A runner that throws at once is also unavailable (and says nothing of why).
    expect(await codeOf(createViewLookups(spawnFailure.runner).branchTip('/repo', 'main'))).toBe(
      'unavailable',
    );
  });

  it('never put what git printed into the refusal', async () => {
    const s = scripted(() => exit(128));
    let message = '';
    try {
      await createViewLookups(s.runner).branchTip('/repo', 'main');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('secret');
  });

  it('refuse a name or an id that is not one before any git runs', async () => {
    const s = scripted(() => COMMIT);
    const lookups = createViewLookups(s.runner);
    for (const bad of [
      '',
      '-x',
      '--output=x',
      'a b',
      'a..b',
      'a:b',
      'a^b',
      'main\u0000',
      '@{u}',
      '/abs',
    ]) {
      expect(await codeOf(lookups.branchTip('/repo', bad)), bad).toBe('unavailable');
    }
    for (const bad of [
      'main',
      'HEAD',
      `${COMMIT}~1`,
      COMMIT.slice(0, 10),
      '--output=x',
      COMMIT.toUpperCase(),
    ]) {
      expect(await codeOf(lookups.requireCommit('/repo', bad)), bad).toBe('unavailable');
    }
    expect(s.calls).toEqual([]);
  });

  it('refuse a commit that is not the one asked for (an answer git rewrote)', async () => {
    const s = scripted(() => 'b'.repeat(40));
    expect(await codeOf(createViewLookups(s.runner).requireCommit('/repo', COMMIT))).toBe(
      'unavailable',
    );
  });
});
