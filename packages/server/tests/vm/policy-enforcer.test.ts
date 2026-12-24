import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_POLICY } from '@acp/core';
import { policySha256 } from '@acp/db';
import { POLICY_FAILED_PREFIX, POLICY_UNREADABLE } from '../../src/vm/policy-enforcer.js';
import { BALANCED_RULES, KIT_RULE_ID } from './fakes.js';
import { policyOf, setupEnforcer } from './policy-fixture.js';

/*
 * ADR-0043 §6 and §7 (proposed): holding a project VM to its allowlist. The scripted sbx behaves
 * like the real one measured on 0.56.0: a rule per host, ids on add, a refusal to remove an
 * unknown rule, the kit's rule on every VM, global rules mixed into the VM's listing.
 */

const DEFAULT_HOSTS = [...DEFAULT_PROJECT_POLICY.egress.allowHosts].sort();

describe('policy enforcer: the global policy decides', () => {
  it('adds and removes nothing when the global policy is not deny-all, and says so', async () => {
    const s = setupEnforcer();
    s.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    s.ws.projectPolicyApply.setApplied(s.projectId, 'a'.repeat(64));
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({ kind: 'unenforced' });
    expect(s.changes()).toEqual([]);
    expect(s.sbx.calls).toEqual([`policy-ls ${s.name}`]);
    // Nothing is claimed as applied any more.
    expect(s.ws.projectPolicyApply.get(s.projectId)).toBeUndefined();
  });

  it('does not touch the rules it added earlier when the owner leaves deny-all', async () => {
    const s = setupEnforcer();
    await s.enforcer.apply(s.projectId, s.ops);
    const before = s.allowed();
    expect(before).toEqual(DEFAULT_HOSTS);
    s.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    await s.enforcer.apply(s.projectId, s.ops);
    expect(s.allowed()).toEqual(before);
    expect(s.ws.projectPolicyApply.listRules(s.projectId)).toHaveLength(before.length);
  });

  it('reads the global mode without a VM and without changing anything', async () => {
    const s = setupEnforcer();
    expect(await s.enforcer.mode()).toBe('deny-all');
    s.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    expect(await s.enforcer.mode()).toBe('other');
    s.sbx.fail.policyLs = 'timeout';
    expect(await s.enforcer.mode()).toBe('unknown');
    delete s.sbx.fail.policyLs;
    s.sbx.explode.policyLs = true;
    expect(await s.enforcer.mode()).toBe('unknown');
    expect(s.sbx.calls.every((c) => c === 'policy-ls')).toBe(true);
  });
});

