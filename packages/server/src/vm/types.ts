import type {
  AgentVmSpec,
  ProjectVmSettings,
  SbxAllowAnswer,
  SbxPolicyRule,
  SbxSandbox,
} from '@acp/core';
import type { VmSpawner } from '@acp/adapter-claude-code';
import type { ProjectVmDto } from '@acp/core/api';
import type { PolicyBinding, PolicyVerdict } from './policy-enforcer.js';

/**
 * ADR-0043 (proposed): the contracts between the `sbx` client and the project VM service. The
 * client runs `sbx` (argument arrays from `@acp/core`, no shell); the service decides when.
 */

/**
 * ADR-0043 phase 2b: the answer when the project's VM appeared or went while an agent (or the
 * assistant's chat) was starting; the start is refused, never run on the host.
 */
export const VM_CHANGED_REASON = "The project's VM changed while the agent was starting.";

/**
 * ADR-0043: an agent of the project was not confirmed stopped. Its hold on the VM and its checkout
 * stay, the VM is stopped again on every sweep, and no agent of the project starts until then.
 */
export const STOP_UNCONFIRMED_REASON =
  'An earlier agent of this project did not stop; ACP is stopping the VM.';

export type SbxAvailability = { ok: true; version: string } | { ok: false; reason: string };

/** Why one `sbx` command did not succeed. Never sbx's own output (it is not logged or stored). */
export type SbxFailure = 'not-installed' | 'spawn' | 'timeout' | 'exit' | 'bad-output';

export type SbxResult<T> = { ok: true; value: T } | { ok: false; failure: SbxFailure };

export interface SbxClient {
  /** `sbx version`: whether the CLI is installed and answers (cached by the caller, not here). */
  available(): Promise<SbxAvailability>;
  /** `sbx ls --json`: every local sandbox, parsed by core's `parseSbxList`. */
  list(): Promise<SbxResult<SbxSandbox[]>>;
  /** `sbx create …` (core's `sbxCreateArgv`). Long: its own time limit (default 10 minutes). */
  create(input: { name: string; memoryMiB: number; workspace: string }): Promise<SbxResult<void>>;
  /** Starts a stopped VM (`sbx exec <name> true`). */
  start(name: string): Promise<SbxResult<void>>;
  /** `sbx stop <name>`. A VM that is already stopped is success. */
  stop(name: string): Promise<SbxResult<void>>;
  /** `sbx rm --force <name>`. A VM that is already gone is success. */
  remove(name: string): Promise<SbxResult<void>>;
  /**
   * `sbx policy ls [<name>] --json` (ADR-0043 §7): the global rules, and with a name the VM's own
   * as well (told apart by `scope`). Read only.
   */
  policyRules(name?: string): Promise<SbxResult<SbxPolicyRule[]>>;
  /** `sbx policy allow network --sandbox <name> --protocol tcp <host>`: one rule, this VM only. */
  policyAllow(name: string, host: string): Promise<SbxResult<SbxAllowAnswer>>;
  /** `sbx policy rm network --force --sandbox <name> --id <ruleId>`. */
  policyRemove(name: string, ruleId: string): Promise<SbxResult<void>>;
}

