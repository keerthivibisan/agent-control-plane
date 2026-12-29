import { ProjectAgentSetupSchema, type ProjectAgentSetup } from '@acp/core';
import { DbError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { parseInput, parseStored, parseStoredJson } from '../../internal/validate.js';
import { lazy } from '../../internal/lazy.js';
import { guardWrite } from '../orchestration/shared.js';

/** Everything in the setup except `updatedAt`, which the repository sets. */
export type ProjectSetupInput = Omit<ProjectAgentSetup, 'updatedAt'>;

export interface ProjectSetupRepository {
  get(projectId: string): ProjectAgentSetup | undefined;
  getByProjectKey(projectKey: string): ProjectAgentSetup | undefined;
  /**
   * Creates or replaces the project's setup. The ticket counter is kept, so changing the project
   * key only changes the keys of new tickets. `not_found` for an unknown project; `conflict` when
   * another project already uses the key.
   */
  upsert(input: ProjectSetupInput): ProjectAgentSetup;
}

interface SetupDbRow {
  project_id: string;
  project_key: string;
  setup: string;
  lead_autonomy: string;
  updated_at: string;
}

const T = 'project_setup';
const COLUMNS = 'project_id, project_key, setup, updated_at';
/** The JSON part: the setup without the columns stored separately. */
const SetupJsonSchema = ProjectAgentSetupSchema.omit({
  projectId: true,
  projectKey: true,
  updatedAt: true,
  leadAutonomy: true,
});

function toSetup(row: SetupDbRow): ProjectAgentSetup {
  const json = parseStoredJson(SetupJsonSchema, row.setup, T, 'setup');
  return parseStored(
    ProjectAgentSetupSchema,
    {
      ...json,
      projectId: row.project_id,
      projectKey: row.project_key,
      // ADR-0046 §3: its own column (migration 0027); `strict` is the default, kept implicit.
      ...(row.lead_autonomy === 'strict' ? {} : { leadAutonomy: row.lead_autonomy }),
      updatedAt: row.updated_at,
    },
    T,
    '*',
  );
}

export function createProjectSetupRepository(ctx: RepositoryContext): ProjectSetupRepository {
  const c = ctx.connection;
  // `lead_autonomy` is migration 0027's column, and the upgrade tests build and use this
  // repository over older databases: without the column the mode reads as `strict` and a write
  // of `strict` leaves it out (a write of another mode there is a programming error).
  const hasMode = lazy(() =>
    (c.pragma(`table_info(${T})`) as { name: string }[]).some(
      (col) => col.name === 'lead_autonomy',
    ),
  );
  const columns = () =>
    hasMode()
      ? `${COLUMNS.replace('setup,', 'setup, lead_autonomy,')}`
      : `${COLUMNS}, 'strict' AS lead_autonomy`;
  const byProject = lazy(() => c.prepare(`SELECT ${columns()} FROM ${T} WHERE project_id = ?`));
  const byKey = lazy(() => c.prepare(`SELECT ${columns()} FROM ${T} WHERE project_key = ?`));
  const keyOwner = c.prepare(`SELECT project_id FROM ${T} WHERE project_key = ?`).pluck();
  const upsert = lazy(() =>
    hasMode()
      ? c.prepare(
          `INSERT INTO ${T} (project_id, project_key, setup, lead_autonomy, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (project_id) DO UPDATE SET
             project_key = excluded.project_key, setup = excluded.setup,
             lead_autonomy = excluded.lead_autonomy, updated_at = excluded.updated_at
           RETURNING ${columns()}`,
        )
      : c.prepare(
          `INSERT INTO ${T} (project_id, project_key, setup, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (project_id) DO UPDATE SET
             project_key = excluded.project_key, setup = excluded.setup,
             updated_at = excluded.updated_at
           RETURNING ${columns()}`,
        ),
  );

  return {
    get(projectId) {
      const row = byProject().get(projectId) as SetupDbRow | undefined;
      return row && toSetup(row);
    },
    getByProjectKey(projectKey) {
      const row = byKey().get(projectKey) as SetupDbRow | undefined;
      return row && toSetup(row);
    },
    upsert(input) {
      const at = ctx.now().toISOString();
      const valid = parseInput(
        ProjectAgentSetupSchema,
        { ...input, updatedAt: at },
        'project setup',
      );
      const { projectId, projectKey, updatedAt: _updatedAt, leadAutonomy, ...json } = valid;
      const owner = keyOwner.get(projectKey) as string | undefined;
      if (owner !== undefined && owner !== projectId) {
        throw new DbError('conflict', `project key ${projectKey} is used by another project`);
      }
      // The UNIQUE key constraint still guards a concurrent writer (guardWrite → conflict).
      return guardWrite('project setup', () =>
        toSetup(
          (hasMode()
            ? upsert().get(
                projectId,
                projectKey,
                JSON.stringify(json),
                leadAutonomy ?? 'strict',
                at,
              )
            : upsert().get(projectId, projectKey, JSON.stringify(json), at)) as SetupDbRow,
        ),
      );
    },
  };
}