describe('policy enforcer: applying the allowlist', () => {
  it('has nothing to do for a project without a VM record', async () => {
    const s = setupEnforcer({ withVm: false });
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({ kind: 'no-vm' });
    expect(s.sbx.calls).toEqual([]);
  });

  it('applies the default policy to a project that never saved one: one TCP rule per host', async () => {
    const s = setupEnforcer();
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    expect(outcome).toEqual({ kind: 'applied', sha256: policySha256(DEFAULT_PROJECT_POLICY) });
    expect(s.allowed()).toEqual(DEFAULT_HOSTS);
    expect(s.changes()).toEqual(DEFAULT_HOSTS.map((h) => `policy-allow ${s.name} ${h}`));
    expect(s.ws.projectPolicyApply.get(s.projectId)).toMatchObject({
      appliedSha256: policySha256(DEFAULT_PROJECT_POLICY),
      lastError: null,
    });
    expect(
      s.ws.projectPolicyApply
        .listRules(s.projectId)
        .map((r) => r.resource)
        .sort(),
    ).toEqual(DEFAULT_HOSTS);
    // The default is still not written as a saved policy.
    expect(s.ws.projectPolicy.get(s.projectId)).toBeUndefined();
  });

  it('applies exactly the saved allowlist', async () => {
    const s = setupEnforcer();
    const saved = s.ws.projectPolicy.put(
      s.projectId,
      policyOf('b.example.org', 'a.example.org:443'),
    );
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
      kind: 'applied',
      sha256: saved.sha256,
    });
    expect(s.allowed()).toEqual(['a.example.org:443', 'b.example.org']);
  });

  it('an empty allowlist applies and leaves the VM with no rule of its own', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf());
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.allowed()).toEqual([]);
  });

  it('a second apply of the same policy changes nothing', async () => {
    const s = setupEnforcer();
    await s.enforcer.apply(s.projectId, s.ops);
    s.sbx.calls.length = 0;
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.sbx.calls).toEqual([`policy-ls ${s.name}`]);
  });

  it('adds the missing hosts and removes the stale ones when the policy changes', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org', 'b.example.org'));
    await s.enforcer.apply(s.projectId, s.ops);
    s.sbx.calls.length = 0;
    s.ws.projectPolicy.put(s.projectId, policyOf('b.example.org', 'c.example.org'));
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.allowed()).toEqual(['b.example.org', 'c.example.org']);
    expect(s.changes()).toEqual([
      expect.stringMatching(/^policy-rm /),
      `policy-allow ${s.name} c.example.org`,
    ]);
    expect(
      s.ws.projectPolicyApply
        .listRules(s.projectId)
        .map((r) => r.resource)
        .sort(),
    ).toEqual(['b.example.org', 'c.example.org']);
  });

  it('never removes a rule it did not add: the kit’s, the global ones, the owner’s own', async () => {
    const s = setupEnforcer();
    const ownerRule = {
      id: 'owner-rule',
      name: null,
      scope: `sandbox:${s.name}`,
      decision: 'allow',
      resourceType: 'network',
      status: 'active',
      editable: true,
      resources: ['owner.example.org'],
    };
    s.sbx.sandboxRules.set(s.name, [ownerRule]);
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    await s.enforcer.apply(s.projectId, s.ops);
    s.ws.projectPolicy.put(s.projectId, policyOf());
    await s.enforcer.apply(s.projectId, s.ops);
    expect(s.sbx.sandboxRules.get(s.name)).toEqual([ownerRule]);
    expect(s.sbx.globalRules.map((r) => r.id)).toEqual(['default-fs', 'default-deny-all']);
    expect(s.changes().filter((c) => c.includes(KIT_RULE_ID) || c.includes('owner-rule'))).toEqual(
      [],
    );
    expect(s.changes().filter((c) => c.startsWith('policy-rm'))).toHaveLength(1);
  });

  it('adds a rule again when sbx lost it, and forgets the id it had', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    await s.enforcer.apply(s.projectId, s.ops);
    const lost = s.ws.projectPolicyApply.listRules(s.projectId)[0]?.ruleId;
    s.sbx.sandboxRules.set(s.name, []);
    s.sbx.calls.length = 0;
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.allowed()).toEqual(['a.example.org']);
    expect(s.changes()).toEqual([`policy-allow ${s.name} a.example.org`]);
    const now = s.ws.projectPolicyApply.listRules(s.projectId);
    expect(now).toHaveLength(1);
    expect(now[0]?.ruleId).not.toBe(lost);
  });

  it('removes a second rule that stands for a host the first already covers', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    await s.enforcer.apply(s.projectId, s.ops);
    const rules = s.sbx.sandboxRules.get(s.name) ?? [];
    const first = rules[0];
    if (first === undefined) throw new Error('the first apply added no rule');
    s.sbx.sandboxRules.set(s.name, [...rules, { ...first, id: 'dup-rule' }]);
    s.ws.projectPolicyApply.addRule(s.projectId, { ruleId: 'dup-rule', resource: 'a.example.org' });
    s.sbx.calls.length = 0;
    await s.enforcer.apply(s.projectId, s.ops);
    expect(s.changes()).toEqual([`policy-rm ${s.name} dup-rule`]);
    expect(s.allowed()).toEqual(['a.example.org']);
  });

  it('a host another rule already covers needs no rule of its own', async () => {
    const s = setupEnforcer();
    s.sbx.coveredHosts.add('a.example.org');
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org', 'b.example.org'));
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.allowed()).toEqual(['b.example.org']);
    expect(s.ws.projectPolicyApply.listRules(s.projectId).map((r) => r.resource)).toEqual([
      'b.example.org',
    ]);
  });

  it('only ever asks sbx about this project’s VM', async () => {
    const s = setupEnforcer();
    await s.enforcer.apply(s.projectId, s.ops);
    for (const call of s.sbx.calls) expect(call).toContain(s.name);
  });
});

