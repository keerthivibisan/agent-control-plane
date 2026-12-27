import { AbsolutePathSchema, PROJECT_VM_NAME, ProjectVmSettingsSchema } from '@acp/core';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { parseInput, parseStored, storedTimestamp, type Parser } from '../../internal/validate.js';
import { guardWrite, textParser } from '../orchestration/shared.js';

/** A project's Docker Sandboxes VM as the owner asked for it (ADR-0043); its state is never stored. */
export interface ProjectVmRecord {
  projectId: string;
  /** `acp-p-<project id>`. */
  name: string;
  memoryMiB: number;
  /** Absolute path of the project's own folder under the data directory. */
  workspace: string;
  createdAt: string;
  /** The app's own sentence about the last failed action, never `sbx` output; at most 500 characters. */
  lastError: string | null;
  updatedAt: string;
}

export interface ProjectVmInsertInput {
  projectId: string;
  name: string;
  memoryMiB: number;
  workspace: string;
}

export interface ProjectVmRepository {
  get(projectId: string): ProjectVmRecord | undefined;
  /**
   * Records a VM the owner created. `not_found` for an unknown project; `conflict` when the
   * project already has a VM or the name is taken; `invalid_input` for a name, size or folder
   * core refuses.
   */
  insert(input: ProjectVmInsertInput): ProjectVmRecord;
  /** Sets or clears (`null`) the last error. `undefined` when the project has no VM. */
  setLastError(projectId: string, lastError: string | null): ProjectVmRecord | undefined;
  /** True when a row was removed. */
  remove(projectId: string): boolean;
  /** Every recorded VM, ordered by project id. */
  list(): ProjectVmRecord[];
}

interface ProjectVmDbRow {
  project_id: string;
  name: string;
  memory_mib: number;
  workspace: string;
  created_at: string;
  last_error: string | null;
  updated_at: string;
}

const T = 'project_vm';
const COLUMNS = 'project_id, name, memory_mib, workspace, created_at, last_error, updated_at';

export const MAX_PROJECT_VM_ERROR_LENGTH = 500;
const MAX_WORKSPACE_LENGTH = 4096;

const vmName: Parser<string> = {
  safeParse(value) {
    return typeof value === 'string' && PROJECT_VM_NAME.test(value)
      ? { success: true, data: value }
      : { success: false, error: new Error('not a project VM name') };
  },
};
const workspacePath: Parser<string> = {
  safeParse(value) {
    const text = textParser(1, MAX_WORKSPACE_LENGTH).safeParse(value);
    return text.success ? AbsolutePathSchema.safeParse(text.data) : text;
  },
};
// The schema defaults a missing size; a stored VM always has the owner's explicit one.
const memorySize: Parser<number> = {
  safeParse(value) {
    if (typeof value !== 'number') return { success: false, error: new Error('expected a number') };
    return ProjectVmSettingsSchema.safeParse({ memoryMiB: value }).success
      ? { success: true, data: value }
      : { success: false, error: new Error('memory size out of range') };
  },
};
const errorText = textParser(1, MAX_PROJECT_VM_ERROR_LENGTH);

function toRecord(row: ProjectVmDbRow): ProjectVmRecord {
  return {
    projectId: row.project_id,
    name: parseStored(vmName, row.name, T, 'name'),
    memoryMiB: parseStored(memorySize, row.memory_mib, T, 'memory_mib'),
    workspace: parseStored(workspacePath, row.workspace, T, 'workspace'),
    createdAt: storedTimestamp(row.created_at, T, 'created_at'),
    lastError:
      row.last_error === null ? null : parseStored(errorText, row.last_error, T, 'last_error'),
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
  };
}

export function createProjectVmRepository(ctx: RepositoryContext): ProjectVmRepository {
  const c = ctx.connection;
  const byProject = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE project_id = ?`));
  const all = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} ORDER BY project_id`));
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (project_id, name, memory_mib, workspace, created_at, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?) RETURNING ${COLUMNS}`,
    ),
  );
  const setError = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET last_error = ?, updated_at = ? WHERE project_id = ? RETURNING ${COLUMNS}`,
    ),
  );
  const remove = lazy(() => c.prepare(`DELETE FROM ${T} WHERE project_id = ?`));

  return {
    get(projectId) {
      const row = byProject().get(projectId) as ProjectVmDbRow | undefined;
      return row ? toRecord(row) : undefined;
    },
    insert(input) {
      const name = parseInput(vmName, input.name, 'project VM name');
      const memoryMiB = parseInput(memorySize, input.memoryMiB, 'project VM memory size');
      const workspace = parseInput(workspacePath, input.workspace, 'project VM folder');
      const at = ctx.now().toISOString();
      return guardWrite('project VM', () =>
        toRecord(
          insert().get(input.projectId, name, memoryMiB, workspace, at, at) as ProjectVmDbRow,
        ),
      );
    },
    setLastError(projectId, lastError) {
      const text =
        lastError === null ? null : parseInput(errorText, lastError, 'project VM last error');
      const row = setError().get(text, ctx.now().toISOString(), projectId) as
        ProjectVmDbRow | undefined;
      return row ? toRecord(row) : undefined;
    },
    remove(projectId) {
      return remove().run(projectId).changes > 0;
    },
    list() {
      return (all().all() as ProjectVmDbRow[]).map(toRecord);
    },
  };
}
