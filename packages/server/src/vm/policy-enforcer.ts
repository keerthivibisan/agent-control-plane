import {
  DEFAULT_PROJECT_POLICY,
  sbxGlobalMode,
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
 * or any sandbox but a project VM. Only when the rules positively show a global network allow (a
 * policy that is not deny-all) does `apply` add and remove nothing and answer `unenforced`; every
 * other uncertain outcome (an error, a timeout, a rule list that cannot be read or has a shape
 * this code does not know, an exception) is a refusing failure: fail closed.
 *
 * Enforced, `apply` makes the VM's allow rules for the project equal the allowlist: one TCP rule
 * per host, added when missing, and removed when stale. Only rules this code added are removed
 * (their ids are in `project_policy_rule`); the kit's rule, the global rules and anything the
 * owner added by hand are never touched. The caller holds the machine-wide lock of VM switching
 * and passes `ops`, which are bound to it.
 *
 * A rule addition is journalled (`project_policy_pending`) before `sbx` is asked, so an answer that
 * never came (a timeout, a stopped server) cannot leave a rule the app does not know it owns: the
 * next apply lists the VM's rules and adopts an untracked one only when it matches a journal row.
 * Until every journal row is resolved the policy is not `applied`. The row also holds the ids of
 * the VM's rules for that host from before the app asked (the owner's): recovery adopts only a
 * rule that is new. When none, or more than one, is new, it cannot prove which rule the app made,
 * so it adopts and removes nothing and the policy stays failed until the owner saves it again.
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
  /**
   * Positively: the global policy has a network allow, so it is not deny-all. Nothing was changed;
   * `sha256` is the saved policy's hash, which the launch is bound to.
   */
  | { kind: 'unenforced'; sha256: string }
  /** The VM's rules match the policy with this hash. */
  | { kind: 'applied'; sha256: string }
  /**
   * The rules could not be made to match, or nothing certain could be said (`sentence` is the
   * app's own text, also stored). An agent must not start: only `unenforced` lets it.
   */
  | { kind: 'failed'; sentence: string };

export type GlobalMode = 'deny-all' | 'other' | 'unknown';

/**
 * What an agent launch was prepared under: the policy hash that was applied, or a global policy
 * positively found not to be deny-all. The gateway asks `holds` right before it spawns.
 */
export type PolicyBinding =
  { kind: 'applied'; sha256: string } | { kind: 'unenforced'; sha256: string };

/**
 * `holds`: the launch may start. `changed`: the policy or the global mode is positively not the
 * one the launch was prepared under. `unverified`: it could not be read or has a shape not known
 * (try again). Only `holds` lets an agent start.
 */
export type PolicyVerdict = 'holds' | 'changed' | 'unverified';

export interface PolicyEnforcer {
  /** Makes the VM's rules match the saved policy (the default when none was saved). Never throws. */
  apply(projectId: string, ops: PolicyOps): Promise<PolicyOutcome>;
  /** Reads the machine's global policy (read only, no lock: it changes nothing). */
  mode(): Promise<GlobalMode>;
  /**
   * Whether a launch prepared under `binding` may still start, checked right before the spawn
   * under the machine-wide lock. The saved policy must still have the bound hash, and the global
   * policy and the VM's rules are read again from `sbx`: `applied` needs a deny-all global policy,
   * the applied state, an empty journal and every rule this added still on the VM; `unenforced`
   * needs the global policy to be positively not deny-all. Never throws.
   */
  verify(projectId: string, binding: PolicyBinding): Promise<PolicyVerdict>;
  /** `verify` as a yes or no: only `holds` is a yes. */
  holds(projectId: string, binding: PolicyBinding): Promise<boolean>;
  /** The VM is gone (its rules went with it): forgets the apply state and the rules this added. */
  forget(projectId: string): void;
}

export const POLICY_FAILED_PREFIX = "The project's network policy could not be applied: ";
export const POLICY_UNREADABLE =
  "The machine's sbx network policy could not be read, so the allowlist could not be applied.";
