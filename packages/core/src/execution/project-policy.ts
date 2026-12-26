import { z } from 'zod';

/**
 * The project's versioned policy (ADR-0043 §7, proposed). Version 1 holds only the egress
 * allowlist of the project's VM; the approval ceiling, commands, caps and required checks stay in
 * their current settings until a later version moves them here. The policy lives in host SQLite,
 * never in the project folder. Pure contracts: the server hashes the canonical form and stores it.
 * It adds the egress rules to the VM through `sbx policy` only while the machine's global `sbx`
 * network policy is deny-all (which the owner sets); under any other global policy the saved
 * allowlist is not enforced, and the apply state says `unenforced`.
 */

/**
 * One allowed destination, in the form `sbx policy` takes: a host name with an optional `*.` or
 * `**.` prefix (one level, or any depth) and an optional `:port`. No scheme, path, user, IP
 * address or bare wildcard: the VM's egress is denied by default and opened one host at a time.
 */
export const EGRESS_HOST =
  /^(\*\*?\.)?(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+(:\d{1,5})?$/;

export const MAX_EGRESS_HOSTS = 100;

export const EgressHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(260)
  .regex(
    EGRESS_HOST,
    'Use a host name such as registry.npmjs.org or *.github.com, optionally with :port.',
  )
  .refine((h) => !/^[\d.]+(:\d+)?$/.test(h), 'Use a host name, not an IP address.')
  .refine((h) => {
    const port = h.split(':')[1];
    return port === undefined || (Number(port) >= 1 && Number(port) <= 65_535);
  }, 'The port must be between 1 and 65535.');

export const ProjectPolicyV1Schema = z
  .object({
    version: z.literal(1),
    egress: z
      .object({
        /** Hosts the VM may reach besides the model and sign-in hosts `sbx` needs for Claude. */
        allowHosts: z
          .array(EgressHostSchema)
          .max(MAX_EGRESS_HOSTS)
          .refine((hosts) => new Set(hosts).size === hosts.length, 'Each host may appear once.'),
      })
      .strict(),
  })
  .strict();
export type ProjectPolicy = z.infer<typeof ProjectPolicyV1Schema>;

/** The policy of a project nobody has edited: package registries and GitHub, nothing else. */
export const DEFAULT_PROJECT_POLICY: ProjectPolicy = {
  version: 1,
  egress: {
    allowHosts: [
      'registry.npmjs.org:443',
      'pypi.org:443',
      'files.pythonhosted.org:443',
      'github.com:443',
      'codeload.github.com:443',
      'objects.githubusercontent.com:443',
    ],
  },
};

/**
 * The canonical text the server hashes (SHA-256) and stores: keys in a fixed order, hosts sorted.
 * Two policies that allow the same hosts have the same hash.
 */
export function canonicalPolicyJson(policy: ProjectPolicy): string {
  return JSON.stringify({
    version: policy.version,
    egress: { allowHosts: [...policy.egress.allowHosts].sort() },
  });
}

/**
 * Whether `next` only tightens `current` (ADR-0043 §7: a change while a run is active can only
 * tighten). For egress that means every host `next` allows is already allowed by `current`.
 */
export function policyOnlyTightens(current: ProjectPolicy, next: ProjectPolicy): boolean {
  const allowed = new Set(current.egress.allowHosts);
  return next.egress.allowHosts.every((h) => allowed.has(h));
}

/** How the stored policy stands against the project's VM. */
export const PolicyApplyStateSchema = z.enum([
  /** The VM's `sbx` rules match the stored policy (the global policy is deny-all). */
  'applied',
  /**
   * Saved, and not applied yet. With a deny-all global policy the VM gets it when it is created
   * or started, before an agent starts, and after each save.
   */
  'pending',
  /**
   * The last attempt to apply it failed, or the machine's `sbx` policy could not be read or
   * recognised (`lastError` says why). It blocks an agent start: only `applied` and a positively
   * found `unenforced` let one start.
   */
  'failed',
  /** The project has no VM; the policy applies when one is created. */
  'no-vm',
  /**
   * The machine's global `sbx` network policy positively has a network allow, so it is not
   * deny-all and a rule for one sandbox cannot restrict the VM to this allowlist (a sandbox rule
   * can only narrow the global policy, never widen it). The policy is saved and not enforced; this
   * is the one state besides `applied` that lets an agent start, and the owner is warned.
   */
  'unenforced',
]);
export type PolicyApplyState = z.infer<typeof PolicyApplyStateSchema>;
