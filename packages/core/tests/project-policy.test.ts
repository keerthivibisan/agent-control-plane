import { describe, expect, it } from 'vitest';
import {
  canonicalPolicyJson,
  DEFAULT_PROJECT_POLICY,
  EgressHostSchema,
  MAX_EGRESS_HOSTS,
  PolicyApplyStateSchema,
  policyOnlyTightens,
  ProjectPolicyV1Schema,
  type ProjectPolicy,
} from '../src/index.js';
import {
  PolicyChangedDtoSchema,
  ProjectPolicyDtoSchema,
  PutProjectPolicyRequestSchema,
} from '../src/api/index.js';

const policy = (allowHosts: string[]): ProjectPolicy => ({ version: 1, egress: { allowHosts } });

describe('egress hosts (ADR-0043 §7)', () => {
  it.each([
    'registry.npmjs.org',
    'registry.npmjs.org:443',
    '*.github.com',
    '**.githubusercontent.com:443',
    'a-b.example.co.uk:8080',
  ])('accepts %s', (host) => {
    expect(EgressHostSchema.safeParse(host).success).toBe(true);
  });

  it('normalises case and spaces', () => {
    expect(EgressHostSchema.parse('  Registry.NPMJS.org ')).toBe('registry.npmjs.org');
  });

  it.each([
    '',
    '*',
    '**',
    '*.com',
    'localhost',
    'https://github.com',
    'github.com/path',
    'user@github.com',
    '10.0.0.1',
    '10.0.0.1:443',
    'github.com:0',
    'github.com:70000',
    '-bad.example.com',
    'bad-.example.com',
    'git*hub.com',
    'github.com:443:1',
    'host.docker.internal:7420'.replace('host.docker.internal', 'host..internal'),
    '[::1]:443',
    'a'.repeat(64) + '.com',
  ])('refuses %j', (host) => {
    expect(EgressHostSchema.safeParse(host).success).toBe(false);
  });
});

describe('the project policy', () => {
  it('the default is valid and opens only registries and GitHub', () => {
    const parsed = ProjectPolicyV1Schema.parse(DEFAULT_PROJECT_POLICY);
    expect(parsed.egress.allowHosts.every((h) => h.endsWith(':443'))).toBe(true);
    expect(parsed.egress.allowHosts).toContain('registry.npmjs.org:443');
  });

  it('refuses duplicates, unknown keys, another version and too many hosts', () => {
    expect(ProjectPolicyV1Schema.safeParse(policy(['a.com', 'a.com'])).success).toBe(false);
    expect(ProjectPolicyV1Schema.safeParse({ ...policy([]), extra: 1 }).success).toBe(false);
    expect(
      ProjectPolicyV1Schema.safeParse({ version: 2, egress: { allowHosts: [] } }).success,
    ).toBe(false);
    const many = Array.from(
      { length: MAX_EGRESS_HOSTS + 1 },
      (_, i) => `h${String(i)}.example.com`,
    );
    expect(ProjectPolicyV1Schema.safeParse(policy(many)).success).toBe(false);
    expect(ProjectPolicyV1Schema.safeParse(policy(many.slice(1))).success).toBe(true);
  });

  it('an empty allowlist is allowed (nothing but the model and sign-in hosts)', () => {
    expect(ProjectPolicyV1Schema.safeParse(policy([])).success).toBe(true);
  });

  it('the canonical form ignores host order', () => {
    expect(canonicalPolicyJson(policy(['b.com', 'a.com']))).toBe(
      canonicalPolicyJson(policy(['a.com', 'b.com'])),
    );
    expect(canonicalPolicyJson(policy(['a.com']))).toBe(
      '{"version":1,"egress":{"allowHosts":["a.com"]}}',
    );
  });

  it('tightening is a subset of the current hosts', () => {
    const current = policy(['a.com', 'b.com']);
    expect(policyOnlyTightens(current, policy(['a.com']))).toBe(true);
    expect(policyOnlyTightens(current, policy([]))).toBe(true);
    expect(policyOnlyTightens(current, policy(['b.com', 'a.com']))).toBe(true);
    expect(policyOnlyTightens(current, policy(['a.com', 'c.com']))).toBe(false);
    // A wildcard is a new host even when it covers an allowed one.
    expect(policyOnlyTightens(current, policy(['*.a.com']))).toBe(false);
  });

  it('the DTO and the PUT body parse', () => {
    expect(
      ProjectPolicyDtoSchema.safeParse({
        projectId: 'p1',
        policy: DEFAULT_PROJECT_POLICY,
        sha256: 'a'.repeat(64),
        updatedAt: null,
        applied: { state: 'no-vm', lastError: null },
      }).success,
    ).toBe(true);
    const body = { policy: DEFAULT_PROJECT_POLICY, expectedSha256: 'a'.repeat(64) };
    expect(PutProjectPolicyRequestSchema.safeParse(body).success).toBe(true);
    expect(PutProjectPolicyRequestSchema.safeParse({ ...body, x: 1 }).success).toBe(false);
  });

  it('the PUT body needs a well-formed expectedSha256', () => {
    const policy = DEFAULT_PROJECT_POLICY;
    for (const expectedSha256 of [undefined, null, '', 'a'.repeat(63), 'A'.repeat(64), 7]) {
      expect(PutProjectPolicyRequestSchema.safeParse({ policy, expectedSha256 }).success).toBe(
        false,
      );
    }
  });

  it('the policy_changed body carries the error and the stored policy', () => {
    const current = {
      projectId: 'p1',
      policy: DEFAULT_PROJECT_POLICY,
      sha256: 'a'.repeat(64),
      updatedAt: null,
      applied: { state: 'no-vm', lastError: null },
    };
    const error = { code: 'policy_changed', message: 'Changed.', requestId: 'r1' };
    expect(PolicyChangedDtoSchema.safeParse({ error, current }).success).toBe(true);
    expect(PolicyChangedDtoSchema.safeParse({ error }).success).toBe(false);
    expect(
      PolicyChangedDtoSchema.safeParse({ error: { ...error, code: 'other' }, current }).success,
    ).toBe(false);
  });

  it('has the unenforced state, and the DTO accepts every state', () => {
    expect(PolicyApplyStateSchema.options).toEqual([
      'applied',
      'pending',
      'failed',
      'no-vm',
      'unenforced',
    ]);
    for (const state of PolicyApplyStateSchema.options) {
      expect(
        ProjectPolicyDtoSchema.safeParse({
          projectId: 'p1',
          policy: DEFAULT_PROJECT_POLICY,
          sha256: 'a'.repeat(64),
          updatedAt: null,
          applied: { state, lastError: null },
        }).success,
        state,
      ).toBe(true);
    }
    expect(
      ProjectPolicyDtoSchema.safeParse({
        projectId: 'p1',
        policy: DEFAULT_PROJECT_POLICY,
        sha256: 'a'.repeat(64),
        updatedAt: null,
        applied: { state: 'enforced', lastError: null },
      }).success,
    ).toBe(false);
  });
});
