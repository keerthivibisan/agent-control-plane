/**
 * Synthetic, test-only project VM and network allowlist responses (ADR-0043). Every builder parses
 * its output with the @acp/core/api schema, so a fixture that drifts from the contract fails
 * loudly. Names, hosts and hashes are invented. Never import this from src/.
 */
import {
  ProjectPolicyDtoSchema,
  ProjectVmDtoSchema,
  type ProjectPolicyDto,
  type ProjectVmDto,
} from '@acp/core/api';
import { PROJECT_ID } from './project-setup';

export const VM_CREATED = '2026-12-22T09:00:00.000Z';

/** A project with a running VM; `over` changes any field. */
export function vm(over: Partial<ProjectVmDto> = {}): ProjectVmDto {
  return ProjectVmDtoSchema.parse({
    projectId: PROJECT_ID,
    name: `acp-p-${PROJECT_ID}`,
    status: 'running',
    memoryMiB: 3072,
    createdAt: VM_CREATED,
    lastError: null,
    busy: false,
    sbx: { available: true, version: '0.56.0', problem: null },
    ...over,
  });
}

/** A project without a VM (sbx answers, nothing made yet). */
export function noVm(over: Partial<ProjectVmDto> = {}): ProjectVmDto {
  return vm({ status: 'absent', memoryMiB: null, createdAt: null, ...over });
}

/** Docker Sandboxes cannot be asked at all. */
export function sbxMissing(over: Partial<ProjectVmDto> = {}): ProjectVmDto {
  return noVm({
    status: 'unavailable',
    sbx: { available: false, version: null, problem: 'Docker Sandboxes (sbx) is not installed.' },
    ...over,
  });
}

export const HASH_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
export const HASH_B = 'b9f8e7d6c5b4a3928170615243342516b9f8e7d6c5b4a3928170615243342516';
export const HASH_C = 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00';

/** The stored policy of the project, with its hash (`sha256`) and how it stands against the VM. */
export function policy(
  hosts: string[] = ['registry.npmjs.org:443', 'github.com:443'],
  over: Partial<ProjectPolicyDto> = {},
): ProjectPolicyDto {
  return ProjectPolicyDtoSchema.parse({
    projectId: PROJECT_ID,
    policy: { version: 1, egress: { allowHosts: hosts } },
    sha256: HASH_A,
    updatedAt: '2026-12-22T09:30:00.000Z',
    applied: { state: 'applied', lastError: null },
    ...over,
  });
}