export const POLICY_AMBIGUOUS = `${POLICY_FAILED_PREFIX}An earlier attempt to add a network rule has an unknown outcome, so no rule was adopted or removed. Save the project's policy again to clear it.`;
export const POLICY_INTERNAL = `${POLICY_FAILED_PREFIX}An internal error stopped it.`;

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

  /** An attempt that did not finish: stored, and the agent is refused. */
  function failed(projectId: string, sentence: string): PolicyOutcome {
    applyState.setFailed(projectId, sentence.slice(0, 500));
    return { kind: 'failed', sentence };
  }

  /** The VM's own allow rules for network resources, from a listing of `sbx policy ls <vm>`. */
  function sandboxAllows(rules: readonly SbxPolicyRule[], name: string): SbxPolicyRule[] {
    const scope = sbxSandboxScope(name);
    return rules.filter(
      (r) => r.scope === scope && r.decision === 'allow' && r.resourceType.startsWith('network'),
    );
  }

  /** A rule that stands for exactly `resource` and that the app does not track yet. */
  const untrackedFor = (
    rules: readonly SbxPolicyRule[],
    resource: string,
    tracked: ReadonlySet<string>,
  ): SbxPolicyRule[] =>
    rules.filter(
      (r) => !tracked.has(r.id) && r.resources.length === 1 && r.resources[0] === resource,
    );

  async function apply(projectId: string, ops: PolicyOps): Promise<PolicyOutcome> {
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
        return failed(projectId, POLICY_UNREADABLE);
      }
      const mode = sbxGlobalMode(listed.value);
      if (mode === 'other') {
        applyState.setNotApplied(projectId);
        return { kind: 'unenforced', sha256 };
      }
      if (mode === 'unknown') {
        // No global network rule says deny-all or allow: not a shape this code knows. Not claimed
        // to be anything.
        logger.log('warn', 'project policy: global policy not recognised', { projectId });
        return failed(projectId, POLICY_UNREADABLE);
      }
      // Deny-all, and kept on record: a failure from here on never makes the project look as if
      // it was never enforced.
      applyState.markEnforced(projectId);

      const initial = sandboxAllows(listed.value, name);
      const present = new Set(initial.map((r) => r.id));
      const initiallyKnown = new Set(applyState.listRules(projectId).map((r) => r.ruleId));
      // The journal of an earlier apply that did not finish. A rule for the host that was not on
      // the VM before the app asked is the app's, and only when exactly one is: with none, or
      // several, nothing proves which rule (if any) the app made, so nothing is adopted or removed
      // and the apply fails until the owner saves the policy again (after the failure was seen).
      const savedAt = deps.policies.get(projectId)?.updatedAt;
      let unresolved = false;
      for (const row of applyState.listPending(projectId)) {
        if (row.ambiguousAt !== null) {
          if (savedAt !== undefined && savedAt > row.ambiguousAt) {
            // The owner saved again: the row is dropped. Nothing is adopted or removed.
            applyState.removePending(projectId, row.resource);
          } else {
            unresolved = true;
          }
          continue;
        }
        const fresh = untrackedFor(initial, row.resource, initiallyKnown).filter(
          (r) => !row.existingRuleIds.includes(r.id),
        );
        if (fresh.length === 1 && fresh[0] !== undefined) {
          applyState.addRule(projectId, { ruleId: fresh[0].id, resource: row.resource });
          initiallyKnown.add(fresh[0].id);
          applyState.removePending(projectId, row.resource);
        } else {
          applyState.markPendingAmbiguous(projectId, row.resource);
          unresolved = true;
        }
      }
      if (unresolved) {
        logger.log('warn', 'project policy: journal outcome ambiguous', { projectId });
        return failed(projectId, POLICY_AMBIGUOUS);
      }

      const wanted = new Set(policy.egress.allowHosts);
      const kept = new Set<string>();
      // Stale: a rule this added (or adopted) that no longer stands for a host of the policy, or
      // for a host that has another rule already. A rule that is no longer there is forgotten.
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
        // Written before `sbx` is asked: an answer that never comes cannot lose the ownership.
        // With the ids of the VM's rules for the host now: those are not ours, whatever happens.
        applyState.addPending(
          projectId,
          host,
          initial.filter((r) => r.resources.includes(host)).map((r) => r.id),
        );
        const added = await ops.allow(name, host);
        if (!added.ok) {
          logger.log('warn', 'project policy: rule not added', {
            projectId,
            failure: added.failure,
          });
          // The journal row stays: the rule may exist. The next apply reconciles it.
          return failed(projectId, sentenceFor('adding a network rule', added.failure));
        }
        const answer: SbxAllowAnswer = added.value;
        if (answer.kind === 'added') {
          applyState.addRule(projectId, { ruleId: answer.ruleId, resource: host });
        } else {
          // "Covered": a rule that ACP did not create (the kit's, the owner's, a wildcard) already
          // allows the host. It is recorded as covered, not owned: never tracked, never removed.
          // ACP never adopts a rule from this answer. The VM's rules are read again only to catch
          // a rule for the host that appeared during this call (a lost earlier answer, a race): if
          // one did, ownership cannot be proven, so nothing is adopted or removed, the row stays
          // marked ambiguous and the apply fails until the owner saves the policy again.
          const again = await ops.rules(name);
          if (!again.ok) {
            logger.log('warn', 'project policy: rules not read', {
              projectId,
              failure: again.failure,
            });
            return failed(projectId, POLICY_UNREADABLE);
          }
          const appeared = sandboxAllows(again.value, name).filter(
            (r) => !present.has(r.id) && r.resources.includes(host),
          );
          if (appeared.length > 0) {
            applyState.markPendingAmbiguous(projectId, host);
            logger.log('warn', 'project policy: rule appeared behind a covered answer', {
              projectId,
            });
            return failed(projectId, POLICY_AMBIGUOUS);
          }
        }
        applyState.removePending(projectId, host);
      }
      if (applyState.listPending(projectId).length > 0) {
        return failed(projectId, `${POLICY_FAILED_PREFIX}A network rule could not be confirmed.`);
      }
      applyState.setApplied(projectId, sha256);
      return { kind: 'applied', sha256 };
    } catch (error) {
      logger.log('warn', 'project policy: apply failed', { projectId, ...errorFields(error) });
      try {
        return failed(projectId, POLICY_INTERNAL);
      } catch {
        return { kind: 'failed', sentence: POLICY_INTERNAL };
      }
    }
  }

  async function mode(): Promise<GlobalMode> {
    try {
      const listed = await deps.sbx.policyRules();
      return listed.ok ? sbxGlobalMode(listed.value) : 'unknown';
    } catch (error) {
      logger.log('warn', 'project policy: mode not read', errorFields(error));
      return 'unknown';
    }
  }

  async function verify(projectId: string, binding: PolicyBinding): Promise<PolicyVerdict> {
    try {
      const stored = deps.policies.get(projectId);
      const saved = stored?.sha256 ?? policySha256(DEFAULT_PROJECT_POLICY);
      if (saved !== binding.sha256) return 'changed';
      const record = deps.vms.get(projectId);
      if (record === undefined) return 'changed';
      if (binding.kind === 'applied') {
        // `appliedSha256` is set only by a successful apply, and a failed one clears it, so it also
        // says that nothing has failed since.
        const state = applyState.get(projectId);
        if (state?.appliedSha256 !== binding.sha256) return 'changed';
        if (applyState.listPending(projectId).length > 0) return 'changed';
      }
      // Read again now, under the lock: the stored hashes cannot see the owner's `sbx` changes.
      const listed = await deps.sbx.policyRules(record.name);
      // The await let a policy save in: the hash is checked again, and the answer is for the
      // policy that is saved now, not the one the launch was prepared under.
      const savedNow = deps.policies.get(projectId)?.sha256 ?? policySha256(DEFAULT_PROJECT_POLICY);
      if (savedNow !== binding.sha256) return 'changed';
      if (
        binding.kind === 'applied' &&
        applyState.get(projectId)?.appliedSha256 !== binding.sha256
      ) {
        return 'changed';
      }
      if (binding.kind === 'applied' && applyState.listPending(projectId).length > 0) {
        return 'changed';
      }
      if (!listed.ok) return 'unverified';
      const now = sbxGlobalMode(listed.value);
      if (now === 'unknown') return 'unverified';
      if (binding.kind === 'unenforced') return now === 'other' ? 'holds' : 'changed';
      if (now !== 'deny-all') return 'changed';
      const wanted = new Set((stored?.policy ?? DEFAULT_PROJECT_POLICY).egress.allowHosts);
      const onVm = sandboxAllows(listed.value, record.name);
      for (const mine of applyState.listRules(projectId)) {
        const rule = onVm.find((r) => r.id === mine.ruleId);
        const intact =
          rule !== undefined &&
          rule.resources.length === 1 &&
          rule.resources[0] === mine.resource &&
          wanted.has(mine.resource);
        if (!intact) return 'changed';
      }
      return 'holds';
    } catch (error) {
      logger.log('warn', 'project policy: launch check failed', {
        projectId,
        ...errorFields(error),
      });
      return 'unverified';
    }
  }

  return {
    apply,
    mode,
    verify,
    holds: async (projectId, binding) => (await verify(projectId, binding)) === 'holds',
    forget: (projectId) => applyState.clear(projectId),
  };
}
