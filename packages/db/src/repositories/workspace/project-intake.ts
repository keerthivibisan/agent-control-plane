import { IntakeSettingsSchema, type IntakeSettings } from '@acp/core';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { parseInput, parseStored, storedTimestamp } from '../../internal/validate.js';
import { guardWrite } from '../orchestration/shared.js';

/** A project's intake settings and the timer's counters (ADR-0048 §6, migration 0030). */
export interface StoredIntake {
  projectId: string;
  settings: IntakeSettings;
  updatedAt: string;
  lastReadAt: string | null;
  failures: number;
  /** One plain sentence; never issue text. */
  lastProblem: string | null;
}

export interface ProjectIntakeRepository {
  /** Undefined until the owner saves settings (intake is off). */
  get(projectId: string): StoredIntake | undefined;
  /**
   * Creates or replaces the settings: the owner's action only. The counters are kept.
   * `invalid_input` for settings the contract refuses; `not_found` for an unknown project.
   */
  upsert(projectId: string, settings: IntakeSettings): StoredIntake;
}

interface IntakeDbRow {
  project_id: string;
  enabled: number;
  source: string;
  label: string;
  interval_minutes: number;
  auto_queue: number;
  updated_at: string;
  last_read_at: string | null;
  failures: number;
  last_problem: string | null;
}

const T = 'project_intake';
const COLUMNS =
  'project_id, enabled, source, label, interval_minutes, auto_queue, updated_at, last_read_at, failures, last_problem';

function toStored(row: IntakeDbRow): StoredIntake {
  const settings = parseStored(
    IntakeSettingsSchema,
    {
      enabled: row.enabled === 1,
      source: row.source,
      label: row.label,
      intervalMinutes: row.interval_minutes,
      autoQueue: row.auto_queue === 1,
    },
    T,
    'settings',
  );
  return {
    projectId: row.project_id,
    settings,
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
    lastReadAt:
      row.last_read_at === null ? null : storedTimestamp(row.last_read_at, T, 'last_read_at'),
    failures: row.failures,
    lastProblem: row.last_problem,
  };
}

export function createProjectIntakeRepository(ctx: RepositoryContext): ProjectIntakeRepository {
  const c = ctx.connection;
  const byProject = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE project_id = ?`));
  const upsert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (project_id, enabled, source, label, interval_minutes, auto_queue, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET
         enabled = excluded.enabled, source = excluded.source, label = excluded.label,
         interval_minutes = excluded.interval_minutes, auto_queue = excluded.auto_queue,
         updated_at = excluded.updated_at
       RETURNING ${COLUMNS}`,
    ),
  );

  return {
    get(projectId) {
      const row = byProject().get(projectId) as IntakeDbRow | undefined;
      return row === undefined ? undefined : toStored(row);
    },
    upsert(projectId, settings) {
      const valid = parseInput(IntakeSettingsSchema, settings, 'intake settings');
      const at = ctx.now().toISOString();
      return guardWrite('intake settings', () =>
        toStored(
          upsert().get(
            projectId,
            valid.enabled ? 1 : 0,
            valid.source,
            valid.label,
            valid.intervalMinutes,
            valid.autoQueue ? 1 : 0,
            at,
          ) as IntakeDbRow,
        ),
      );
    },
  };
}
