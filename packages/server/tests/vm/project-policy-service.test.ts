import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_POLICY } from '@acp/core';
import { ProjectPolicyDtoSchema } from '@acp/core/api';
import { policySha256 } from '@acp/db';
import { POLICY_NOT_ENFORCED } from '../../src/vm/project-policy-service.js';
import { policyOf, setupPolicy, thrown } from './project-policy.fixture.js';

/*
 * ADR-0043 §7 (proposed): the saved policy. It is stored and reported, never applied to a VM:
 * the spike on sbx 0.56.0 showed a sandbox rule cannot widen the global policy (docs/security.md).
 */

describe('project policy service', () => {
  it('answers the default policy, never saved, for a project that has none', () => {
    const s = setupPolicy();
    const dto = s.service.get(s.projectId);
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

  it('is 404 for an unknown project, on get and put', () => {
    const s = setupPolicy();
    expect(thrown(() => s.service.get('nope'))).toMatchObject({ status: 404, code: 'not_found' });
    expect(thrown(() => s.service.put('nope', policyOf()))).toMatchObject({
      status: 404,
      code: 'not_found',
    });
  });

  it('saves a policy, canonical, with its hash and time', () => {
    const s = setupPolicy();
    const saved = s.service.put(s.projectId, policyOf('b.example.org:443', 'a.example.org:443'));
    expect(ProjectPolicyDtoSchema.parse(saved)).toMatchObject({
      policy: policyOf('a.example.org:443', 'b.example.org:443'),
      applied: { state: 'no-vm', lastError: null },
    });
    expect(saved.updatedAt).not.toBeNull();
    expect(saved.sha256).toBe(policySha256(saved.policy));
    expect(s.service.get(s.projectId)).toEqual(saved);
  });

  it('keeps an empty allowlist: it is a policy, not "no policy"', () => {
    const s = setupPolicy();
    const saved = s.service.put(s.projectId, policyOf());
    expect(saved.policy.egress.allowHosts).toEqual([]);
    expect(saved.updatedAt).not.toBeNull();
    expect(s.service.get(s.projectId).policy.egress.allowHosts).toEqual([]);
  });

  it('says plainly that a project with a VM is not enforced, saved or not', () => {
    const s = setupPolicy();
    s.state.hasVm = true;
    const expected = { state: 'failed', lastError: POLICY_NOT_ENFORCED };
    expect(s.service.get(s.projectId).applied).toEqual(expected);
    expect(s.service.put(s.projectId, policyOf('a.example.org')).applied).toEqual(expected);
    // The sentence is in the contract's 500 characters and never claims the policy is applied.
    expect(POLICY_NOT_ENFORCED.length).toBeLessThanOrEqual(500);
    expect(POLICY_NOT_ENFORCED).toMatch(/not applied/);
  });

  it('refuses a widening change while an agent runs, and stores nothing', () => {
    const s = setupPolicy();
    const before = s.service.put(s.projectId, policyOf('a.example.org'));
    s.state.runActive = true;
    const error = thrown(() =>
      s.service.put(s.projectId, policyOf('a.example.org', 'b.example.org')),
    );
    expect(error).toMatchObject({ status: 409, code: 'policy_widening_during_run' });
    expect(s.service.get(s.projectId)).toEqual(before);
    // A project that never saved a policy is widened against the default.
    const fresh = setupPolicy();
    fresh.state.runActive = true;
    expect(
      thrown(() => fresh.service.put(fresh.projectId, policyOf('new.example.org'))),
    ).toMatchObject({ code: 'policy_widening_during_run' });
    expect(fresh.ws.projectPolicy.get(fresh.projectId)).toBeUndefined();
  });

  it('lets a tightening or identical change through while an agent runs', () => {
    const s = setupPolicy();
    s.service.put(s.projectId, policyOf('a.example.org', 'b.example.org'));
    s.state.runActive = true;
    expect(s.service.put(s.projectId, policyOf('a.example.org')).policy).toEqual(
      policyOf('a.example.org'),
    );
    expect(s.service.put(s.projectId, policyOf('a.example.org')).policy).toEqual(
      policyOf('a.example.org'),
    );
    expect(s.service.put(s.projectId, policyOf()).policy).toEqual(policyOf());
    // Swapping one host for another widens: the new host was not allowed.
    s.state.runActive = false;
    s.service.put(s.projectId, policyOf('a.example.org'));
    s.state.runActive = true;
    expect(thrown(() => s.service.put(s.projectId, policyOf('c.example.org')))).toMatchObject({
      code: 'policy_widening_during_run',
    });
  });

  it('allows a widening change when no agent runs', () => {
    const s = setupPolicy();
    s.service.put(s.projectId, policyOf('a.example.org'));
    expect(s.service.put(s.projectId, policyOf('a.example.org', 'b.example.org')).policy).toEqual(
      policyOf('a.example.org', 'b.example.org'),
    );
  });
});
