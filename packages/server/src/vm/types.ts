import type { ProjectVmSettings, SbxSandbox } from '@acp/core';
import type { ProjectVmDto } from '@acp/core/api';

/**
 * ADR-0043 (proposed): the contracts between the `sbx` client and the project VM service. The
 * client runs `sbx` (argument arrays from `@acp/core`, no shell); the service decides when.
 */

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
}
