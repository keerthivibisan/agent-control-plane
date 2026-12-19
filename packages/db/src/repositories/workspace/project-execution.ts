import { DEFAULT_EXECUTION, ExecutionSettingsSchema, type ExecutionSettings } from '@acp/core';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { parseInput, parseStoredJson, storedTimestamp } from '../../internal/validate.js';
import { guardWrite } from '../orchestration/shared.js';

/** A project's execution setting (ADR-0041 §1) and when the owner last changed it. */
export interface StoredExecutionSettings {
  projectId: string;
  settings: ExecutionSettings;
  /** Null when nothing is stored: the project uses `DEFAULT_EXECUTION` (the host). */
  updatedAt: string | null;
}

export interface ProjectExecutionRepository {
  /** The stored setting, or `DEFAULT_EXECUTION` with `updatedAt: null` when there is none. */
  get(projectId: string): StoredExecutionSettings;
  /**
   * Creates or replaces the setting: the owner's action only, never the harness manifest.
   * `invalid_input` for a setting core's schema refuses; `not_found` for an unknown project.
   */
  upsert(projectId: string, settings: ExecutionSettings): StoredExecutionSettings;
  /** The projects whose stored backend is `docker` (the startup sweep runs only when there are any). */
  listDockerProjectIds(): string[];
}

interface ExecutionDbRow {
  project_id: string;
  settings: string;
  updated_at: string;
}

const T = 'project_execution';
const COLUMNS = 'project_id, settings, updated_at';

function toStored(row: ExecutionDbRow): StoredExecutionSettings {
  return {
    projectId: row.project_id,
    settings: parseStoredJson(ExecutionSettingsSchema, row.settings, T, 'settings'),
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
  };
}

export function createProjectExecutionRepository(
  ctx: RepositoryContext,
): ProjectExecutionRepository {
  const c = ctx.connection;
  const byProject = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE project_id = ?`));
  const upsert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (project_id, backend, settings, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (project_id) DO UPDATE SET
       backend = excluded.backend, settings = excluded.settings, updated_at = excluded.updated_at
     RETURNING ${COLUMNS}`,
    ),
  );

  const dockerProjects = lazy(() =>
    c.prepare(`SELECT project_id FROM ${T} WHERE backend = 'docker' ORDER BY project_id`).pluck(),
  );

  return {
    get(projectId) {
      const row = byProject().get(projectId) as ExecutionDbRow | undefined;
      return row ? toStored(row) : { projectId, settings: DEFAULT_EXECUTION, updatedAt: null };
    },
    upsert(projectId, settings) {
      const valid = parseInput(ExecutionSettingsSchema, settings, 'execution settings');
      const at = ctx.now().toISOString();
      return guardWrite('execution settings', () =>
        toStored(
          upsert().get(projectId, valid.backend, JSON.stringify(valid), at) as ExecutionDbRow,
        ),
      );
    },
    listDockerProjectIds() {
      return dockerProjects().all() as string[];
    },
  };
}
