import {
  DEFAULT_PROJECT_POLICY,
  isGlobalDenyAll,
  sbxSandboxScope,
  type SbxAllowAnswer,
  type SbxPolicyRule,
} from '@acp/core';
import {
  policySha256,
  type ProjectPolicyApplyRepository,
  type ProjectPolicyRepository,
  type ProjectVmRepository,
} from '@acp/db';
import { errorFields, type Logger } from '../logger.js';
import type { SbxClient, SbxFailure, SbxResult } from './types.js';

/**
 * Holds a project's VM to its saved egress allowlist (ADR-0043 §6 and §7, proposed).
 *
 * How, and when it can: a rule scoped to one sandbox is added on top of the machine's global `sbx`
 * policy. A sandbox deny beats every allow, and a sandbox allow widens only where nothing denies,
 * so the VM is held to exactly the allowlist (plus the Claude kit's own rule, which `sbx` puts on
 * every VM and this code never touches) only when the global policy is deny-all. The owner sets
 * that (`sbx policy reset`, `sbx policy init deny-all`); this code never changes the global policy
 * or any sandbox but a project VM. With any other global policy `apply` adds and removes nothing
 * and the answer is `unenforced`.
 *
 * Enforced, `apply` makes the VM's allow rules for the project equal the allowlist: one TCP rule
 * per host, added when missing, and removed when stale. Only rules this code added are removed
 * (their ids are in `project_policy_rule`); the kit's rule, the global rules and anything the
 * owner added by hand are never touched. The caller holds the machine-wide lock of VM switching
 * and passes `ops`, which are bound to it.
 */

/** `ops` are the `sbx policy` calls of one `apply`, made under the machine-wide VM lock. */
export interface PolicyOps {
  /** The global rules and the VM's own (`sbx policy ls <vm> --json`). */
  rules(name: string): Promise<SbxResult<SbxPolicyRule[]>>;
  /** One TCP allow rule for one host, for this VM only. */
  allow(name: string, host: string): Promise<SbxResult<SbxAllowAnswer>>;
  remove(name: string, ruleId: string): Promise<SbxResult<void>>;
}

export type PolicyOutcome =
  /** The project has no VM record. */
  | { kind: 'no-vm' }
  /** The global policy is not deny-all: nothing was changed; the allowlist is not enforced. */
  | { kind: 'unenforced' }
  /** The VM's rules match the policy with this hash. */
  | { kind: 'applied'; sha256: string }
  /**
   * The rules could not be made to match. `sentence` is the app's own text (also stored).
   * `refuse`: the global policy is known to be deny-all, so an agent must not start.
   */
  | { kind: 'failed'; sentence: string; refuse: boolean };

export type GlobalMode = 'deny-all' | 'other' | 'unknown';

export interface PolicyEnforcer {
  /** Makes the VM's rules match the saved policy (the default when none was saved). Never throws. */
  apply(projectId: string, ops: PolicyOps): Promise<PolicyOutcome>;
  /** Reads the machine's global policy (read only, no lock: it changes nothing). */
  mode(): Promise<GlobalMode>;
  /** The VM is gone (its rules went with it): forgets the apply state and the rules this added. */
  forget(projectId: string): void;
}

export const POLICY_FAILED_PREFIX = "The project's network policy could not be applied: ";
export const POLICY_UNREADABLE =
  "The machine's sbx network policy could not be read, so the allowlist could not be applied.";

const FAILURE_TEXT: Record<SbxFailure, string> = {
  'not-installed': 'Docker Sandboxes (sbx) is not installed',
  spawn: 'Docker Sandboxes (sbx) could not be started',
  timeout: 'Docker Sandboxes (sbx) did not answer in time',
  exit: 'Docker Sandboxes (sbx) reported an error',
  'bad-output': 'Docker Sandboxes (sbx) answered in a format this app does not know',
};

export interface PolicyEnforcerDeps {
  vms: Pick<ProjectVmRepository, 'get'>;
  policies: Pick<ProjectPolicyRepository, 'get'>;
  applyState: ProjectPolicyApplyRepository;
  sbx: Pick<SbxClient, 'policyRules'>;
  logger: Logger;
}

