import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createSbxClient } from '../../src/vm/sbx-client.js';

/**
 * Runs the real `sbx` CLI on one throwaway VM and pins two facts behind ADR-0043 §7, on
 * `sbx` 0.56.0: (1) a sandbox deny of `**` beats a sandbox allow of one host, and also cuts off
 * the VM's own model host; (2) with nothing denying it, a sandbox allow opens a host that the
 * machine's policy leaves closed by default. It does not test any other global policy or rule
 * mix: a global policy that already allows the host, or denies it by an explicit rule, is
 * reported and the dependent tests are skipped, not passed. Opt in with ACP_SANDBOX_TESTS=1 on a
 * machine with Docker Sandboxes signed in. It only adds rules scoped to its own
 * `acp-p-policytest-*` VM, never touches the global policy, and removes the VM in `afterAll`.
 *
 * If this test starts to fail, `sbx` changed: a sandbox allow may now beat a sandbox deny, and
 * enforcing the allowlist may have become possible under any global policy. Re-run the spike in
 * docs/security.md first.
 */
const enabled = process.env.ACP_SANDBOX_TESTS === '1';
const NAME = `acp-p-policytest-${randomBytes(4).toString('hex')}`;

interface Check {
  verdict: 'Allowed' | 'Denied' | 'unknown';
  /** Denied because no allow rule matched ("default deny"), not by a deny rule. */
  byDefault: boolean;
}

/** `sbx policy check network --sandbox NAME host` → the verdict, and whether it is the default. */
function check(host: string): Check {
  // A denied host makes `check` exit non-zero, so the answer is read from its output either way.
  const run = spawnSync('sbx', ['policy', 'check', 'network', '--sandbox', NAME, host], {
    encoding: 'utf8',
  });
  const out = `${run.stdout}${run.stderr}`;
  const verdict = /^\s*Allowed:/m.test(out)
    ? 'Allowed'
    : /^\s*Denied:/m.test(out)
      ? 'Denied'
      : 'unknown';
  return { verdict, byDefault: /default deny/i.test(out) };
}

const verdict = (host: string): Check['verdict'] => check(host).verdict;

/** The rules scoped to NAME, from `sbx policy ls NAME --json`. */
function sandboxRules(): { id: string; name: string; decision: string; resources: string[] }[] {
  const out = execFileSync('sbx', ['policy', 'ls', NAME, '--json'], { encoding: 'utf8' });
  const parsed = JSON.parse(out) as {
    rules: { id: string; name: string; scope: string; decision: string; resources: string[] }[];
  };
  return parsed.rules.filter((r) => r.scope === `sandbox:${NAME}`);
}

describe.skipIf(!enabled)('sbx per-sandbox network rules (real sbx)', { timeout: 900_000 }, () => {
  const sbx = createSbxClient();
  const workspace = enabled ? realpathSync(mkdtempSync(join(tmpdir(), 'acp-policy-real-'))) : '';

  afterAll(() => {
    try {
      execFileSync('sbx', ['--no-input', 'rm', '--force', NAME], { stdio: 'ignore' });
    } catch {
      // Already removed.
    }
    if (workspace !== '') rmSync(workspace, { recursive: true, force: true });
  });

  /** Why the tests that need a baseline cannot run on this machine, or null when they can. */
  let unsupported: string | null = null;

  it('starts from the baseline these tests need: the model host open, example.com closed by default', async () => {
    expect(await sbx.create({ name: NAME, memoryMiB: 1024, workspace })).toEqual({
      ok: true,
      value: undefined,
    });
    // No sandbox rule yet: what the machine's own policy (and the VM's kit rule) says.
    const model = check('api.anthropic.com:443');
    const probe = check('example.com:443');
    expect(model.verdict).toBe('Allowed');
    if (probe.verdict !== 'Denied' || !probe.byDefault) {
      unsupported =
        `example.com:443 is ${probe.verdict}${probe.byDefault ? '' : ' (not by default deny)'} ` +
        'before any sandbox rule: the global policy allows it or denies it by an explicit rule, so ' +
        'these tests cannot tell what a sandbox rule does. Skipped.';
      console.warn(`policy.real.test.ts: ${unsupported}`);
    }
    // The only rule scoped to the VM is the one `sbx` provisions (`kit:<vm>`).
    expect(sandboxRules().map((r) => r.name)).toEqual([`kit:${NAME}`]);
  });

  it('a sandbox deny of everything beats a sandbox allow of one host', (ctx) => {
    if (unsupported !== null) ctx.skip();

    execFileSync('sbx', ['policy', 'deny', 'network', '--sandbox', NAME, '**'], {
      stdio: 'ignore',
    });
    execFileSync('sbx', ['policy', 'allow', 'network', '--sandbox', NAME, 'example.com:443'], {
      stdio: 'ignore',
    });

    // The allow is stored, listed, and has no effect: deny wins whatever the specificity.
    const rules = sandboxRules();
    expect(
      rules.some((r) => r.decision === 'allow' && r.resources.includes('example.com:443')),
    ).toBe(true);
    expect(rules.some((r) => r.decision === 'deny' && r.resources.includes('**'))).toBe(true);
    expect(verdict('example.com:443')).toBe('Denied');
    // The VM's own provisioned rule for the model host is cut off too: a deny-all would break Claude.
    expect(verdict('api.anthropic.com:443')).toBe('Denied');
  });

  it('removes a sandbox rule by id, and the sandbox allow then widens', (ctx) => {
    if (unsupported !== null) ctx.skip();
    const deny = sandboxRules().find((r) => r.decision === 'deny' && r.resources.includes('**'));
    expect(deny).toBeDefined();
    execFileSync(
      'sbx',
      ['policy', 'rm', 'network', '--force', '--sandbox', NAME, '--id', deny?.id ?? ''],
      { stdio: 'ignore' },
    );
    expect(sandboxRules().some((r) => r.decision === 'deny')).toBe(false);
    // The baseline said example.com was closed by default deny and only the allow rule changed
    // since: with nothing denying it, the sandbox allow opens a host the machine leaves closed.
    expect(
      sandboxRules().some((r) => r.decision === 'allow' && r.resources.includes('example.com:443')),
    ).toBe(true);
    expect(verdict('example.com:443')).toBe('Allowed');
  });

  it('removes the VM', async () => {
    expect(await sbx.remove(NAME)).toEqual({ ok: true, value: undefined });
  });
});
