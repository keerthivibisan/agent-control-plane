import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createSbxClient } from '../../src/vm/sbx-client.js';

/**
 * Runs the real `sbx` CLI on one throwaway VM and pins the facts that decided ADR-0043 §7: why a
 * project's egress allowlist can be enforced only under the owner's global deny-all. Opt in with
 * ACP_SANDBOX_TESTS=1 on a machine with Docker Sandboxes signed in. It only adds rules scoped to
 * its own `acp-p-policytest-*` VM, never touches the global policy, and removes the VM in
 * `afterAll`.
 *
 * If this test starts to fail, `sbx` changed: a sandbox allow may now beat a sandbox deny, and
 * enforcing the allowlist may have become possible under any global policy. Re-run the spike in
 * docs/security.md first.
 */
const enabled = process.env.ACP_SANDBOX_TESTS === '1';
const NAME = `acp-p-policytest-${randomBytes(4).toString('hex')}`;

/** `sbx policy check network --sandbox NAME host` → the verdict word. */
function verdict(host: string): 'Allowed' | 'Denied' | 'unknown' {
  // A denied host makes `check` exit non-zero, so the answer is read from its output either way.
  const run = spawnSync('sbx', ['policy', 'check', 'network', '--sandbox', NAME, host], {
    encoding: 'utf8',
  });
  const out = `${run.stdout}${run.stderr}`;
  if (/^\s*Allowed:/m.test(out)) return 'Allowed';
  if (/^\s*Denied:/m.test(out)) return 'Denied';
  return 'unknown';
}

/** The rules scoped to NAME, from `sbx policy ls NAME --json`. */
function sandboxRules(): { id: string; decision: string; resources: string[] }[] {
  const out = execFileSync('sbx', ['policy', 'ls', NAME, '--json'], { encoding: 'utf8' });
  const parsed = JSON.parse(out) as {
    rules: { id: string; scope: string; decision: string; resources: string[] }[];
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

  it('a sandbox deny of everything beats a sandbox allow of one host', async () => {
    expect(await sbx.create({ name: NAME, memoryMiB: 1024, workspace })).toEqual({
      ok: true,
      value: undefined,
    });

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

  it('removes a sandbox rule by id, and the sandbox allow then widens', () => {
    const deny = sandboxRules().find((r) => r.decision === 'deny' && r.resources.includes('**'));
    expect(deny).toBeDefined();
    execFileSync(
      'sbx',
      ['policy', 'rm', 'network', '--force', '--sandbox', NAME, '--id', deny?.id ?? ''],
      { stdio: 'ignore' },
    );
    expect(sandboxRules().some((r) => r.decision === 'deny')).toBe(false);
    // With nothing denying it, a sandbox allow does open a host the global policy leaves closed.
    expect(verdict('example.com:443')).toBe('Allowed');
  });

  it('removes the VM', async () => {
    expect(await sbx.remove(NAME)).toEqual({ ok: true, value: undefined });
  });
});
