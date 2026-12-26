import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_POLICY } from '@acp/core';
import { policySha256 } from '@acp/db';
import {
  POLICY_FAILED_PREFIX,
  POLICY_INTERNAL,
  POLICY_UNREADABLE,
  type PolicyOps,
} from '../../src/vm/policy-enforcer.js';
import { BALANCED_RULES, OTHER, PROJECT, setupVm, type VmHarness } from './fakes.js';
import { policyOf, setupVmWithPolicy } from './policy-fixture.js';
import type { ProjectPolicyRepository } from '@acp/db';
import { createProjectPolicyService } from '../../src/vm/project-policy-service.js';

/*
 * ADR-0043 §6 and §7 (proposed): when the VM service applies the project's policy, what it
 * refuses, and that every `sbx policy` change runs under the machine-wide lock. Scripted sbx whose
 * global policy is deny-all unless a test says otherwise. Synthetic data only.
 */

const DEFAULT_SHA = policySha256(DEFAULT_PROJECT_POLICY);
const DEFAULT_HOSTS = [...DEFAULT_PROJECT_POLICY.egress.allowHosts].sort();

function withVm(h: VmHarness, projectId = PROJECT, status: 'running' | 'stopped' = 'running') {
  const folder = join(h.projectsDir, projectId);
  mkdirSync(folder, { recursive: true });
  const workspace = realpathSync(folder);
  const name = h.nameOf(projectId);
  h.repo.insert({ projectId, name, memoryMiB: 3072, workspace });
  h.sbx.add(name, status, [workspace]);
  return { name, workspace };
}

const policyCalls = (h: VmHarness) => h.sbx.calls.filter((c) => c.startsWith('policy-'));
const changes = (h: VmHarness) =>
  h.sbx.calls.filter((c) => c.startsWith('policy-allow') || c.startsWith('policy-rm'));

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(condition()).toBe(true);
}

describe('create and start apply the policy', () => {
  it('create applies the default policy after the VM exists, before it answers', async () => {
    const h = setupVmWithPolicy();
    const dto = await h.service.create(PROJECT, {});
    expect(dto.status).toBe('running');
    const order = h.sbx.calls.filter((c) => c === 'create acp-p-p-111' || c.startsWith('policy-'));
    expect(order[0]).toBe('create acp-p-p-111');
    expect(order[1]).toBe('policy-ls acp-p-p-111');
    expect(h.allowed()).toEqual(DEFAULT_HOSTS);
    expect(h.store.apply.records.get(PROJECT)).toMatchObject({ appliedSha256: DEFAULT_SHA });
  });

  it('create forgets what an earlier VM of the project left before it applies', async () => {
    const h = setupVmWithPolicy();
    h.store.apply.setApplied(PROJECT, 'f'.repeat(64));
    h.store.apply.addRule(PROJECT, { ruleId: 'old-rule', resource: 'old.example.org' });
    await h.service.create(PROJECT, {});
    expect(h.store.apply.rules.get(PROJECT)?.map((r) => r.ruleId)).not.toContain('old-rule');
    expect(h.store.apply.records.get(PROJECT)?.appliedSha256).toBe(DEFAULT_SHA);
  });

  it('create still succeeds when the apply fails: the VM is as tight as the global policy', async () => {
    const h = setupVmWithPolicy();
    h.sbx.fail.policyAllow = 'timeout';
    expect((await h.service.create(PROJECT, {})).status).toBe('running');
    expect(h.store.apply.records.get(PROJECT)?.lastError).toContain(POLICY_FAILED_PREFIX);
    expect(h.repo.get(PROJECT)).toBeDefined();
  });

  it('create adds no rule when the global policy is not deny-all', async () => {
    const h = setupVmWithPolicy({ denyAll: false });
    h.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    await h.service.create(PROJECT, {});
    expect(changes(h)).toEqual([]);
  });

  it('the owner’s start applies the policy once the VM runs, and a failure does not fail the start', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'stopped');
    h.store.save(PROJECT, policyOf('a.example.org'));
    expect((await h.service.start(PROJECT)).status).toBe('running');
    const order = h.sbx.calls.filter((c) => c.startsWith('start') || c.startsWith('policy-'));
    expect(order.slice(0, 2)).toEqual(['start acp-p-p-111', 'policy-ls acp-p-p-111']);
    expect(h.allowed()).toEqual(['a.example.org']);

    await h.service.stop(PROJECT);
    h.store.save(PROJECT, policyOf('a.example.org', 'b.example.org'));
    h.sbx.fail.policyAllow = 'exit';
    expect((await h.service.start(PROJECT)).status).toBe('running');
    expect(h.store.apply.records.get(PROJECT)?.lastError).toContain(POLICY_FAILED_PREFIX);
  });

  it('a start that fails applies nothing', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'stopped');
    h.sbx.fail.start = 'exit';
    await expect(h.service.start(PROJECT)).rejects.toMatchObject({ code: 'vm_start_failed' });
    expect(policyCalls(h)).toEqual([]);
  });
});