export function createPolicyEnforcer(deps: PolicyEnforcerDeps): PolicyEnforcer {
  const { applyState, logger } = deps;

  const sentenceFor = (what: string, failure: SbxFailure): string =>
    `${POLICY_FAILED_PREFIX}${FAILURE_TEXT[failure]} while ${what}.`;

  /** Enforced mode and an attempt that did not finish: stored, and the agent is refused. */
  function failed(projectId: string, sentence: string, refuse = true): PolicyOutcome {
    applyState.setFailed(projectId, sentence.slice(0, 500));
    return { kind: 'failed', sentence, refuse };
  }

  async function apply(projectId: string, ops: PolicyOps): Promise<PolicyOutcome> {
    let enforced = false;
    try {
      const record = deps.vms.get(projectId);
      if (record === undefined) return { kind: 'no-vm' };
      const name = record.name;
      const policy = deps.policies.get(projectId)?.policy ?? DEFAULT_PROJECT_POLICY;
      const sha256 = policySha256(policy);

      const listed = await ops.rules(name);
      if (!listed.ok) {
        logger.log('warn', 'project policy: rules not read', {
          projectId,
          failure: listed.failure,
        });
        // Once the policy was applied, a VM whose rules cannot be read is not trusted (fail
        // closed). Before that nothing says the global policy is deny-all, so nothing refuses.
        const wasApplied = (applyState.get(projectId)?.appliedSha256 ?? null) !== null;
        return failed(projectId, POLICY_UNREADABLE, wasApplied);
      }
      if (!isGlobalDenyAll(listed.value)) {
        applyState.setNotApplied(projectId);
        return { kind: 'unenforced' };
      }
      enforced = true;

      const scope = sbxSandboxScope(name);
      const present = new Set(
        listed.value
          .filter(
            (r) =>
              r.scope === scope && r.decision === 'allow' && r.resourceType.startsWith('network'),
          )
          .map((r) => r.id),
      );
      const wanted = new Set(policy.egress.allowHosts);
      const kept = new Set<string>();
      // Stale: a rule this added that no longer stands for a host of the policy (or stands for a
      // host that has another rule already). A rule that is no longer there is only forgotten.
      for (const mine of applyState.listRules(projectId)) {
        if (!present.has(mine.ruleId)) {
          applyState.removeRule(projectId, mine.ruleId);
          continue;
        }
        if (wanted.has(mine.resource) && !kept.has(mine.resource)) {
          kept.add(mine.resource);
          continue;
        }
        const removed = await ops.remove(name, mine.ruleId);
        if (!removed.ok) {
          logger.log('warn', 'project policy: rule not removed', {
            projectId,
            failure: removed.failure,
          });
          return failed(projectId, sentenceFor('removing a network rule', removed.failure));
        }
        applyState.removeRule(projectId, mine.ruleId);
      }
      for (const host of [...wanted].sort()) {
        if (kept.has(host)) continue;
        const added = await ops.allow(name, host);
        if (!added.ok) {
          logger.log('warn', 'project policy: rule not added', {
            projectId,
            failure: added.failure,
          });
          return failed(projectId, sentenceFor('adding a network rule', added.failure));
        }
        const answer: SbxAllowAnswer = added.value;
        // "Covered": another rule (the kit's, or this project's own wildcard) already allows it.
        if (answer.kind === 'added') {
          applyState.addRule(projectId, { ruleId: answer.ruleId, resource: host });
        }
      }
      applyState.setApplied(projectId, sha256);
      return { kind: 'applied', sha256 };
    } catch (error) {
      logger.log('warn', 'project policy: apply failed', { projectId, ...errorFields(error) });
      try {
        return failed(projectId, `${POLICY_FAILED_PREFIX}An internal error stopped it.`, enforced);
      } catch {
        return {
          kind: 'failed',
          sentence: `${POLICY_FAILED_PREFIX}An internal error stopped it.`,
          refuse: enforced,
        };
      }
    }
  }

  async function mode(): Promise<GlobalMode> {
    try {
      const listed = await deps.sbx.policyRules();
      if (!listed.ok) return 'unknown';
      return isGlobalDenyAll(listed.value) ? 'deny-all' : 'other';
    } catch (error) {
      logger.log('warn', 'project policy: mode not read', errorFields(error));
      return 'unknown';
    }
  }

  return {
    apply,
    mode,
    forget: (projectId) => applyState.clear(projectId),
  };
}
