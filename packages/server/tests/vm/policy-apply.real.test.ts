import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isGlobalDenyAll, projectVmName } from '@acp/core';
import {
  createRepositories,
  createWorkspaceRepositories,
  openDatabase,
  type AcpDatabase,
  type WorkspaceRepositories,
} from '@acp/db';
import { createPolicyEnforcer, type PolicyOps } from '../../src/vm/policy-enforcer.js';
import { createSbxClient } from '../../src/vm/sbx-client.js';

/**
 * Runs the real `sbx` CLI on one throwaway project VM (ADR-0043 §6 and §7). Opt in with
 * ACP_SANDBOX_TESTS=1 on a machine with Docker Sandboxes signed in. The VM is named
 * `acp-p-<project id>` like any project VM, is the only sandbox this touches, gets only rules
 * scoped to itself, and is removed in `afterAll`, even when a step fails. It never changes the
 * global policy.
 *
 * Two parts. The rule commands and the enforcer's read of the global policy are checked under
 * any global policy. Holding the VM to its allowlist works only under a deny-all global policy
 * (the owner's `sbx policy reset` and `sbx policy init deny-all`): the second part says so and
 * skips itself when the machine's policy is anything else.
 */
const enabled = process.env.ACP_SANDBOX_TESTS === '1';
const SKIP_NOTE =
  "The machine's global sbx network policy is not deny-all, so a project allowlist cannot be enforced here. Run `sbx policy reset` and `sbx policy init deny-all`, then run this test again.";

function curlCode(name: string, url: string): string {
  // A refused host answers 403 from the proxy, or curl itself fails: neither is a 200.
  const run = spawnSync(
    'sbx',
    [
      '--no-input',
      'exec',
      name,
      'curl',
      '-sS',
      '-m',
      '8',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      url,
    ],
    { encoding: 'utf8' },
  );
  return run.status === 0 ? run.stdout.trim() : `failed:${String(run.status)}`;
}

/** The verdict of `sbx policy check` for a host, and whether a deny is the default one. */
function check(
  name: string,
  host: string,
): { verdict: 'Allowed' | 'Denied' | 'unknown'; byDefault: boolean } {
  const run = spawnSync('sbx', ['policy', 'check', 'network', '--sandbox', name, host], {
    encoding: 'utf8',
  });
  const out = `${run.stdout}${run.stderr}`;
  const byDefault = /default deny/i.test(out);
  if (/^\s*Allowed:/m.test(out)) return { verdict: 'Allowed', byDefault };
  if (/^\s*Denied:/m.test(out)) return { verdict: 'Denied', byDefault };
  return { verdict: 'unknown', byDefault };
}

function verdict(name: string, host: string): 'Allowed' | 'Denied' | 'unknown' {
  return check(name, host).verdict;
}