describe('ensureRunning with the policy (before an agent starts)', () => {
  it('does not touch the policy for the folder operations that do not ask for it', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    const result = await h.service.ensureRunning(PROJECT);
    expect(result).toMatchObject({ ok: true });
    expect(policyCalls(h)).toEqual([]);
    if (result.ok) {
      expect(result.policySha256).toBeUndefined();
      result.release();
    }
  });

  it('applies on a running VM and hands back the hash of what the VM’s rules now match', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    const saved = h.store.save(PROJECT, policyOf('a.example.org', 'b.example.org'));
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toMatchObject({ ok: true, policySha256: saved.sha256 });
    expect(h.allowed()).toEqual(['a.example.org', 'b.example.org']);
    if (result.ok) result.release();
    // Every agent start applies again: nothing changes the second time, the hash is the same.
    h.sbx.calls.length = 0;
    const again = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(again).toMatchObject({ ok: true, policySha256: saved.sha256 });
    expect(changes(h)).toEqual([]);
    if (again.ok) again.release();
  });

  it('starts a stopped VM first, then applies', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'stopped');
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toMatchObject({ ok: true, policySha256: DEFAULT_SHA });
    const order = h.sbx.calls.filter((c) => c.startsWith('start') || c.startsWith('policy-'));
    expect(order.slice(0, 2)).toEqual(['start acp-p-p-111', 'policy-ls acp-p-p-111']);
    if (result.ok) result.release();
  });

  it('refuses with the policy sentence when the global policy is deny-all and the apply fails', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    h.sbx.fail.policyAllow = 'timeout';
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toEqual({
      ok: false,
      reason: `${POLICY_FAILED_PREFIX}Docker Sandboxes (sbx) did not answer in time while adding a network rule.`,
    });
    // No lease was taken: another project's VM may be started, and stops this one.
    withVm(h, OTHER, 'stopped');
    expect((await h.service.start(OTHER)).status).toBe('running');
    expect((await h.service.status(PROJECT)).status).toBe('stopped');
  });

  it('refuses on a VM it just started too', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'stopped');
    h.sbx.fail.policyAllow = 'exit';
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason.startsWith(POLICY_FAILED_PREFIX)).toBe(true);
  });

  it('starts again once the apply works', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    h.sbx.fail.policyLs = 'exit';
    expect((await h.service.ensureRunning(PROJECT, { applyPolicy: true })).ok).toBe(false);
    delete h.sbx.fail.policyLs;
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toMatchObject({ ok: true, policySha256: DEFAULT_SHA });
    if (result.ok) result.release();
  });

  it('never refuses a policy that is not enforced, and claims no hash for it', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    h.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    h.sbx.fail.policyAllow = 'exit';
    h.sbx.fail.policyRemove = 'exit';
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toMatchObject({ ok: true, policySha256: null });
    expect(changes(h)).toEqual([]);
    if (result.ok) result.release();
  });

  it('refuses when the global policy could never be read: only a positive "not deny-all" lets an agent start', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    h.sbx.fail.policyLs = 'exit';
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toEqual({ ok: false, reason: POLICY_UNREADABLE });
  });

  it('refuses for a global policy of a shape it does not know, and starts for a positive "not deny-all"', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    h.sbx.globalRules = [];
    expect((await h.service.ensureRunning(PROJECT, { applyPolicy: true })).ok).toBe(false);
    h.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toMatchObject({
      ok: true,
      policySha256: null,
      policyBinding: { kind: 'unenforced', sha256: DEFAULT_SHA },
    });
    if (result.ok) result.release();
  });

  it('binds the launch to the applied hash', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toMatchObject({
      ok: true,
      policySha256: DEFAULT_SHA,
      policyBinding: { kind: 'applied', sha256: DEFAULT_SHA },
    });
    if (result.ok) result.release();
  });

  it('binds the launch of an agent that started the stopped VM, too', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'stopped');
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toMatchObject({
      ok: true,
      policySha256: DEFAULT_SHA,
      policyBinding: { kind: 'applied', sha256: DEFAULT_SHA },
    });
    if (result.ok) result.release();
  });

  it('binds nothing when the app has no enforcer', async () => {
    const h = setupVm();
    withVm(h, PROJECT, 'running');
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result.ok && 'policyBinding' in result).toBe(false);
    if (result.ok) result.release();
  });

  it('refuses when a policy that was applied can no longer be read', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    const first = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    if (first.ok) first.release();
    h.sbx.fail.policyLs = 'timeout';
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result.ok).toBe(false);
  });

  it('an enforcer that throws refuses the agent: an unknown outcome is never a go', async () => {
    const h = setupVm({
      deps: {
        policy: {
          apply: () => Promise.reject(new Error('boom')),
          mode: () => Promise.resolve('unknown'),
          verify: () => Promise.resolve('changed' as const),
          holds: () => Promise.resolve(false),
          forget: () => undefined,
        },
      },
    });
    withVm(h, PROJECT, 'running');
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toEqual({ ok: false, reason: POLICY_INTERNAL });
    expect(h.logs.some((l) => l.message === 'project vm: policy apply failed')).toBe(true);
  });

  it('an enforcer that answers "no VM" for a project that has one refuses too', async () => {
    const h = setupVm({
      deps: {
        policy: {
          apply: () => Promise.resolve({ kind: 'no-vm' as const }),
          mode: () => Promise.resolve('unknown' as const),
          verify: () => Promise.resolve('changed' as const),
          holds: () => Promise.resolve(false),
          forget: () => undefined,
        },
      },
    });
    withVm(h, PROJECT, 'running');
    expect((await h.service.ensureRunning(PROJECT, { applyPolicy: true })).ok).toBe(false);
  });

  it('without an enforcer nothing is applied and no hash is claimed', async () => {
    const h = setupVm();
    withVm(h, PROJECT, 'running');
    const result = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    expect(result).toMatchObject({ ok: true, policySha256: null });
    expect(policyCalls(h)).toEqual([]);
    if (result.ok) result.release();
  });
});

