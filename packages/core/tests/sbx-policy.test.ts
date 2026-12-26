import { describe, expect, it } from 'vitest';
import {
  isGlobalDenyAll,
  sbxGlobalMode,
  parseSbxAllowOutput,
  parseSbxPolicyRules,
  ProjectVmArgvError,
  sbxPolicyAllowArgv,
  sbxPolicyListArgv,
  sbxPolicyRemoveArgv,
  sbxSandboxScope,
  type SbxPolicyRule,
} from '../src/index.js';

/* ADR-0043 §6/§7 (proposed): the `sbx policy` argument arrays and parsers. Synthetic data only. */

const VM = 'acp-p-web';
const UUID = '7af915ab-2282-4e26-9f45-c80c082c540f';

function rule(over: Partial<SbxPolicyRule>): SbxPolicyRule {
  return {
    id: 'r1',
    name: null,
    scope: 'global',
    decision: 'allow',
    resourceType: 'network',
    status: 'active',
    editable: true,
    resources: ['example.com:443'],
    ...over,
  };
}

describe('sbx policy argument arrays', () => {
  it('lists the global rules, or a VM’s', () => {
    expect(sbxPolicyListArgv()).toEqual(['--no-input', 'policy', 'ls', '--json']);
    expect(sbxPolicyListArgv(VM)).toEqual(['--no-input', 'policy', 'ls', VM, '--json']);
  });

  it('allows one host for one sandbox, TCP only, the host lowercased', () => {
    expect(sbxPolicyAllowArgv(VM, 'Registry.NPMJS.org:443')).toEqual([
      '--no-input',
      'policy',
      'allow',
      'network',
      '--sandbox',
      VM,
      '--protocol',
      'tcp',
      'registry.npmjs.org:443',
    ]);
    // The schema trims, so the argument never carries the whitespace.
    expect(sbxPolicyAllowArgv(VM, ' a.example.org\n').at(-1)).toBe('a.example.org');
    expect(sbxPolicyAllowArgv(VM, '**.githubusercontent.com')).toContain(
      '**.githubusercontent.com',
    );
  });

  it('removes one rule of one sandbox by id', () => {
    expect(sbxPolicyRemoveArgv(VM, UUID)).toEqual([
      '--no-input',
      'policy',
      'rm',
      'network',
      '--force',
      '--sandbox',
      VM,
      '--id',
      UUID,
    ]);
  });

  it('refuses a host that is not an allowlist host, before anything is built', () => {
    const hostile = [
      '--help',
      '-x.example.org',
      '**',
      '*',
      '203.0.113.7',
      '[::1]:443',
      'a.example.org,b.example.org',
      'a.example.org b',
      'a.example.org;rm -rf /',
      '$(id).example.org',
      'https://a.example.org',
      'a.example.org/path',
      'a.example.org:0',
      'a.example.org:70000',
      'a.example.org\nb.example.org',
      '',
      'localhost',
    ];
    for (const host of hostile) {
      expect(() => sbxPolicyAllowArgv(VM, host), JSON.stringify(host)).toThrow(ProjectVmArgvError);
    }
  });

  it('refuses a sandbox name that is not an ACP project VM, in every builder', () => {
    for (const name of ['default', 'acp-p-', 'ACP-P-X', '--all', 'acp-p-a b', 'my-sandbox', '']) {
      expect(() => sbxPolicyListArgv(name), name).toThrow(ProjectVmArgvError);
      expect(() => sbxPolicyAllowArgv(name, 'a.example.org'), name).toThrow(ProjectVmArgvError);
      expect(() => sbxPolicyRemoveArgv(name, UUID), name).toThrow(ProjectVmArgvError);
    }
  });

  it('refuses a rule id that could be read as a flag or a second value', () => {
    for (const id of ['', '--all', '-1', 'a b', 'a,b', UUID + '\n', 'x'.repeat(101), '../x']) {
      expect(() => sbxPolicyRemoveArgv(VM, id), JSON.stringify(id)).toThrow(ProjectVmArgvError);
    }
  });
});

describe('parseSbxPolicyRules', () => {
  const json = JSON.stringify({
    rules: [
      {
        id: 'default-ai-services',
        name: 'default-ai-services',
        scope: 'global',
        decision: 'allow',
        resource_type: 'network',
        status: 'active',
        editable: true,
        resources: ['api.anthropic.com:443'],
        actions: ['net:connect:tcp'],
        provenance: { created_via: 'default' },
      },
      {
        id: UUID,
        scope: 'sandbox:acp-p-web',
        decision: 'allow',
        resource_type: 'network',
        resources: ['example.com'],
      },
    ],
  });

  it('keeps the fields the app uses and ignores the rest', () => {
    expect(parseSbxPolicyRules(json)).toEqual([
      {
        id: 'default-ai-services',
        name: 'default-ai-services',
        scope: 'global',
        decision: 'allow',
        resourceType: 'network',
        status: 'active',
        editable: true,
        resources: ['api.anthropic.com:443'],
      },
      {
        id: UUID,
        name: null,
        scope: 'sandbox:acp-p-web',
        decision: 'allow',
        resourceType: 'network',
        status: null,
        editable: false,
        resources: ['example.com'],
      },
    ]);
  });

  it('answers null for anything that is not that shape', () => {
    for (const bad of [
      '',
      'not json',
      '[]',
      '{}',
      '{"rules":{}}',
      '{"rules":[{"id":"x"}]}',
      '{"rules":[{"id":"x","scope":"global","decision":"allow","resource_type":"network","resources":"a"}]}',
      '{"rules":[null]}',
    ]) {
      expect(parseSbxPolicyRules(bad), bad).toBeNull();
    }
    expect(parseSbxPolicyRules('{"rules":[]}')).toEqual([]);
  });

  it('names a sandbox scope', () => {
    expect(sbxSandboxScope(VM)).toBe('sandbox:acp-p-web');
  });
});