export interface ProjectVmService {
  /** The VM as the owner's page shows it. 404 for an unknown project. */
  status(projectId: string): Promise<ProjectVmDto>;
  /**
   * The owner's create: the project folder, then the VM. 409 `vm_exists` when one exists, 409
   * `vm_busy` while another action on it runs, 409 `vm_disk_low` when the data folder's disk has
   * less than 10 GiB free, 503 `sbx_unavailable` when sbx cannot be asked. Stops the project VM that
   * is running, if any, first: at most one runs at a time (ADR-0043 §2).
   */
  create(projectId: string, settings: Partial<ProjectVmSettings>): Promise<ProjectVmDto>;
  /** Starts the stopped VM, stopping any other running project VM first. 404 `vm_absent` when none. */
  start(projectId: string): Promise<ProjectVmDto>;
  stop(projectId: string): Promise<ProjectVmDto>;
  /** Removes the VM and its record; the project folder stays. 404 `vm_absent` when none. */
  remove(projectId: string): Promise<ProjectVmDto>;
  /**
   * ADR-0036 amendment: removing a project removes its VM and its project folder. Never throws:
   * a failure is logged and the startup reconcile removes the leftover. It first refuses new
   * actions on the project (`vm_busy`) and waits for the one in flight. The sandbox goes only when
   * the project has a record of it or it is ACP-owned (its one workspace is this data folder's
   * `projects/<id>`). The folder is kept when it is, contains or lies inside any `protect` path
   * (project removal passes the project's own repository folder).
   */
  removeForProject(projectId: string, protect: readonly string[]): Promise<void>;
  /**
   * On start: removes `acp-p-*` sandboxes that are ACP-owned (exactly one workspace, this data
   * folder's `projects/<id>`) but have no `project_vm` record; another data folder's VMs, and
   * sandboxes with other workspaces, are never touched. Skipped entirely when `projects/` is a
   * symlink or leads outside the data folder. Each removal runs under the project's action slot,
   * with the record read again. Never throws; logs counts only.
   */
  reconcile(): Promise<{ removed: number }>;
  /**
   * ADR-0043 phase 2b: before an agent starts. The project's VM must have a record; a stopped VM
   * is started (stopping any other running project VM first, under the same busy lock as
   * `start`). Never creates a VM. `{ ok: false }` with the app's own sentence when there is no VM,
   * it is busy, or it cannot be started.
   *
   * One machine-wide lock covers this call and every switch of VMs (`create` and `start` stopping
   * the others), so a VM is never stopped between the answer here and the agent that asked.
   * `{ ok: true }` carries a lease: until `release` is called (idempotent), the project counts as
   * in use and no other project's switch stops its VM (`vm_in_use`). The caller releases it once
   * the agent is registered as running (its own in-use answer takes over). A lease nobody
   * releases expires after two minutes.
   *
   * `applyPolicy` (the agent runtime asks for it; the folder operations do not): the project's
   * policy is applied to the VM under the same lock before the answer. Fail closed: when that
   * fails for any reason (an error, a timeout, a rule list that cannot be read, an exception) the
   * answer is `ok: false` ("The project's network policy could not be applied: <reason>."), no
   * lease is taken, and no agent starts. Only a global policy positively found not to be deny-all
   * (`unenforced`) lets an agent start without the rules. `policyBinding` says which of the two
   * the launch was prepared under (the gateway checks it again right before the spawn). `policySha256` is the hash of the policy the VM's rules
   * match, or null when it was not applied.
   */
  ensureRunning(
    projectId: string,
    options?: { applyPolicy?: boolean },
  ): Promise<
    | {
        ok: true;
        name: string;
        release: () => void;
        policySha256?: string | null;
        /** What the launch must still find true right before it spawns; absent: nothing bound. */
        policyBinding?: PolicyBinding;
      }
    | { ok: false; reason: string }
  >;
  /**
   * ADR-0043 §7: makes the project VM's `sbx` rules match the project's saved policy, under the
   * machine-wide lock (the owner's PUT of the policy). A project without a VM, or an app without
   * a policy enforcer, does nothing. Never throws: the outcome is read from the policy's apply
   * state.
   */
  applyPolicy(projectId: string): Promise<void>;
  /**
   * Runs `run` under the machine-wide lock that launch authorization holds from its policy check
   * to the spawn, so a policy save made through it cannot land in the middle of an authorization.
   */
  underLock<T>(run: () => T): Promise<T>;
  /**
   * ADR-0043 phase 2b: stops the project's VM because an agent in it did not stop when asked
   * (`sbx stop`, trusted: nothing in the VM is). Waits for an action in flight, ignores whether
   * agents run (that is the point), keeps the reason in the VM's `lastError`. True when the VM is
   * stopped or gone afterwards. Never throws.
   */
  forceStop(projectId: string): Promise<boolean>;
  /** Whether the project's VM is being created now: its agents must not start on the host. */
  creating(projectId: string): boolean;
}