describe('applyPolicy (the owner’s save)', () => {
  it('applies the saved policy to a running or a stopped VM', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'stopped');
    h.store.save(PROJECT, policyOf('a.example.org'));
    await h.service.applyPolicy(PROJECT);
    expect(h.allowed()).toEqual(['a.example.org']);
    // It does not start the VM.
    expect(h.sbx.calls.some((c) => c.startsWith('start'))).toBe(false);
    h.store.save(PROJECT, policyOf());
    await h.service.applyPolicy(PROJECT);
    expect(h.allowed()).toEqual([]);
  });

  it('does nothing for a project without a VM, and never throws', async () => {
    const h = setupVmWithPolicy();
    await h.service.applyPolicy(PROJECT);
    await h.service.applyPolicy('nope');
    expect(h.sbx.calls).toEqual([]);
    withVm(h, PROJECT, 'running');
    h.sbx.explode.policyLs = true;
    await expect(h.service.applyPolicy(PROJECT)).resolves.toBeUndefined();
  });

  it('does nothing without an enforcer', async () => {
    const h = setupVm();
    withVm(h, PROJECT, 'running');
    await h.service.applyPolicy(PROJECT);
    expect(h.sbx.calls).toEqual([]);
  });

  it('touches only the project’s own VM', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    withVm(h, OTHER, 'stopped');
    await h.service.applyPolicy(PROJECT);
    for (const call of policyCalls(h)) expect(call).toContain('acp-p-p-111');
    expect(h.sbx.sandboxRules.get('acp-p-p-222')).toBeUndefined();
  });
});

