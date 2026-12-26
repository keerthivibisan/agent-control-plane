import { z } from 'zod';
import { EgressHostSchema } from './project-policy.js';
import { PROJECT_VM_NAME, ProjectVmArgvError } from './project-vm.js';

/**
 * The `sbx policy` commands the app runs to hold a project VM to its egress allowlist (ADR-0043
 * §6 and §7, proposed), and the parsers of what `sbx` answers. Pure: the server spawns `sbx` with
 * these argument arrays and `shell: false`; a doubtful value throws instead of being quoted.
 *
 * What `sbx` 0.56.0 does (measured, docs/security.md "VM network"): a rule scoped to one sandbox
 * is added on top of the machine's global policy. A sandbox deny beats every allow, and a sandbox
 * allow widens only where nothing denies. So a sandbox can be held to an allowlist only when the
 * global policy is deny-all: `isGlobalDenyAll` is the check, and the app never changes the global
 * policy.
 */

/** A rule id as `sbx` prints it (a UUID; the provisioned and default rules use words). */
export const SBX_RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function checkedVm(name: string): string {
  if (!PROJECT_VM_NAME.test(name)) {
    throw new ProjectVmArgvError('invalid-name', 'Not a project VM name.');
  }
  return name;
}

/** The host as the allowlist allows it, or a throw: every host goes through the schema first. */
function checkedHost(host: string): string {
  const parsed = EgressHostSchema.safeParse(host);
  if (!parsed.success) {
    throw new ProjectVmArgvError('invalid-argv', 'Not an allowed host name.');
  }
  return parsed.data;
}

/** `sbx --no-input policy ls [<vm>] --json`: the global rules, and with a VM its own as well. */
export function sbxPolicyListArgv(name?: string): string[] {
  return ['--no-input', 'policy', 'ls', ...(name === undefined ? [] : [checkedVm(name)]), '--json'];
}

/**
 * `sbx --no-input policy allow network --sandbox <vm> --protocol tcp <host>`: one rule for one
 * host, for this sandbox only. TCP only: the allowlist has no UDP host.
 */
export function sbxPolicyAllowArgv(name: string, host: string): string[] {
  return [
    '--no-input',
    'policy',
    'allow',
    'network',
    '--sandbox',
    checkedVm(name),
    '--protocol',
    'tcp',
    checkedHost(host),
  ];
}

/** `sbx --no-input policy rm network --force --sandbox <vm> --id <rule id>`. */
export function sbxPolicyRemoveArgv(name: string, ruleId: string): string[] {
  if (!SBX_RULE_ID.test(ruleId)) {
    throw new ProjectVmArgvError('invalid-argv', 'Not a rule id.');
  }
  return [
    '--no-input',
    'policy',
    'rm',
    'network',
    '--force',
    '--sandbox',
    checkedVm(name),
    '--id',
    ruleId,
  ];
}

const SbxPolicyRuleEntrySchema = z
  .object({
    id: z.string().min(1).max(200),
    name: z.string().max(300).optional(),
    scope: z.string().min(1).max(300),
    decision: z.string().min(1).max(40),
    resource_type: z.string().min(1).max(60),
    status: z.string().max(40).optional(),
    editable: z.boolean().optional(),
    resources: z.array(z.string().max(300)).max(1000),
  })
  .passthrough();

export interface SbxPolicyRule {
  id: string;
  name: string | null;
  /** `global`, or `sandbox:<name>`. */
  scope: string;
  /** `allow` or `deny`. */
  decision: string;
  /** `network`, `filesystem:read`, ... */
  resourceType: string;
  status: string | null;
  editable: boolean;
  resources: string[];
}

/** The `scope` of the rules that belong to one sandbox. */
export const sbxSandboxScope = (name: string): string => `sandbox:${name}`;

/**
 * Parses `sbx policy ls [<vm>] --json`: `{ rules: [...] }`, the global rules mixed with the VM's
 * own (told apart by `scope`). Null for any other shape, so a changed `sbx` is reported rather
 * than misread.
 */
export function parseSbxPolicyRules(stdout: string): SbxPolicyRule[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = z
    .object({ rules: z.array(SbxPolicyRuleEntrySchema).max(5000) })
    .passthrough()
    .safeParse(raw);
  if (!parsed.success) return null;
  return parsed.data.rules.map((r) => ({
    id: r.id,
    name: r.name ?? null,
    scope: r.scope,
    decision: r.decision,
    resourceType: r.resource_type,
    status: r.status ?? null,
    editable: r.editable ?? false,
    resources: r.resources,
  }));
}

/** What the machine's global network policy is, as far as its rules say (`sbxGlobalMode`). */
export type SbxGlobalMode = 'deny-all' | 'other' | 'unknown';

/**
 * The machine's global network policy, read from the rules only (`scope === "global"`; the VM's
 * own rules, the Claude kit's among them, never count):
 * - `other`: a global allow of some network resource stands (the "balanced" and "allow-all"
 *   presets, a hand-added allow). Positive evidence: a sandbox rule cannot restrict a VM below it.
 * - `deny-all`: a deny of every host (`**`, what `sbx policy init deny-all` leaves) and no allow.
 * - `unknown`: neither (no global network rule says anything). The shape is not one this code
 *   knows, so it is not claimed to be anything: the caller fails closed.
 */
export function sbxGlobalMode(rules: readonly SbxPolicyRule[]): SbxGlobalMode {
  const network = rules.filter((r) => r.scope === 'global' && r.resourceType.startsWith('network'));
  if (network.some((r) => r.decision === 'allow')) return 'other';
  return network.some((r) => r.decision === 'deny' && r.resources.includes('**'))
    ? 'deny-all'
    : 'unknown';
}

/** Whether the machine's global network policy is deny-all (`sbxGlobalMode`). */
export function isGlobalDenyAll(rules: readonly SbxPolicyRule[]): boolean {
  return sbxGlobalMode(rules) === 'deny-all';
}

export type SbxAllowAnswer = { kind: 'added'; ruleId: string } | { kind: 'covered' };

/**
 * Reads what `sbx policy allow network` printed on success: "Added rule <id> to policy …" (a new
 * rule, its id) or "Already covered in policy …" (an existing rule already allows it). Null for
 * anything else.
 */
export function parseSbxAllowOutput(stdout: string): SbxAllowAnswer | null {
  const added = /^Added rule (\S+) to policy /m.exec(stdout)?.[1];
  if (added !== undefined) return SBX_RULE_ID.test(added) ? { kind: 'added', ruleId: added } : null;
  if (/^Already covered in policy /m.test(stdout)) return { kind: 'covered' };
  return null;
}
