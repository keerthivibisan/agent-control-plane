import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_POLICY } from '@acp/core';
import { policySha256 } from '@acp/db';
import {
  createPolicyEnforcer,
  POLICY_AMBIGUOUS,
  POLICY_FAILED_PREFIX,
  POLICY_INTERNAL,
  POLICY_UNREADABLE,
} from '../../src/vm/policy-enforcer.js';
import { BALANCED_RULES, DENY_ALL_RULES, KIT_RULE_ID } from './fakes.js';
import { policyOf, setupEnforcer } from './policy-fixture.js';

const later = () => new Promise((resolve) => setTimeout(resolve, 5));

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
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
      kind: 'unenforced',
      sha256: policySha256(DEFAULT_PROJECT_POLICY),
    });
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
    expect(outcome).toEqual({ kind: 'failed', sentence });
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
    s.sbx.fail.policyLs = 'exit';
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('failed');
    delete s.sbx.fail.policyLs;
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    expect(outcome.kind).toBe('applied');
    expect(s.ws.projectPolicyApply.get(s.projectId)).toMatchObject({
      lastError: null,
      appliedSha256: s.ws.projectPolicy.get(s.projectId)?.sha256,
    });
  });

  it('fails when the rules were never readable: nothing says the global policy is not deny-all', async () => {
    const s = setupEnforcer();
    s.sbx.fail.policyLs = 'exit';
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
      kind: 'failed',
      sentence: POLICY_UNREADABLE,
    });
    expect(s.changes()).toEqual([]);
    expect(s.ws.projectPolicyApply.get(s.projectId)).toMatchObject({
      lastError: POLICY_UNREADABLE,
    });
  });

  it('keeps failing while the rules cannot be read, after a failed tightening erased the applied hash', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    // The owner tightens; removing the rule fails, which forgets the applied hash...
    s.ws.projectPolicy.put(s.projectId, policyOf());
    s.sbx.fail.policyRemove = 'timeout';
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('failed');
    expect(s.ws.projectPolicyApply.get(s.projectId)?.appliedSha256).toBeNull();
    // ...and the next attempts cannot read the rules either: still not a go.
    delete s.sbx.fail.policyRemove;
    s.sbx.fail.policyLs = 'timeout';
    for (let i = 0; i < 3; i++) {
      expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
        kind: 'failed',
        sentence: POLICY_UNREADABLE,
      });
    }
    // The stale rule is still there, and still tracked, until an apply succeeds.
    expect(s.allowed()).toEqual(['a.example.org']);
    delete s.sbx.fail.policyLs;
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.allowed()).toEqual([]);
  });

  it('fails, with the internal sentence, when something unexpected throws, and never throws itself', async () => {
    const s = setupEnforcer();
    s.sbx.explode.policyAllow = true;
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    expect(outcome).toEqual({ kind: 'failed', sentence: POLICY_INTERNAL });
  });

  it('still answers failed when even recording the failure throws', async () => {
    const s = setupEnforcer();
    const unwritable = createPolicyEnforcer({
      vms: s.ws.projectVm,
      policies: s.ws.projectPolicy,
      applyState: {
        ...s.ws.projectPolicyApply,
        setFailed: () => {
          throw new Error('database is locked');
        },
      },
      sbx: s.sbx,
      logger: { log: () => undefined },
    });
    s.sbx.explode.policyLs = true;
    expect(await unwritable.apply(s.projectId, s.ops)).toEqual({
      kind: 'failed',
      sentence: POLICY_INTERNAL,
    });
  });

  it('fails when something unexpected throws before the global policy was classified', async () => {
    const s = setupEnforcer();
    s.sbx.explode.policyLs = true;
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
      kind: 'failed',
      sentence: POLICY_INTERNAL,
    });
  });

  it('fails, adding nothing, for a global policy of a shape it does not know', async () => {
    const s = setupEnforcer();
    const [fs, deny] = DENY_ALL_RULES;
    if (fs === undefined || deny === undefined) throw new Error('fixture');
    for (const rules of [
      [],
      [fs],
      [fs, { ...deny, resources: ['example.com'] }],
      [fs, { ...deny, scope: 'sandbox:somewhere' }],
    ]) {
      s.sbx.globalRules = rules.map((r) => ({ ...r }));
      expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
        kind: 'failed',
        sentence: POLICY_UNREADABLE,
      });
    }
    expect(s.changes()).toEqual([]);
    // Not claimed to be unenforced either.
    expect(s.ws.projectPolicyApply.get(s.projectId)?.lastError).toBe(POLICY_UNREADABLE);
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