describe('the machine-wide lock', () => {
  it('a rule is not added or removed while a VM action holds the lock', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    const release = h.sbx.hold('stop');
    const stopping = h.service.stop(PROJECT);
    await waitFor(() => h.sbx.calls.some((c) => c.startsWith('stop')));
    const applying = h.service.applyPolicy(PROJECT);
    await new Promise((r) => setTimeout(r, 40));
    expect(policyCalls(h)).toEqual([]);
    release();
    await Promise.all([stopping, applying]);
    expect(policyCalls(h).length).toBeGreaterThan(0);
    const stopAt = h.sbx.calls.findIndex((c) => c.startsWith('stop'));
    const firstPolicy = h.sbx.calls.findIndex((c) => c.startsWith('policy-'));
    expect(firstPolicy).toBeGreaterThan(stopAt);
  });

  it('an agent start does not apply while another switch holds the lock, and applies after it', async () => {
    const h = setupVmWithPolicy();
    withVm(h, OTHER, 'stopped');
    withVm(h, PROJECT, 'running');
    // The other project's start switches VMs: it stops PROJECT's VM, so it is slow on `start`.
    const release = h.sbx.hold('start');
    const starting = h.service.start(OTHER);
    await waitFor(() => h.sbx.calls.some((c) => c.startsWith('start')));
    const before = policyCalls(h).length;
    const agent = h.service.ensureRunning(PROJECT, { applyPolicy: true });
    await new Promise((r) => setTimeout(r, 40));
    // OTHER's own apply is under its lock; the agent's is not made in between.
    expect(policyCalls(h).length).toBe(before);
    release();
    await starting;
    const result = await agent;
    expect(result.ok).toBe(true);
    if (result.ok) result.release();
  });

  it('removing the VM forgets what was applied to it', async () => {
    const h = setupVmWithPolicy();
    await h.service.create(PROJECT, {});
    expect(h.store.apply.rules.get(PROJECT)?.length).toBeGreaterThan(0);
    await h.service.remove(PROJECT);
    expect(h.store.apply.records.has(PROJECT)).toBe(false);
    expect(h.store.apply.rules.get(PROJECT)).toBeUndefined();
    expect(h.sbx.sandboxRules.has('acp-p-p-111')).toBe(false);
  });
});

