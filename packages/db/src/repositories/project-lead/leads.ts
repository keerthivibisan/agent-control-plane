import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { storedTimestamp } from '../../internal/validate.js';
import { guardWrite } from '../orchestration/shared.js';

/** A project's standing lead (ADR-0044, migration 0023): its switch and its counters. */
export interface ProjectLeadRecord {
  id: string;
  projectId: string;
  /** Off unless the owner turned it on. */
  enabled: boolean;
  /** A restart interrupted a turn; nothing is claimed until the owner continues. */
  needsContinue: boolean;
  /** Raised by every change to the notes. */
  memoryVersion: number;
  /** The last event sequence given out. */
  lastSequence: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectLeadsRepository {
  get(projectId: string): ProjectLeadRecord | undefined;
  getById(leadId: string): ProjectLeadRecord | undefined;
  /** The project's lead, made (off) if it has none. `not_found` for an unknown project. */
  ensure(projectId: string): ProjectLeadRecord;
  /** Turns the lead on or off, making it first if needed. */
  setEnabled(projectId: string, enabled: boolean): ProjectLeadRecord;
  /** Whether any project has its lead switched on (the session scheduler's reserved slot). */
  anyEnabled(): boolean;
  /** Every lead that is on, oldest first (the wake loop looks at these). */
  listEnabled(): ProjectLeadRecord[];
  /**
   * ADR-0048 §6: after a restart a lead with queued start requests admits nothing until the
   * owner's Continue. Sets the flag; `false` for an unknown lead.
   */
  requireContinue(leadId: string): boolean;
}

export interface ProjectLeadDbRow {
  id: string;
  project_id: string;
  enabled: number;
  needs_continue: number;
  memory_version: number;
  last_sequence: number;
  created_at: string;
  updated_at: string;
}

const T = 'project_leads';
export const LEAD_COLUMNS =
  'id, project_id, enabled, needs_continue, memory_version, last_sequence, created_at, updated_at';

export function toLeadRecord(row: ProjectLeadDbRow): ProjectLeadRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    enabled: row.enabled === 1,
    needsContinue: row.needs_continue === 1,
    memoryVersion: row.memory_version,
    lastSequence: row.last_sequence,
    createdAt: storedTimestamp(row.created_at, T, 'created_at'),
    updatedAt: storedTimestamp(row.updated_at, T, 'updated_at'),
  };
}

export function createProjectLeadsRepository(ctx: RepositoryContext): ProjectLeadsRepository {
  const c = ctx.connection;
  const byProject = lazy(() => c.prepare(`SELECT ${LEAD_COLUMNS} FROM ${T} WHERE project_id = ?`));
  const byId = lazy(() => c.prepare(`SELECT ${LEAD_COLUMNS} FROM ${T} WHERE id = ?`));
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (id, project_id, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id) DO NOTHING`,
    ),
  );
  const anyOn = lazy(() => c.prepare(`SELECT 1 AS on_ FROM ${T} WHERE enabled = 1 LIMIT 1`));
  const enabledRows = lazy(() =>
    c.prepare(`SELECT ${LEAD_COLUMNS} FROM ${T} WHERE enabled = 1 ORDER BY created_at, id`),
  );
  const setEnabled = lazy(() =>
    c.prepare(`UPDATE ${T} SET enabled = ?, updated_at = ? WHERE project_id = ?`),
  );

  const needContinue = lazy(() =>
    c.prepare(`UPDATE ${T} SET needs_continue = 1, updated_at = ? WHERE id = ?`),
  );

  const get = (projectId: string): ProjectLeadRecord | undefined => {
    const row = byProject().get(projectId) as ProjectLeadDbRow | undefined;
    return row ? toLeadRecord(row) : undefined;
  };
  const ensure = c.transaction((projectId: string): ProjectLeadRecord => {
    const at = ctx.now().toISOString();
    guardWrite('project lead', () => insert().run(ctx.newId(), projectId, at, at));
    const record = get(projectId);
    // Unreachable: the insert either made the row or found it.
    if (record === undefined) throw new Error('project lead row missing after insert');
    return record;
  });

  return {
    get,
    getById(leadId) {
      const row = byId().get(leadId) as ProjectLeadDbRow | undefined;
      return row ? toLeadRecord(row) : undefined;
    },
    ensure: (projectId) => ensure(projectId),
    anyEnabled: () => anyOn().get() !== undefined,
    requireContinue: (leadId) => needContinue().run(ctx.now().toISOString(), leadId).changes > 0,
    listEnabled: () => (enabledRows().all() as ProjectLeadDbRow[]).map(toLeadRecord),
    setEnabled: c.transaction((projectId: string, enabled: boolean): ProjectLeadRecord => {
      ensure(projectId);
      setEnabled().run(enabled ? 1 : 0, ctx.now().toISOString(), projectId);
      const record = get(projectId);
      if (record === undefined) throw new Error('project lead row missing after update');
      return record;
    }),
  };
}
