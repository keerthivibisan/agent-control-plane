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

type PutStep =
  | { kind: 'stale'; stored: StoredProjectPolicy | undefined }
  | { kind: 'widening' }
  | { kind: 'saved'; stored: StoredProjectPolicy };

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
  /**
   * Runs `run` under the machine-wide lock that launch authorization holds from its policy check
   * to the spawn, so a save cannot land between them. `run` must be quick and not call back into
   * the lock. Absent: the save is not serialised (no VMs).
   */
  serialize?: <T>(projectId: string, run: () => T) => Promise<T>;
  logger?: Logger;
}

export interface ProjectPolicyService {
  /** The saved policy, or the default when none was saved. 404 for an unknown project. */
  get(projectId: string): Promise<ProjectPolicyDto>;
  /**
   * Saves the policy (already validated by core's schema) and applies it to the project's VM.
   * `expectedSha256` is the hash the editor started from (the default policy's while none was
   * saved): when the stored policy has another, nothing is written and the answer is 409
   * `policy_changed` with the stored policy in the body. 404 for an unknown project; 409
   * `policy_widening_during_run` when an agent of the project is active and the new policy allows
   * a host the current one does not. A failed apply does not undo the save: the answer's
   * `applied` says so.
   */
  put(projectId: string, policy: ProjectPolicy, expectedSha256: string): Promise<ProjectPolicyDto>;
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

  /** The 409 of a stale `expectedSha256`, carrying the stored policy the editor must start over from. */
  async function changed(
    projectId: string,
    stored: StoredProjectPolicy | undefined,
  ): Promise<HttpError> {
    return new HttpError(
      409,
      'policy_changed',
      'The policy was changed by someone else. Review the current policy and save again.',
      { current: await dto(projectId, stored) },
    );
  }

  return {
    async get(projectId) {
      known(projectId);
      return dto(projectId, deps.repo.get(projectId));
    },
    async put(projectId, policy, expectedSha256) {
      known(projectId);
      // The check and the write are one step under the launch lock (when the project has a VM): a
      // launch that is being authorised either sees the new policy or has already started.
      const step = (): PutStep => {
        const stored = deps.repo.get(projectId);
        const current = stored?.policy ?? DEFAULT_PROJECT_POLICY;
        // A stale editor is told first, so it does not also learn about a run it cannot act on.
        if ((stored?.sha256 ?? policySha256(current)) !== expectedSha256) {
          return { kind: 'stale', stored };
        }
        if (deps.runActive(projectId) && !policyOnlyTightens(current, policy)) {
          return { kind: 'widening' };
        }
        // Compared again with the write, in one transaction: another save may have come in since.
        const written = deps.repo.putIfCurrent(projectId, policy, expectedSha256);
        return written.ok
          ? { kind: 'saved', stored: written.stored }
          : { kind: 'stale', stored: written.current };
      };
      const result =
        deps.hasVm(projectId) && deps.serialize !== undefined
          ? await deps.serialize(projectId, step)
          : step();
      if (result.kind === 'stale') throw await changed(projectId, result.stored);
      if (result.kind === 'widening') {
        throw new HttpError(
          409,
          'policy_widening_during_run',
          'An agent of this project is running: the policy can only be made stricter until it ends.',
        );
      }
      const saved = result.stored;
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