describe('policy enforcer: enforcement history', () => {
  it('records that the project was enforced, keeps it through a failure, and drops it for a positive "not deny-all"', async () => {
    const s = setupEnforcer();
    const apply = s.ws.projectPolicyApply;
    expect(apply.get(s.projectId)?.enforcedSince ?? null).toBeNull();
    await s.enforcer.apply(s.projectId, s.ops);
    const since = apply.get(s.projectId)?.enforcedSince;
    expect(since).toBeTruthy();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    s.sbx.fail.policyAllow = 'exit';
    await s.enforcer.apply(s.projectId, s.ops);
    s.sbx.fail.policyLs = 'timeout';
    await s.enforcer.apply(s.projectId, s.ops);
    expect(apply.get(s.projectId)).toMatchObject({ appliedSha256: null, enforcedSince: since });
    delete s.sbx.fail.policyLs;
    s.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
      kind: 'unenforced',
      sha256: s.ws.projectPolicy.get(s.projectId)?.sha256,
    });
    expect(apply.get(s.projectId)).toBeUndefined();
  });

  it('does not record it when the global policy was never seen to be deny-all', async () => {
    const s = setupEnforcer();
    s.sbx.fail.policyLs = 'exit';
    await s.enforcer.apply(s.projectId, s.ops);
    expect(s.ws.projectPolicyApply.get(s.projectId)?.enforcedSince).toBeNull();
  });
});

