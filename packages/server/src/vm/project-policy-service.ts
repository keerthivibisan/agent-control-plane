import { DEFAULT_PROJECT_POLICY, policyOnlyTightens, type ProjectPolicy } from '@acp/core';
import type { ProjectPolicyDto } from '@acp/core/api';
import type {
  ProjectPolicyApplyRepository,
  ProjectPolicyRepository,
  StoredProjectPolicy,
} from '@acp/db';
import { policySha256 } from '@acp/db';
import { HttpError, notFound } from '../errors.js';
import { errorFields, silentLogger, type Logger } from '../logger.js';
import { POLICY_UNREADABLE, type GlobalMode } from './policy-enforcer.js';

/**
 * ADR-0043 §7 (proposed): the project's saved policy and how it stands against its VM. The
 * service stores the policy and reports its state; the VM service applies it (under the
 * machine-wide lock) when a VM is created or started, before an agent starts, and after each save.
 */

/**
 * Why the allowlist is not enforced: a rule for one sandbox can only narrow the machine's global
 * `sbx` network policy, never widen it (measured on sbx 0.56.0, docs/security.md "VM network"),
 * so the VM is held to the allowlist only when the global policy is deny-all. The app never
 * changes the global policy; the owner does.
 */
export const POLICY_UNENFORCED =
  "The machine's sbx network policy is not deny-all, so this allowlist cannot be enforced. Run `sbx policy reset` and `sbx policy init deny-all`.";

export interface ProjectPolicyServiceDeps {
  repo: ProjectPolicyRepository;
  /** What the last apply left (hash, failure). Absent: nothing is ever applied (no `sbx`). */
  applyState?: Pick<ProjectPolicyApplyRepository, 'get'>;
  /** Whether the project exists (404 otherwise). */
  projectExists: (projectId: string) => boolean;
  /** Whether the project has a VM record (demo mode has none). */
  hasVm: (projectId: string) => boolean;
  /**
   * Whether an agent of the project is running or starting. While true, a change can only
   * tighten the policy (409 `policy_widening_during_run` otherwise).
   */
  runActive: (projectId: string) => boolean;
  /** The machine's global `sbx` policy, read only. Absent: not known. */
  globalMode?: () => Promise<GlobalMode>;
  /**
   * Applies the saved policy to the project's VM now, under the machine-wide lock. Never throws.
   * Absent: nothing to apply to.
   */
  applyNow?: (projectId: string) => Promise<void>;
  logger?: Logger;
}

export interface ProjectPolicyService {
  /** The saved policy, or the default when none was saved. 404 for an unknown project. */
  get(projectId: string): Promise<ProjectPolicyDto>;
  /**
   * Saves the policy (already validated by core's schema) and applies it to the project's VM.
   * 404 for an unknown project; 409 `policy_widening_during_run` when an agent of the project is
   * active and the new policy allows a host the current one does not. A failed apply does not
   * undo the save: the answer's `applied` says so.
   */
  put(projectId: string, policy: ProjectPolicy): Promise<ProjectPolicyDto>;
}

export function createProjectPolicyService(deps: ProjectPolicyServiceDeps): ProjectPolicyService {
  const logger = deps.logger ?? silentLogger;

  function known(projectId: string): void {
    if (!deps.projectExists(projectId)) throw notFound(`Project ${projectId} not found`);
  }

  /** How the saved policy stands against the project's VM, read from the machine as it is now. */
  async function stateOf(projectId: string, sha256: string): Promise<ProjectPolicyDto['applied']> {
    if (!deps.hasVm(projectId) || deps.globalMode === undefined) {
      return { state: 'no-vm', lastError: null };
    }
    const mode = await deps.globalMode();
    if (mode === 'other') return { state: 'unenforced', lastError: POLICY_UNENFORCED };
    if (mode === 'unknown') return { state: 'failed', lastError: POLICY_UNREADABLE };
    const row = deps.applyState?.get(projectId);
    if (row?.appliedSha256 === sha256) return { state: 'applied', lastError: null };
    if (row?.lastError) return { state: 'failed', lastError: row.lastError };
    return { state: 'pending', lastError: null };
  }

  async function dto(
    projectId: string,
    stored: StoredProjectPolicy | undefined,
  ): Promise<ProjectPolicyDto> {
    const policy = stored?.policy ?? DEFAULT_PROJECT_POLICY;
    const sha256 = stored?.sha256 ?? policySha256(policy);
    return {
      projectId,
      policy,
      sha256,
      updatedAt: stored?.updatedAt ?? null,
      applied: await stateOf(projectId, sha256),
    };
  }

  return {
    async get(projectId) {
      known(projectId);
      return dto(projectId, deps.repo.get(projectId));
    },
    async put(projectId, policy) {
      known(projectId);
      const current = deps.repo.get(projectId)?.policy ?? DEFAULT_PROJECT_POLICY;
      if (deps.runActive(projectId) && !policyOnlyTightens(current, policy)) {
        throw new HttpError(
          409,
          'policy_widening_during_run',
          'An agent of this project is running: the policy can only be made stricter until it ends.',
        );
      }
      const saved = deps.repo.put(projectId, policy);
      if (deps.hasVm(projectId) && deps.applyNow !== undefined) {
        try {
          await deps.applyNow(projectId);
        } catch (error) {
          // `applyNow` does not throw; a bug must not turn a saved policy into a 500.
          logger.log('warn', 'project policy: apply after save failed', {
            projectId,
            ...errorFields(error),
          });
        }
      }
      return dto(projectId, saved);
    },
  };
}