describe('policy enforcer: when it cannot apply (fail closed)', () => {
  it.each([
    ['not-installed', 'Docker Sandboxes (sbx) is not installed'],
    ['spawn', 'Docker Sandboxes (sbx) could not be started'],
    ['timeout', 'Docker Sandboxes (sbx) did not answer in time'],
    ['exit', 'Docker Sandboxes (sbx) reported an error'],
    ['bad-output', 'Docker Sandboxes (sbx) answered in a format this app does not know'],
  ] as const)('a failed rule add (%s) refuses, with the app’s own sentence', async (kind, text) => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org', 'b.example.org'));
    s.sbx.failAllowHost.set('b.example.org', kind);
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    const sentence = `${POLICY_FAILED_PREFIX}${text} while adding a network rule.`;
    expect(outcome).toEqual({ kind: 'failed', sentence, refuse: true });
    expect(POLICY_FAILED_PREFIX).toBe("The project's network policy could not be applied: ");
    // Stored, and no hash is claimed: the VM is half done.
    expect(s.ws.projectPolicyApply.get(s.projectId)).toMatchObject({
      appliedSha256: null,
      lastError: sentence,
    });
  });

  it('a failed rule removal refuses', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    await s.enforcer.apply(s.projectId, s.ops);
    s.ws.projectPolicy.put(s.projectId, policyOf());
    s.sbx.fail.policyRemove = 'timeout';
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
      kind: 'failed',
      sentence: `${POLICY_FAILED_PREFIX}Docker Sandboxes (sbx) did not answer in time while removing a network rule.`,
      refuse: true,
    });
    // The stale rule is still tracked and still on the VM, so the next apply tries again.
    expect(s.allowed()).toEqual(['a.example.org']);
    delete s.sbx.fail.policyRemove;
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.allowed()).toEqual([]);
  });

  it('applies again after a failure and clears the error', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    s.sbx.fail.policyAllow = 'exit';
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('failed');
    delete s.sbx.fail.policyAllow;
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    expect(outcome.kind).toBe('applied');
    expect(s.ws.projectPolicyApply.get(s.projectId)).toMatchObject({
      lastError: null,
      appliedSha256: s.ws.projectPolicy.get(s.projectId)?.sha256,
    });
  });

  it('does not refuse when the rules were never readable: nothing says the policy is deny-all', async () => {
    const s = setupEnforcer();
    s.sbx.fail.policyLs = 'exit';
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
      kind: 'failed',
      sentence: POLICY_UNREADABLE,
      refuse: false,
    });
    expect(s.changes()).toEqual([]);
    expect(s.ws.projectPolicyApply.get(s.projectId)).toMatchObject({
      lastError: POLICY_UNREADABLE,
    });
  });

  it('refuses when the rules cannot be read after the policy was applied', async () => {
    const s = setupEnforcer();
    await s.enforcer.apply(s.projectId, s.ops);
    s.sbx.fail.policyLs = 'timeout';
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
      kind: 'failed',
      sentence: POLICY_UNREADABLE,
      refuse: true,
    });
  });

  it('refuses when something unexpected throws after deny-all was seen, and never throws itself', async () => {
    const s = setupEnforcer();
    s.sbx.explode.policyAllow = true;
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    expect(outcome).toMatchObject({ kind: 'failed', refuse: true });
    expect(outcome.kind === 'failed' && outcome.sentence).toBe(
      `${POLICY_FAILED_PREFIX}An internal error stopped it.`,
    );
  });

  it('does not refuse for a failure before deny-all was seen', async () => {
    const s = setupEnforcer();
    s.sbx.explode.policyLs = true;
    expect(await s.enforcer.apply(s.projectId, s.ops)).toMatchObject({
      kind: 'failed',
      refuse: false,
    });
  });

  it('keeps the stored sentence within the contract’s 500 characters', async () => {
    const s = setupEnforcer();
    s.sbx.fail.policyAllow = 'exit';
    await s.enforcer.apply(s.projectId, s.ops);
    expect(s.ws.projectPolicyApply.get(s.projectId)?.lastError?.length).toBeLessThanOrEqual(500);
  });
});

describe('policy enforcer: forget', () => {
  it('clears the apply state and the rules it added', async () => {
    const s = setupEnforcer();
    await s.enforcer.apply(s.projectId, s.ops);
    s.enforcer.forget(s.projectId);
    expect(s.ws.projectPolicyApply.get(s.projectId)).toBeUndefined();
    expect(s.ws.projectPolicyApply.listRules(s.projectId)).toEqual([]);
  });
});
