import { DEFAULT_PROJECT_POLICY, policyOnlyTightens, type ProjectPolicy } from '@acp/core';
import type { ProjectPolicyDto } from '@acp/core/api';
import type { ProjectPolicyRepository, StoredProjectPolicy } from '@acp/db';
import { policySha256 } from '@acp/db';
import { HttpError, notFound } from '../errors.js';

/**
 * ADR-0043 §7 (proposed): the project's saved policy. This service stores and reports the policy;
 * it does not apply it to a VM, because `sbx` cannot (see `POLICY_NOT_ENFORCED`).
 */

/**
 * Why a project that has a VM reports its policy as not applied. Measured on `sbx` 0.56.0 with a
 * throwaway VM (docs/security.md §VM egress): a sandbox rule can only narrow the owner's global
 * policy, never widen it, and a deny always beats an allow, so no per-sandbox allowlist can
 * replace the global "balanced" policy. ACP never changes the owner's global policy.
 */
export const POLICY_NOT_ENFORCED =
  "This policy is saved but not applied to the VM: sbx rules for one sandbox can only narrow the owner's global network policy, never widen it, and a deny always beats an allow. The VM's network access is whatever the global sbx policy allows.";

export interface ProjectPolicyServiceDeps {
  repo: ProjectPolicyRepository;
  /** Whether the project exists (404 otherwise). */
  projectExists: (projectId: string) => boolean;
  /** Whether the project has a VM record (demo mode has none). */
  hasVm: (projectId: string) => boolean;
  /**
   * Whether an agent of the project is running or starting. While true, a change can only
   * tighten the policy (409 `policy_widening_during_run` otherwise).
   */
  runActive: (projectId: string) => boolean;
}

export interface ProjectPolicyService {
  /** The saved policy, or the default when none was saved. 404 for an unknown project. */
  get(projectId: string): ProjectPolicyDto;
  /**
   * Saves the policy (already validated by core's schema). 404 for an unknown project; 409
   * `policy_widening_during_run` when an agent of the project is active and the new policy allows
   * a host the current one does not.
   */
  put(projectId: string, policy: ProjectPolicy): ProjectPolicyDto;
}

export function createProjectPolicyService(deps: ProjectPolicyServiceDeps): ProjectPolicyService {
  function known(projectId: string): void {
    if (!deps.projectExists(projectId)) throw notFound(`Project ${projectId} not found`);
  }

  function dto(projectId: string, stored: StoredProjectPolicy | undefined): ProjectPolicyDto {
    const policy = stored?.policy ?? DEFAULT_PROJECT_POLICY;
    return {
      projectId,
      policy,
      sha256: stored?.sha256 ?? policySha256(policy),
      updatedAt: stored?.updatedAt ?? null,
      applied: deps.hasVm(projectId)
        ? { state: 'failed', lastError: POLICY_NOT_ENFORCED }
        : { state: 'no-vm', lastError: null },
    };
  }

  return {
    get(projectId) {
      known(projectId);
      return dto(projectId, deps.repo.get(projectId));
    },
    put(projectId, policy) {
      known(projectId);
      const current = deps.repo.get(projectId)?.policy ?? DEFAULT_PROJECT_POLICY;
      if (deps.runActive(projectId) && !policyOnlyTightens(current, policy)) {
        throw new HttpError(
          409,
          'policy_widening_during_run',
          'An agent of this project is running: the policy can only be made stricter until it ends.',
        );
      }
      return dto(projectId, deps.repo.put(projectId, policy));
    },
  };
}
