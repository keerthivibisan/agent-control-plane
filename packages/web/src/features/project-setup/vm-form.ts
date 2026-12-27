import {
  DEFAULT_PROJECT_VM_MEMORY_MIB,
  EgressHostSchema,
  MAX_EGRESS_HOSTS,
  ProjectVmSettingsSchema,
  type ProjectVmStatus,
} from '@acp/core';
import type { ProjectVmDto } from '@acp/core/api';
import { PROJECT_VM_COPY } from '../../lib/copy';

const C = PROJECT_VM_COPY;

/** The memory field's starting text: core's default size. */
export const DEFAULT_MEMORY_TEXT = String(DEFAULT_PROJECT_VM_MEMORY_MIB);

/**
 * The memory field as a number core accepts (512 to 32,768 MiB, whole), or the sentence that says
 * why not. Core's schema is the only rule, so the form can never send what the server refuses.
 */
export function parseMemory(
  text: string,
): { ok: true; memoryMiB: number } | { ok: false; message: string } {
  const trimmed = text.trim().replaceAll(',', '');
  const parsed = ProjectVmSettingsSchema.shape.memoryMiB.safeParse(
    /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN,
  );
  return parsed.success
    ? { ok: true, memoryMiB: parsed.data }
    : { ok: false, message: C.memory.invalid };
}

/**
 * Whether the project has a VM record (one the owner made), as opposed to none. The VM's status
 * alone cannot say: `absent` also means "made, but Docker Sandboxes no longer lists it", and
 * `unavailable` hides whether one exists. Only a VM the app made has a size and a time.
 */
export function hasVm(vm: Pick<ProjectVmDto, 'memoryMiB' | 'createdAt'>): boolean {
  return vm.memoryMiB !== null || vm.createdAt !== null;
}

/**
 * Which buttons the owner may press now: from the VM's status, never from guesses. When Docker
 * Sandboxes cannot be asked the status is `unavailable`, which allows nothing.
 */
export function vmButtons(
  vm: Pick<ProjectVmDto, 'status' | 'busy'>,
  running: boolean,
): { start: boolean; stop: boolean; remove: boolean } {
  const idle = !vm.busy && !running;
  const status: ProjectVmStatus = vm.status;
  return {
    start: idle && status === 'stopped',
    stop: idle && status === 'running',
    // A VM Docker Sandboxes no longer lists can still be removed (it clears the record).
    remove: idle && (status === 'running' || status === 'stopped' || status === 'absent'),
  };
}

/** Result of adding one host to the allowlist draft. */
export type AddHost = { ok: true; hosts: string[] } | { ok: false; message: string };

/** Adds one host the owner typed: validated with core's `EgressHostSchema`, once per list. */
export function addHost(hosts: readonly string[], text: string): AddHost {
  if (hosts.length >= MAX_EGRESS_HOSTS) {
    return { ok: false, message: C.allowlist.full(MAX_EGRESS_HOSTS) };
  }
  const parsed = EgressHostSchema.safeParse(text);
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? C.allowlist.saveFailed };
  }
  if (hosts.includes(parsed.data)) return { ok: false, message: C.allowlist.duplicate };
  return { ok: true, hosts: [...hosts, parsed.data] };
}

/** The same hosts, in any order: what "unsaved" means (the server sorts them when it hashes). */
export function sameHosts(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sorted = [...b].sort();
  return [...a].sort().every((h, i) => h === sorted[i]);
}