describe('the sbx policy calls need the machine-wide lock', () => {
  it('ops handed to the enforcer stop working once the lock is released', async () => {
    let kept: PolicyOps | undefined;
    const h = setupVm({
      deps: {
        policy: {
          apply: async (_id, ops) => {
            kept = ops;
            // While the lock is held the call goes through to sbx.
            await ops.rules('acp-p-p-111');
            return { kind: 'unenforced' as const, sha256: DEFAULT_SHA };
          },
          mode: () => Promise.resolve('other' as const),
          verify: () => Promise.resolve('holds' as const),
          holds: () => Promise.resolve(true),
          forget: () => undefined,
        },
      },
    });
    await h.service.create(PROJECT, {});
    expect(kept).toBeDefined();
    const before = h.sbx.calls.length;
    expect(() => kept?.rules('acp-p-p-111')).toThrow(/lock/);
    expect(() => kept?.allow('acp-p-p-111', 'a.example.org')).toThrow(/lock/);
    expect(() => kept?.remove('acp-p-p-111', 'id')).toThrow(/lock/);
    expect(h.sbx.calls.length).toBe(before);
  });
});

describe('the launch lock asks whether the policy still holds', () => {
  it('answers from the enforcer, under the lock, for the binding the agent was prepared under', async () => {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    const ready = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    if (!ready.ok || ready.policyBinding === undefined) throw new Error('not prepared');
    const binding = ready.policyBinding;
    ready.release();
    const holds = () => h.service.withExecLock(PROJECT, (vm) => vm.policyHolds(binding));
    expect(await holds()).toBe('holds');
    // The owner saves another policy: the prepared launch no longer holds.
    h.store.save(PROJECT, policyOf('other.example.org'));
    expect(await holds()).toBe('changed');
  });

  it('is false for a binding in an app with no enforcer', async () => {
    const h = setupVm();
    withVm(h, PROJECT, 'running');
    expect(
      await h.service.withExecLock(PROJECT, (vm) =>
        vm.policyHolds({ kind: 'applied', sha256: DEFAULT_SHA }),
      ),
    ).toBe('changed');
  });
});

describe('a policy save and a launch authorization are serialised (ADR-0043 §7)', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  async function prepared() {
    const h = setupVmWithPolicy();
    withVm(h, PROJECT, 'running');
    const ready = await h.service.ensureRunning(PROJECT, { applyPolicy: true });
    if (!ready.ok || ready.policyBinding === undefined) throw new Error('not prepared');
    ready.release();
    const repo = {
      get: (id: string) => h.store.policies.get(id),
      putIfCurrent: (id: string, policy: ReturnType<typeof policyOf>, expected: string) => {
        const current = h.store.policies.get(id);
        if ((current?.sha256 ?? DEFAULT_SHA) !== expected) return { ok: false as const, current };
        return { ok: true as const, stored: h.store.save(id, policy) };
      },
    };
    return { h, binding: ready.policyBinding, repo };
  }

  it('a PUT during the sbx check waits for the launch, which is then admitted for the policy it holds', async () => {
    const { h, binding, repo } = await prepared();
    const service = createProjectPolicyService({
      repo: repo as unknown as ProjectPolicyRepository,
      projectExists: () => true,
      hasVm: () => true,
      runActive: () => false,
      serialize: (_id, run) => h.service.underLock(run),
    });
    const release = h.sbx.hold('policyLs');
    const verdict = h.service.withExecLock(PROJECT, (vm) => vm.policyHolds(binding));
    await settle();
    const put = service.put(PROJECT, policyOf('other.example.org'), DEFAULT_SHA);
    await settle();
    // The save has not happened: it waits behind the authorization.
    expect(h.store.policies.get(PROJECT)).toBeUndefined();
    release();
    expect(await verdict).toBe('holds');
    await put;
    expect(h.store.policies.get(PROJECT)).toBeDefined();
    // A launch authorised after the save is refused.
    expect(await h.service.withExecLock(PROJECT, (vm) => vm.policyHolds(binding))).toBe('changed');
  });

  it('a save that lands during the check anyway refuses the launch', async () => {
    const { h, binding } = await prepared();
    const release = h.sbx.hold('policyLs');
    const verdict = h.service.withExecLock(PROJECT, (vm) => vm.policyHolds(binding));
    await settle();
    h.store.save(PROJECT, policyOf('other.example.org'));
    release();
    expect(await verdict).toBe('changed');
  });
});