/**
 * ADR-0043 §6: how the host reaches a project's VM folder without following a path into it while
 * the VM may run. `useVm` reads the VM's state from sbx under the machine-wide lock of VM
 * switching: a running VM gets `running(name)` (with a lease, so no other project's switch stops
 * it meanwhile; the work happens inside the VM over `sbx exec`); a stopped or absent VM gets
 * `stopped()`, run while the lock is held, so the VM cannot start until it is done (the host may
 * then act on the folder itself). Any other state, or sbx not answering, throws an `HttpError`.
 */
export interface VmExecLock {
  /**
   * Runs `run` while the machine-wide lock of VM switching is held, with the VM's state read from
   * sbx under it (`unknown`: sbx did not answer, or a state that is neither running nor stopped)
   * and its generation (bumped by every start, stop, create and removal the app asks for).
   * Nothing the app does starts or stops a VM until `run` is done. Not re-entrant.
   */
  withExecLock<T>(
    projectId: string,
    run: (vm: {
      name: string;
      state: 'running' | 'down' | 'unknown';
      generation: number;
      /**
       * ADR-0043 §7: whether a launch prepared under `binding` may still start (the saved policy is
       * the applied one and nothing failed since, or the global policy is still positively not
       * deny-all). Read under the same lock; false on any doubt.
       */
      policyHolds: (binding: PolicyBinding) => Promise<PolicyVerdict>;
    }) => Promise<T>,
  ): Promise<T>;
}

export interface VmFolderAccess {
  useVm<T>(
    projectId: string,
    ops: { running: (name: string) => Promise<T>; stopped: () => Promise<T> },
  ): Promise<T>;
}

/**
 * ADR-0043 phase 2b: runs a project's agents inside its VM. `prepare` before each agent (the VM
 * running, the agent's config folder made with the placeholder credential); `spawn` is the
 * adapter's `VmSpawner`; `stop` kills the agent's process group inside the VM.
 */
export interface VmAgentRuntime {
  /**
   * `ok: true`: the VM is running and the agent turn's own identity is made: `vm.agentRunId` is
   * `<agentRunId>-<turn nonce>`, so every turn has its own process-group file in the VM, while
   * `vm.configDir` stays the agent's own (a resumed session needs its transcripts). `release`
   * ends the lease the service holds for the start (idempotent): call it once the agent is
   * registered as holding the VM, or at once when it will not start. The project's policy is
   * applied first (ADR-0043 §7); `policySha256` is the hash of the policy the VM's rules match,
   * or null/absent when it was not applied (not enforced, or an older caller).
   */
  prepare(input: {
    projectId: string;
    agentRunId: string;
  }): Promise<
    | { ok: true; vm: AgentVmSpec; release: () => void; policySha256?: string | null }
    | { ok: false; reason: string }
  >;
  spawn: VmSpawner;
  /**
   * Ends the turn's agent inside the VM and says whether it is gone: TERM, a grace period, KILL,
   * a second grace period, and then (only when the `sbx exec` client of the agent is still alive,
   * which the agent cannot fake) `sbx stop` of the whole VM. `stopped` is true when the client
   * has exited or the VM is stopped or gone. Never throws.
   */
  stop(vm: AgentVmSpec): Promise<{ stopped: boolean }>;
  /**
   * ADR-0043: whether a turn of the project (a run's agent or the assistant) was not confirmed
   * stopped. `prepare` refuses the project's agents meanwhile (`STOP_UNCONFIRMED_REASON`).
   */
  stopUnconfirmed(projectId: string): boolean;
  /** Asks again, for every turn not confirmed stopped; a retry ends in `sbx stop` of the VM. */
  retryUnconfirmed(): void;
  /**
   * Whether the project runs its agents in a VM: it has a `project_vm` record, or one is being
   * created (an agent that starts meanwhile is refused, never run on the host).
   */
  usesVm(projectId: string): boolean;
  /**
   * ADR-0043, the git broker: the VM generation this turn was prepared in, or undefined when the
   * turn is not (or no longer) prepared. A read of the agent's tree is refused in another one.
   */
  generationOf?(vm: AgentVmSpec): number | undefined;
}