describe('isGlobalDenyAll', () => {
  const denyAll = rule({
    id: 'default-deny-all',
    decision: 'deny',
    editable: false,
    resources: ['**'],
  });
  const fs = rule({ id: 'fs', resourceType: 'filesystem:read', resources: ['**'] });

  it('is true for a global deny of everything and no global network allow', () => {
    expect(isGlobalDenyAll([denyAll])).toBe(true);
    expect(isGlobalDenyAll([fs, denyAll, fs])).toBe(true);
  });

  it('is false for the balanced preset and for any global network allow', () => {
    expect(isGlobalDenyAll([rule({ id: 'default-ai-services' }), denyAll])).toBe(false);
    expect(isGlobalDenyAll([denyAll, rule({ resources: ['**'] })])).toBe(false);
    expect(isGlobalDenyAll([denyAll, rule({ resourceType: 'network:http' })])).toBe(false);
  });

  it('is false when nothing denies everything', () => {
    expect(isGlobalDenyAll([])).toBe(false);
    expect(isGlobalDenyAll([fs])).toBe(false);
    expect(isGlobalDenyAll([rule({ decision: 'deny', resources: ['ads.example.com:443'] })])).toBe(
      false,
    );
  });

  it('never counts the VM’s own rules: a kit allow does not break it, a sandbox deny does not make it', () => {
    const kit = rule({
      id: 'kit',
      scope: 'sandbox:acp-p-web',
      editable: false,
      resources: ['api.anthropic.com:443'],
    });
    expect(isGlobalDenyAll([denyAll, kit])).toBe(true);
    const sandboxDeny = rule({ scope: 'sandbox:acp-p-web', decision: 'deny', resources: ['**'] });
    expect(isGlobalDenyAll([sandboxDeny, kit])).toBe(false);
  });
});

describe('parseSbxAllowOutput', () => {
  it('reads an added rule and an already covered one', () => {
    expect(
      parseSbxAllowOutput(
        `Added rule ${UUID} to policy local (scope: sandbox:acp-p-web): example.com [tcp]\n`,
      ),
    ).toEqual({ kind: 'added', ruleId: UUID });
    expect(
      parseSbxAllowOutput(
        `Already covered in policy local (scope: sandbox:acp-p-web): example.com [tcp] (by rule "${UUID}")\n`,
      ),
    ).toEqual({ kind: 'covered' });
  });

  it('answers null for anything else', () => {
    for (const bad of [
      '',
      'ok',
      'Removed rule from policy local: id=x',
      'Added rule  to policy x',
    ]) {
      expect(parseSbxAllowOutput(bad), bad).toBeNull();
    }
  });
});

describe('sbxGlobalMode', () => {
  const denyAll = rule({ decision: 'deny', resources: ['**'], scope: 'global' });
  const allow = rule({ id: 'default-ai-services', scope: 'global' });

  it('is other only on positive evidence: a global network allow', () => {
    expect(sbxGlobalMode([allow, denyAll])).toBe('other');
    expect(sbxGlobalMode([allow])).toBe('other');
    expect(sbxGlobalMode([rule({ resourceType: 'network:http', scope: 'global' })])).toBe('other');
  });

  it('is deny-all for a global deny of ** and no allow', () => {
    expect(sbxGlobalMode([denyAll])).toBe('deny-all');
  });

  it('is unknown when no global network rule says either, and when only other scopes or kinds do', () => {
    expect(sbxGlobalMode([])).toBe('unknown');
    expect(
      sbxGlobalMode([rule({ decision: 'deny', resources: ['example.com'], scope: 'global' })]),
    ).toBe('unknown');
    // The VM's own rules and filesystem rules say nothing about the machine's network policy.
    expect(sbxGlobalMode([rule({ scope: 'sandbox:acp-p-x' })])).toBe('unknown');
    expect(sbxGlobalMode([rule({ resourceType: 'filesystem:read', scope: 'global' })])).toBe(
      'unknown',
    );
  });

  it('agrees with isGlobalDenyAll', () => {
    for (const rules of [[], [denyAll], [allow, denyAll], [allow]]) {
      expect(isGlobalDenyAll(rules)).toBe(sbxGlobalMode(rules) === 'deny-all');
    }
  });
});
