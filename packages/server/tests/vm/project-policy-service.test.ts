import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_POLICY } from '@acp/core';
import { ProjectPolicyDtoSchema } from '@acp/core/api';
import { policySha256 } from '@acp/db';
import { POLICY_UNREADABLE } from '../../src/vm/policy-enforcer.js';
import { POLICY_UNENFORCED } from '../../src/vm/project-policy-service.js';
import { policyOf, setupPolicy, thrown } from './project-policy.fixture.js';

/*
 * ADR-0043 §7 (proposed): the saved policy and how it stands against the VM. The state is read
 * from the machine's global sbx policy and from what the last apply left in the database.
 */

const SHA = 'c'.repeat(64);

describe('project policy service', () => {
  it('answers the default policy, never saved, for a project that has none', async () => {
    const s = setupPolicy();
    const dto = await s.service.get(s.projectId);
    expect(ProjectPolicyDtoSchema.parse(dto)).toEqual({
      projectId: s.projectId,
      policy: DEFAULT_PROJECT_POLICY,
      sha256: policySha256(DEFAULT_PROJECT_POLICY),
      updatedAt: null,
      applied: { state: 'no-vm', lastError: null },
    });
    // The default is never written: reading it stores nothing.
    expect(s.ws.projectPolicy.get(s.projectId)).toBeUndefined();
  });

  it('is 404 for an unknown project, on get and put', async () => {
    const s = setupPolicy();
    expect(await thrown(() => s.service.get('nope'))).toMatchObject({
      status: 404,
      code: 'not_found',
    });
    expect(await thrown(() => s.service.put('nope', policyOf()))).toMatchObject({
      status: 404,
      code: 'not_found',
    });
  });

  it('saves a policy, canonical, with its hash and time', async () => {
    const s = setupPolicy();
    const saved = await s.service.put(
      s.projectId,
      policyOf('b.example.org:443', 'a.example.org:443'),
    );
    expect(ProjectPolicyDtoSchema.parse(saved)).toMatchObject({
      policy: policyOf('a.example.org:443', 'b.example.org:443'),
      applied: { state: 'no-vm', lastError: null },
    });
    expect(saved.updatedAt).not.toBeNull();
    expect(saved.sha256).toBe(policySha256(saved.policy));
    expect(await s.service.get(s.projectId)).toEqual(saved);
  });

  it('keeps an empty allowlist: it is a policy, not "no policy"', async () => {
    const s = setupPolicy();
    const saved = await s.service.put(s.projectId, policyOf());
    expect(saved.policy.egress.allowHosts).toEqual([]);
    expect(saved.updatedAt).not.toBeNull();
    expect((await s.service.get(s.projectId)).policy.egress.allowHosts).toEqual([]);
  });

  describe('the state of a project that has a VM', () => {
    it('is unenforced, with the sentence to run, when the global policy is not deny-all', async () => {
      const s = setupPolicy();
      s.state.hasVm = true;
      s.state.mode = 'other';
      // Even with a hash and a failure stored from before: the global policy decides.
      s.ws.projectPolicyApply.setApplied(s.projectId, policySha256(DEFAULT_PROJECT_POLICY));
      const dto = await s.service.get(s.projectId);
      expect(dto.applied).toEqual({ state: 'unenforced', lastError: POLICY_UNENFORCED });
      expect(POLICY_UNENFORCED).toBe(
        "The machine's sbx network policy is not deny-all, so this allowlist cannot be enforced. Run `sbx policy reset` and `sbx policy init deny-all`.",
      );
      expect((await s.service.put(s.projectId, policyOf('a.example.org'))).applied.state).toBe(
        'unenforced',
      );
    });

    it('is applied only when the stored hash is the saved policy’s hash', async () => {
      const s = setupPolicy();
      s.state.hasVm = true;
      expect((await s.service.get(s.projectId)).applied.state).toBe('pending');
      s.ws.projectPolicyApply.setApplied(s.projectId, policySha256(DEFAULT_PROJECT_POLICY));
      expect((await s.service.get(s.projectId)).applied).toEqual({
        state: 'applied',
        lastError: null,
      });
      // The owner saves another policy: until it is applied the old hash does not count.
      s.state.applied.length = 0;
      const saved = await s.service.put(s.projectId, policyOf('a.example.org'));
      expect(saved.applied.state).toBe('pending');
      s.ws.projectPolicyApply.setApplied(s.projectId, saved.sha256);
      expect((await s.service.get(s.projectId)).applied.state).toBe('applied');
      s.ws.projectPolicyApply.setApplied(s.projectId, SHA);
      expect((await s.service.get(s.projectId)).applied.state).toBe('pending');
    });

    it('is failed with the stored sentence after a failed apply', async () => {
      const s = setupPolicy();
      s.state.hasVm = true;
      s.ws.projectPolicyApply.setFailed(
        s.projectId,
        "The project's network policy could not be applied: x.",
      );
      expect((await s.service.get(s.projectId)).applied).toEqual({
        state: 'failed',
        lastError: "The project's network policy could not be applied: x.",
      });
    });

    it('is failed, not unenforced, when the global policy cannot be read', async () => {
      const s = setupPolicy();
      s.state.hasVm = true;
      s.state.mode = 'unknown';
      expect((await s.service.get(s.projectId)).applied).toEqual({
        state: 'failed',
        lastError: POLICY_UNREADABLE,
      });
    });
  });

  it('applies a saved policy to the VM at once, and only for a project that has one', async () => {
    const s = setupPolicy();
    await s.service.put(s.projectId, policyOf('a.example.org'));
    expect(s.state.applied).toEqual([]);
    s.state.hasVm = true;
    await s.service.put(s.projectId, policyOf('a.example.org', 'b.example.org'));
    expect(s.state.applied).toEqual([s.projectId]);
    // A save the owner is refused applies nothing.
    s.state.runActive = true;
    await thrown(() => s.service.put(s.projectId, policyOf('a.example.org', 'c.example.org')));
    expect(s.state.applied).toEqual([s.projectId]);
  });

  it('saves the policy even when the apply throws', async () => {
    const s = setupPolicy();
    s.state.hasVm = true;
    s.state.applyThrows = true;
    const saved = await s.service.put(s.projectId, policyOf('a.example.org'));
    expect(saved.policy).toEqual(policyOf('a.example.org'));
    expect(s.ws.projectPolicy.get(s.projectId)?.sha256).toBe(saved.sha256);
  });

  it('refuses a widening change while an agent runs, and stores nothing', async () => {
    const s = setupPolicy();
    const before = await s.service.put(s.projectId, policyOf('a.example.org'));
    s.state.runActive = true;
    const error = await thrown(() =>
      s.service.put(s.projectId, policyOf('a.example.org', 'b.example.org')),
    );
    expect(error).toMatchObject({ status: 409, code: 'policy_widening_during_run' });
    expect(await s.service.get(s.projectId)).toEqual(before);
    // A project that never saved a policy is widened against the default.
    const fresh = setupPolicy();
    fresh.state.runActive = true;
    expect(
      await thrown(() => fresh.service.put(fresh.projectId, policyOf('new.example.org'))),
    ).toMatchObject({ code: 'policy_widening_during_run' });
    expect(fresh.ws.projectPolicy.get(fresh.projectId)).toBeUndefined();
  });

  it('lets a tightening or identical change through while an agent runs', async () => {
    const s = setupPolicy();
    await s.service.put(s.projectId, policyOf('a.example.org', 'b.example.org'));
    s.state.runActive = true;
    expect((await s.service.put(s.projectId, policyOf('a.example.org'))).policy).toEqual(
      policyOf('a.example.org'),
    );
    expect((await s.service.put(s.projectId, policyOf('a.example.org'))).policy).toEqual(
      policyOf('a.example.org'),
    );
    expect((await s.service.put(s.projectId, policyOf())).policy).toEqual(policyOf());
    // Swapping one host for another widens: the new host was not allowed.
    s.state.runActive = false;
    await s.service.put(s.projectId, policyOf('a.example.org'));
    s.state.runActive = true;
    expect(await thrown(() => s.service.put(s.projectId, policyOf('c.example.org')))).toMatchObject(
      { code: 'policy_widening_during_run' },
    );
  });

  it('allows a widening change when no agent runs', async () => {
    const s = setupPolicy();
    await s.service.put(s.projectId, policyOf('a.example.org'));
    expect(
      (await s.service.put(s.projectId, policyOf('a.example.org', 'b.example.org'))).policy,
    ).toEqual(policyOf('a.example.org', 'b.example.org'));
  });
});