describe.skipIf(!enabled)(
  'holding a project VM to its policy (real sbx)',
  { timeout: 900_000 },
  () => {
    const sbx = createSbxClient();
    let db: AcpDatabase;
    let ws: WorkspaceRepositories;
    let projectId = '';
    let name = '';
    let workspace = '';
    let dataDir = '';
    let denyAll = false;

    const ops = (): PolicyOps => ({
      rules: (n) => sbx.policyRules(n),
      allow: (n, host) => sbx.policyAllow(n, host),
      remove: (n, id) => sbx.policyRemove(n, id),
    });

    beforeAll(async () => {
      dataDir = mkdtempSync(join(tmpdir(), 'acp-policy-apply-'));
      db = openDatabase(join(dataDir, 'acp.sqlite'));
      const repos = createRepositories(db);
      ws = createWorkspaceRepositories(db);
      // sbx mounts the folder at the same path, so use the real path (macOS /tmp is a symlink).
      workspace = realpathSync(mkdtempSync(join(tmpdir(), 'acp-policy-ws-')));
      projectId = repos.projects.insert({ name: 'policy-real', rootPath: workspace }).id;
      name = projectVmName(projectId);
      const global = await sbx.policyRules();
      denyAll = global.ok && isGlobalDenyAll(global.value);
      expect(await sbx.create({ name, memoryMiB: 1024, workspace })).toEqual({
        ok: true,
        value: undefined,
      });
      ws.projectVm.insert({ projectId, name, memoryMiB: 1024, workspace });
    }, 900_000); // creating a VM can take minutes (pull, boot)

    afterAll(() => {
      try {
        execFileSync('sbx', ['--no-input', 'rm', '--force', name], { stdio: 'ignore' });
      } catch {
        // Already removed, or never made.
      }
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }, 120_000);

    it('adds, lists, covers and removes a rule for this VM only, under any global policy', async () => {
      const added = await sbx.policyAllow(name, 'example.com:443');
      expect(added.ok && added.value.kind).toBe('added');
      const ruleId = added.ok && added.value.kind === 'added' ? added.value.ruleId : '';
      const listed = await sbx.policyRules(name);
      const mine = listed.ok ? listed.value.find((r) => r.id === ruleId) : undefined;
      expect(mine).toMatchObject({
        scope: `sandbox:${name}`,
        decision: 'allow',
        editable: true,
        resources: ['example.com:443'],
      });
      // The VM's own provisioned rule is there too, and cannot be removed.
      const kit = listed.ok ? listed.value.find((r) => r.name === `kit:${name}`) : undefined;
      expect(kit).toMatchObject({ editable: false });
      expect(kit?.resources).toContain('api.anthropic.com:443');
      expect(await sbx.policyRemove(name, kit?.id ?? 'kit')).toEqual({
        ok: false,
        failure: 'exit',
      });

      // The same host again is covered by the rule that is there: no second rule.
      expect(await sbx.policyAllow(name, 'example.com:443')).toEqual({
        ok: true,
        value: { kind: 'covered' },
      });
      expect(await sbx.policyRemove(name, ruleId)).toEqual({ ok: true, value: undefined });
      const after = await sbx.policyRules(name);
      expect(after.ok && after.value.some((r) => r.id === ruleId)).toBe(false);
      // A rule that is not there cannot be removed again.
      expect(await sbx.policyRemove(name, ruleId)).toEqual({ ok: false, failure: 'exit' });
    });

    it('applies nothing and says unenforced when the global policy is not deny-all', async (ctx) => {
      if (denyAll) ctx.skip(`The global policy is deny-all: see the next test. ${SKIP_NOTE}`);
      const enforcer = createPolicyEnforcer({
        vms: ws.projectVm,
        policies: ws.projectPolicy,
        applyState: ws.projectPolicyApply,
        sbx,
        logger: { log: () => undefined },
      });
      expect(await enforcer.mode()).toBe('other');
      expect(await enforcer.apply(projectId, ops())).toEqual({ kind: 'unenforced' });
      const after = await sbx.policyRules(name);
      const own = after.ok ? after.value.filter((r) => r.scope === `sandbox:${name}`) : [];
      // Only the kit's rule: apply added nothing.
      expect(own.map((r) => r.name)).toEqual([`kit:${name}`]);
    });

    it('holds the VM to exactly the allowlist under a deny-all global policy', async (ctx) => {
      if (!denyAll) ctx.skip(SKIP_NOTE);
      const enforcer = createPolicyEnforcer({
        vms: ws.projectVm,
        policies: ws.projectPolicy,
        applyState: ws.projectPolicyApply,
        sbx,
        logger: { log: () => undefined },
      });
      expect(await enforcer.mode()).toBe('deny-all');

      // Baseline, before any rule of this app: the two probe hosts are closed by the default deny
      // (no allow rule matches, and no deny rule is involved), and the kit's model host is open.
      // Without it a later "Denied" could be a rule left on the machine, and a later "Allowed"
      // could be a global allow, neither of them this app's doing.
      for (const host of ['example.com:443', 'example.org:443']) {
        expect(check(name, host), host).toEqual({ verdict: 'Denied', byDefault: true });
      }
      expect(verdict(name, 'api.anthropic.com:443')).toBe('Allowed');
      expect(curlCode(name, 'https://example.com')).not.toBe('200');

      ws.projectPolicy.put(projectId, { version: 1, egress: { allowHosts: ['example.com:443'] } });
      const first = await enforcer.apply(projectId, ops());
      expect(first.kind).toBe('applied');
      expect(verdict(name, 'example.com:443')).toBe('Allowed');
      expect(verdict(name, 'example.org:443')).toBe('Denied');
      // The model and sign-in hosts of the Claude kit are still open.
      expect(verdict(name, 'api.anthropic.com:443')).toBe('Allowed');
      expect(verdict(name, 'platform.claude.com:443')).toBe('Allowed');
      expect(curlCode(name, 'https://example.com')).toBe('200');
      expect(curlCode(name, 'https://example.org')).not.toBe('200');

      // The owner swaps the host: the old one is closed, the new one open.
      ws.projectPolicy.put(projectId, { version: 1, egress: { allowHosts: ['example.org:443'] } });
      expect((await enforcer.apply(projectId, ops())).kind).toBe('applied');
      expect(verdict(name, 'example.com:443')).toBe('Denied');
      expect(verdict(name, 'example.org:443')).toBe('Allowed');
      expect(verdict(name, 'api.anthropic.com:443')).toBe('Allowed');
      expect(curlCode(name, 'https://example.com')).not.toBe('200');

      // An empty allowlist leaves the VM with the kit's hosts only.
      ws.projectPolicy.put(projectId, { version: 1, egress: { allowHosts: [] } });
      expect((await enforcer.apply(projectId, ops())).kind).toBe('applied');
      expect(verdict(name, 'example.org:443')).toBe('Denied');
      expect(verdict(name, 'api.anthropic.com:443')).toBe('Allowed');
      const after = await sbx.policyRules(name);
      const own = after.ok ? after.value.filter((r) => r.scope === `sandbox:${name}`) : [];
      expect(own.map((r) => r.name)).toEqual([`kit:${name}`]);
    });

    it('removes the VM', async () => {
      expect(await sbx.remove(name)).toEqual({ ok: true, value: undefined });
    });
  },
);