describe('policy enforcer: the rule journal', () => {
  const journal = (s: ReturnType<typeof setupEnforcer>) =>
    s.ws.projectPolicyApply.listPending(s.projectId).map((r) => r.resource);
  const sandboxRule = (name: string, id: string, host: string) => ({
    id,
    name: null,
    scope: `sandbox:${name}`,
    decision: 'allow' as const,
    resourceType: 'network',
    status: 'active',
    editable: true,
    resources: [host],
  });
  const tracked = (s: ReturnType<typeof setupEnforcer>) =>
    s.ws.projectPolicyApply.listRules(s.projectId).map((r) => r.resource);

  it('writes the journal row before sbx is asked, and clears it when the rule is tracked', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    let seen: string[] = [];
    const ops = {
      ...s.ops,
      allow: (name: string, host: string) => {
        seen = journal(s);
        return s.ops.allow(name, host);
      },
    };
    expect((await s.enforcer.apply(s.projectId, ops)).kind).toBe('applied');
    expect(seen).toEqual(['a.example.org']);
    expect(journal(s)).toEqual([]);
    expect(tracked(s)).toEqual(['a.example.org']);
  });

  it('a rule made whose answer never came is adopted by the next apply, and a tightening removes it', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    s.sbx.failAfterAddHost.set('a.example.org', 'timeout');
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('failed');
    // The rule exists on the VM; the app never saw its id; the journal remembers.
    expect(s.allowed()).toEqual(['a.example.org']);
    expect(tracked(s)).toEqual([]);
    expect(journal(s)).toEqual(['a.example.org']);
    expect(s.ws.projectPolicyApply.get(s.projectId)?.appliedSha256).toBeNull();

    s.sbx.failAfterAddHost.clear();
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(tracked(s)).toEqual(['a.example.org']);
    expect(journal(s)).toEqual([]);
    // No second rule was made for it.
    expect(s.changes().filter((c) => c.startsWith('policy-allow'))).toHaveLength(1);

    // The rule is the app's now: tightening removes it.
    s.ws.projectPolicy.put(s.projectId, policyOf());
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.allowed()).toEqual([]);
  });

  it('a row whose rule cannot be found is not guessed at: failed, nothing removed, and a later save clears it', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    s.sbx.failAllowHost.set('a.example.org', 'timeout');
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('failed');
    expect(journal(s)).toEqual(['a.example.org']);
    expect(s.allowed()).toEqual([]);
    s.sbx.failAllowHost.clear();
    // Nothing proves that the rule was never made: the apply fails and changes nothing.
    const again = await s.enforcer.apply(s.projectId, s.ops);
    expect(again).toEqual({ kind: 'failed', sentence: POLICY_AMBIGUOUS });
    expect(s.ws.projectPolicyApply.get(s.projectId)).toMatchObject({
      appliedSha256: null,
      lastError: POLICY_AMBIGUOUS.slice(0, 500),
    });
    expect(journal(s)).toEqual(['a.example.org']);
    expect(s.changes().filter((c) => c.startsWith('policy-allow'))).toHaveLength(1);
    expect(await s.enforcer.apply(s.projectId, s.ops)).toMatchObject({ kind: 'failed' });
    // The owner saves the policy again, after the failure was seen: the row is dropped and applied.
    await later();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.allowed()).toEqual(['a.example.org']);
    expect(journal(s)).toEqual([]);
  });

  it('a save that came before the failure was seen does not clear the row', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    s.sbx.failAllowHost.set('a.example.org', 'timeout');
    await s.enforcer.apply(s.projectId, s.ops);
    s.sbx.failAllowHost.clear();
    await later();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    await later();
    // First recovery after the save: the row is marked now, so that save does not count.
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('failed');
    expect(journal(s)).toEqual(['a.example.org']);
  });

  it('records the ids of the VM’s rules for the host before it asks sbx', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org', 'b.example.org'));
    s.sbx.sandboxRules.set(s.name, [sandboxRule(s.name, 'owner-rule', 'a.example.org')]);
    const seen = new Map<string, string[]>();
    const ops = {
      ...s.ops,
      allow: (name: string, host: string) => {
        for (const row of s.ws.projectPolicyApply.listPending(s.projectId)) {
          seen.set(row.resource, row.existingRuleIds);
        }
        return s.ops.allow(name, host);
      },
    };
    expect((await s.enforcer.apply(s.projectId, ops)).kind).toBe('applied');
    expect(seen.get('a.example.org')).toEqual(['owner-rule']);
    expect(seen.get('b.example.org')).toEqual([]);
  });

  it('never adopts a rule that was on the VM before the app asked, even when the row is left', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf());
    s.sbx.sandboxRules.set(s.name, [sandboxRule(s.name, 'owner-rule', 'a.example.org')]);
    s.ws.projectPolicyApply.addPending(s.projectId, 'a.example.org', ['owner-rule']);
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    expect(outcome).toEqual({ kind: 'failed', sentence: POLICY_AMBIGUOUS });
    expect(tracked(s)).toEqual([]);
    expect(s.changes()).toEqual([]);
    expect(s.allowed()).toEqual(['a.example.org']);
  });

  it('with two new rules for the host nothing proves which is the app’s: none is adopted or removed', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf());
    s.sbx.sandboxRules.set(s.name, [
      sandboxRule(s.name, 'new-1', 'a.example.org'),
      sandboxRule(s.name, 'new-2', 'a.example.org'),
    ]);
    s.ws.projectPolicyApply.addPending(s.projectId, 'a.example.org', []);
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('failed');
    expect(tracked(s)).toEqual([]);
    expect(s.changes()).toEqual([]);
    expect(s.allowed()).toEqual(['a.example.org', 'a.example.org']);
  });

  it('one row that is clear is adopted while another that is not is left', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf());
    s.sbx.sandboxRules.set(s.name, [sandboxRule(s.name, 'mine', 'a.example.org')]);
    s.ws.projectPolicyApply.addPending(s.projectId, 'a.example.org', []);
    s.ws.projectPolicyApply.addPending(s.projectId, 'b.example.org', []);
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('failed');
    expect(tracked(s)).toEqual(['a.example.org']);
    expect(journal(s)).toEqual(['b.example.org']);
    // Not removed yet: stale rules are only touched once the journal is clear.
    expect(s.changes()).toEqual([]);
  });

  it('an answer "covered" never adopts: two rules that appear for the host are neither adopted nor deleted', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    // Codex's case: sbx answers "covered" while two matching rules show up behind it.
    const ops = {
      ...s.ops,
      allow: () => {
        s.sbx.sandboxRules.set(s.name, [
          sandboxRule(s.name, 'new-1', 'a.example.org'),
          sandboxRule(s.name, 'new-2', 'a.example.org'),
        ]);
        return Promise.resolve({ ok: true as const, value: { kind: 'covered' as const } });
      },
    };
    expect(await s.enforcer.apply(s.projectId, ops)).toEqual({
      kind: 'failed',
      sentence: POLICY_AMBIGUOUS,
    });
    expect(tracked(s)).toEqual([]);
    expect(journal(s)).toEqual(['a.example.org']);
    // Later applies delete nothing either, also after the owner's save releases the row.
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('failed');
    await later();
    s.ws.projectPolicy.put(s.projectId, policyOf());
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(s.changes()).toEqual([]);
    expect(s.allowed()).toEqual(['a.example.org', 'a.example.org']);
  });

  it('an answer "covered" with a single rule that appeared behind it is not adopted either', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    const ops = {
      ...s.ops,
      allow: async (name: string, host: string) => {
        await s.sbx.policyAllow(name, host);
        return { ok: true as const, value: { kind: 'covered' as const } };
      },
    };
    expect((await s.enforcer.apply(s.projectId, ops)).kind).toBe('failed');
    expect(tracked(s)).toEqual([]);
    s.ws.projectPolicy.put(s.projectId, policyOf());
    await s.enforcer.apply(s.projectId, s.ops);
    expect(s.changes().filter((c) => c.startsWith('policy-rm'))).toEqual([]);
  });

  it('a host covered by a rule that was already there is covered, not owned: applied, never deleted', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    s.sbx.sandboxRules.set(s.name, [sandboxRule(s.name, 'owner-rule', 'a.example.org')]);
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(tracked(s)).toEqual([]);
    expect(journal(s)).toEqual([]);
    s.ws.projectPolicy.put(s.projectId, policyOf());
    await s.enforcer.apply(s.projectId, s.ops);
    expect(s.changes().filter((c) => c.startsWith('policy-rm'))).toEqual([]);
    expect(s.allowed()).toEqual(['a.example.org']);
  });

  it('never adopts the owner’s own rule for a host: it was there before the apply and is not in the journal', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    s.sbx.sandboxRules.set(s.name, [
      {
        id: 'owner-rule',
        name: null,
        scope: `sandbox:${s.name}`,
        decision: 'allow',
        resourceType: 'network',
        status: 'active',
        editable: true,
        resources: ['a.example.org'],
      },
    ]);
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    expect(tracked(s)).toEqual([]);
    s.ws.projectPolicy.put(s.projectId, policyOf());
    await s.enforcer.apply(s.projectId, s.ops);
    expect(s.allowed()).toEqual(['a.example.org']);
  });

  it('adopts an untracked rule only when it matches a journal row', async () => {
    const s = setupEnforcer();
    const own = (id: string, host: string) => ({
      id,
      name: null,
      scope: `sandbox:${s.name}`,
      decision: 'allow' as const,
      resourceType: 'network',
      status: 'active',
      editable: true,
      resources: [host],
    });
    s.sbx.sandboxRules.set(s.name, [
      own('journalled', 'a.example.org'),
      own('other', 'b.example.org'),
    ]);
    s.ws.projectPolicyApply.addPending(s.projectId, 'a.example.org', []);
    s.ws.projectPolicy.put(s.projectId, policyOf());
    expect((await s.enforcer.apply(s.projectId, s.ops)).kind).toBe('applied');
    // The journalled one was adopted and, not in the policy, removed; the other is the owner's.
    expect(s.allowed()).toEqual(['b.example.org']);
    expect(s.sbx.calls).toContain(`policy-rm ${s.name} journalled`);
    expect(s.sbx.calls.some((c) => c.includes('policy-rm') && c.includes('other'))).toBe(false);
  });

  it('is not applied while a journal row is unresolved: the answer "covered" and the rules cannot be read again', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    // The first list is the apply's own; the second is the re-read after "covered".
    s.sbx.coveredHosts.add('a.example.org');
    s.sbx.failLsCalls.add(2);
    expect(await s.enforcer.apply(s.projectId, s.ops)).toEqual({
      kind: 'failed',
      sentence: POLICY_UNREADABLE,
    });
    expect(journal(s)).toEqual(['a.example.org']);
    expect(s.ws.projectPolicyApply.get(s.projectId)?.appliedSha256).toBeNull();
  });

  it('is not applied when a journal row is left at the end', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    const stuck = createPolicyEnforcer({
      vms: s.ws.projectVm,
      policies: s.ws.projectPolicy,
      applyState: { ...s.ws.projectPolicyApply, removePending: () => false },
      sbx: s.sbx,
      logger: { log: () => undefined },
    });
    expect(await stuck.apply(s.projectId, s.ops)).toEqual({
      kind: 'failed',
      sentence: `${POLICY_FAILED_PREFIX}A network rule could not be confirmed.`,
    });
    expect(s.ws.projectPolicyApply.get(s.projectId)?.appliedSha256).toBeNull();
  });
});

