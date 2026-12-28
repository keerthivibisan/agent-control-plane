import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentVmSpec } from '@acp/core';
import { STOP_UNCONFIRMED_REASON, type VmAgentRuntime } from '../../src/vm/types.js';

/**
 * A fake `VmAgentRuntime` for the control and assistant tests (ADR-0043): no `sbx`, no VM, no
 * process. It records every `prepare` and `stop`, and a project has a VM only after `enable`
 * (which also makes the project's VM folder, `<dataDir>/projects/<id>`, the way the service does).
 */
export interface FakeVmRuntime extends VmAgentRuntime {
  /** Each project with a VM, and its VM folder. */
  folders: Map<string, string>;
  prepares: { projectId: string; agentRunId: string }[];
  stops: AgentVmSpec[];
  /** Makes `prepare` fail with this sentence; undefined: it works. */
  failWith: string | undefined;
  /**
   * The policy hash a successful `prepare` hands back (ADR-0043 §7): a string when the VM's rules
   * matched the policy, null when it was not enforced, undefined when the runtime says nothing.
   */
  policySha256: string | null | undefined;
  /** Leases of `prepare` that the caller has ended (`release`). */
  leasesReleased: number;
  /** Each `prepare` that succeeded keeps its lease until the caller ends it. */
  leasesTaken: number;
  /** What `stop` answers: false means the agent is not confirmed gone. */
  stopped: boolean | ((vm: AgentVmSpec) => boolean);
  /** When set, `stop` waits for it, and the stop is recorded when it is called, not when it ends. */
  stopGate: Promise<void> | undefined;
  /** The order of `prepare` and `stop` calls and ends: `prepare:<id>`, `stop:<id>`, `stopped:<id>`. */
  log: string[];
  /** How many times a caller asked the runtime to retry its unconfirmed stops. */
  retries: number;
  /** Overrides `usesVm` for a project (the VM appeared or went while an agent was starting). */
  usesVmOverride: Map<string, boolean>;
  /** Gives the project a VM: makes its folder under `dataDir` (already a real path). */
  enable(projectId: string, dataDir: string): string;
  /** The VM folder a project has, as the workspace manager and the control service read it. */
  projectRootOf: (projectId: string) => string | undefined;
}

export function fakeVmRuntime(): FakeVmRuntime {
  const folders = new Map<string, string>();
  /** As the real runtime's: one registry of turns not confirmed stopped, for every caller. */
  const unconfirmed = new Map<string, { vm: AgentVmSpec; projectId: string }>();
  const projectOf = (vm: AgentVmSpec) => vm.vmName.replace(/^acp-p-/, '');
  const runtime: FakeVmRuntime = {
    folders,
    prepares: [],
    stops: [],
    failWith: undefined,
    policySha256: undefined,
    leasesReleased: 0,
    leasesTaken: 0,
    stopped: true,
    stopGate: undefined,
    log: [],
    usesVmOverride: new Map<string, boolean>(),
    retries: 0,
    enable(projectId, dataDir) {
      const folder = join(dataDir, 'projects', projectId);
      mkdirSync(folder, { recursive: true });
      folders.set(projectId, folder);
      return folder;
    },
    projectRootOf: (projectId) => folders.get(projectId),
    // The emulated VM of the workspace tests is in generation 1; a test may replace this.
    generationOf: () => 1,
    usesVm: (projectId) => runtime.usesVmOverride.get(projectId) ?? folders.has(projectId),
    stopUnconfirmed: (projectId) =>
      [...unconfirmed.values()].some((entry) => entry.projectId === projectId),
    // The real runtime's retry joins the callers' own `stop` of the same turn; here the callers'
    // stops (recorded in `stops`) are the retry, so this only counts.
    retryUnconfirmed() {
      runtime.retries++;
    },
    prepare(input) {
      runtime.prepares.push({ ...input });
      runtime.log.push(`prepare:${input.agentRunId}`);
      if (runtime.stopUnconfirmed(input.projectId)) {
        runtime.retryUnconfirmed();
        return Promise.resolve({ ok: false, reason: STOP_UNCONFIRMED_REASON });
      }
      if (runtime.failWith !== undefined) {
        return Promise.resolve({ ok: false, reason: runtime.failWith });
      }
      const folder = folders.get(input.projectId);
      if (folder === undefined) return Promise.resolve({ ok: false, reason: 'No VM.' });
      runtime.leasesTaken++;
      let released = false;
      return Promise.resolve({
        ok: true,
        vm: {
          vmName: `acp-p-${input.projectId}`,
          // A new identity for every turn, as the real runtime makes it.
          agentRunId: `${input.agentRunId}-${runtime.leasesTaken.toString(16).padStart(16, '0')}`,
          configDir: join(folder, 'claude', input.agentRunId),
        },
        release: () => {
          if (released) return;
          released = true;
          runtime.leasesReleased++;
        },
        ...(runtime.policySha256 !== undefined && { policySha256: runtime.policySha256 }),
      });
    },
    spawn: () => {
      throw new Error('the fake VM runtime never spawns');
    },
    async stop(vm) {
      runtime.stops.push(vm);
      runtime.log.push(`stop:${vm.agentRunId}`);
      if (runtime.stopGate !== undefined) await runtime.stopGate;
      runtime.log.push(`stopped:${vm.agentRunId}`);
      const stopped = typeof runtime.stopped === 'function' ? runtime.stopped(vm) : runtime.stopped;
      if (stopped) unconfirmed.delete(vm.agentRunId);
      else unconfirmed.set(vm.agentRunId, { vm, projectId: projectOf(vm) });
      return { stopped };
    },
  };
  return runtime;
}