describe('policy enforcer: whether a prepared launch may still start', () => {
  const A = 'a'.repeat(64);

  it('applied: only while the saved policy is the applied one and nothing failed since', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    if (outcome.kind !== 'applied') throw new Error('not applied');
    const binding = { kind: 'applied' as const, sha256: outcome.sha256 };
    expect(await s.enforcer.holds(s.projectId, binding)).toBe(true);
    // The same policy saved again: still the same.
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    expect(await s.enforcer.holds(s.projectId, binding)).toBe(true);
    // Another policy saved: the launch was prepared under the old one.
    s.ws.projectPolicy.put(s.projectId, policyOf());
    expect(await s.enforcer.holds(s.projectId, binding)).toBe(false);
  });

  it('applied: not after an apply failed, even for the policy that was saved', async () => {
    const s = setupEnforcer();
    const first = await s.enforcer.apply(s.projectId, s.ops);
    if (first.kind !== 'applied') throw new Error('not applied');
    const binding = { kind: 'applied' as const, sha256: first.sha256 };
    s.sbx.fail.policyLs = 'timeout';
    await s.enforcer.apply(s.projectId, s.ops);
    expect(await s.enforcer.holds(s.projectId, binding)).toBe(false);
  });

  it('applied: not for a hash that was never applied, and not for a project nothing was applied to', async () => {
    const s = setupEnforcer();
    expect(await s.enforcer.holds(s.projectId, { kind: 'applied', sha256: A })).toBe(false);
    await s.enforcer.apply(s.projectId, s.ops);
    expect(await s.enforcer.holds(s.projectId, { kind: 'applied', sha256: A })).toBe(false);
  });

  it('applied: not while an apply has only begun (enforced, nothing applied yet)', async () => {
    const s = setupEnforcer();
    const saved = policyOf('a.example.org');
    s.ws.projectPolicy.put(s.projectId, saved);
    s.ws.projectPolicyApply.markEnforced(s.projectId);
    const sha = s.ws.projectPolicy.get(s.projectId)?.sha256;
    if (sha === undefined) throw new Error('not saved');
    expect(await s.enforcer.holds(s.projectId, { kind: 'applied', sha256: sha })).toBe(false);
  });

  const unenforcedBinding = (s: ReturnType<typeof setupEnforcer>) => ({
    kind: 'unenforced' as const,
    sha256: s.ws.projectPolicy.get(s.projectId)?.sha256 ?? policySha256(DEFAULT_PROJECT_POLICY),
  });

  it('unenforced: only while the global policy is still positively not deny-all', async () => {
    const s = setupEnforcer();
    const binding = unenforcedBinding(s);
    s.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('holds');
    s.sbx.globalRules = DENY_ALL_RULES.map((r) => ({ ...r }));
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('changed');
    s.sbx.globalRules = [];
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('unverified');
    s.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    s.sbx.fail.policyLs = 'timeout';
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('unverified');
    expect(await s.enforcer.holds(s.projectId, binding)).toBe(false);
  });

  it('unenforced: bound to the saved policy: another save refuses the launch', async () => {
    const s = setupEnforcer();
    s.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    if (outcome.kind !== 'unenforced') throw new Error('not unenforced');
    expect(outcome.sha256).toBe(policySha256(DEFAULT_PROJECT_POLICY));
    const binding = { kind: 'unenforced' as const, sha256: outcome.sha256 };
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('holds');
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('changed');
  });

  it('applied: reads the global policy again: a global allow added since refuses, an unreadable one is "unverified"', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    if (outcome.kind !== 'applied') throw new Error('not applied');
    const binding = { kind: 'applied' as const, sha256: outcome.sha256 };
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('holds');
    s.sbx.fail.policyLs = 'timeout';
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('unverified');
    delete s.sbx.fail.policyLs;
    s.sbx.globalRules = [];
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('unverified');
    s.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('changed');
    s.sbx.globalRules = DENY_ALL_RULES.map((r) => ({ ...r }));
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('holds');
  });

  it('applied: a rule this added that is gone from the VM, or changed, refuses the launch', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    if (outcome.kind !== 'applied') throw new Error('not applied');
    const binding = { kind: 'applied' as const, sha256: outcome.sha256 };
    const rules = s.sbx.sandboxRules.get(s.name) ?? [];
    s.sbx.sandboxRules.set(s.name, []);
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('changed');
    s.sbx.sandboxRules.set(
      s.name,
      rules.map((r) => ({ ...r, resources: ['other.example.org'] })),
    );
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('changed');
    s.sbx.sandboxRules.set(s.name, rules);
    expect(await s.enforcer.verify(s.projectId, binding)).toBe('holds');
  });

  it('a policy saved while sbx is being read refuses the launch, for both bindings', async () => {
    const s = setupEnforcer();
    s.ws.projectPolicy.put(s.projectId, policyOf('a.example.org'));
    const outcome = await s.enforcer.apply(s.projectId, s.ops);
    if (outcome.kind !== 'applied') throw new Error('not applied');
    const applied = { kind: 'applied' as const, sha256: outcome.sha256 };
    const release = s.sbx.hold('policyLs');
    const pending = s.enforcer.verify(s.projectId, applied);
    await later();
    s.ws.projectPolicy.put(s.projectId, policyOf());
    release();
    expect(await pending).toBe('changed');

    const s2 = setupEnforcer();
    s2.sbx.globalRules = BALANCED_RULES.map((r) => ({ ...r }));
    const bound = unenforcedBinding(s2);
    const release2 = s2.sbx.hold('policyLs');
    const pending2 = s2.enforcer.verify(s2.projectId, bound);
    await later();
    s2.ws.projectPolicy.put(s2.projectId, policyOf('b.example.org'));
    release2();
    expect(await pending2).toBe('changed');
  });

  it('is false, and does not throw, when it cannot tell', async () => {
    const s = setupEnforcer();
    s.sbx.explode.policyLs = true;
    expect(await s.enforcer.verify(s.projectId, unenforcedBinding(s))).toBe('unverified');
    expect(await s.enforcer.holds(s.projectId, unenforcedBinding(s))).toBe(false);
    const broken = createPolicyEnforcer({
      vms: s.ws.projectVm,
      policies: {
        get: () => {
          throw new Error('boom');
        },
      },
      applyState: s.ws.projectPolicyApply,
      sbx: s.sbx,
      logger: { log: () => undefined },
    });
    expect(await broken.holds(s.projectId, { kind: 'applied', sha256: A })).toBe(false);
    expect(await broken.verify(s.projectId, { kind: 'applied', sha256: A })).toBe('unverified');
  });
});
