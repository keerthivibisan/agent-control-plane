import {
  OrchestrationRunSchema,
  RunBudgetSchema,
  RunPlaybookSchema,
  LeadAutonomySchema,
  RunStatusSchema,
  type IsoTimestamp,
  type OrchestrationRun,
  type LeadAutonomy,
  type RunBudget,
  type RunPlaybook,
  type RunStatus,
} from '@acp/core';
import { DbError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import {
  pageLimit,
  parseInput,
  parseStored,
  placeholders,
  toStoredTimestamp,
  toStoredTimestampOrNull,
} from '../../internal/validate.js';
import { guardWrite, statusGuard } from './shared.js';

export interface RunInsertInput {
  /** A registered project (`not_found` otherwise). */
  projectId: string;
  /**
   * The ticket this run works on (Phase 4), a ticket of the same project (`invalid_input`
   * otherwise; unknown → `not_found`). Defaults to null (a Phase 3 control-panel run).
   */
  ticketId?: string | null;
  title: string;
  budget: RunBudget;
  /** Defaults to `QUEUED`. */
  status?: RunStatus;
}

export interface RunListItem extends OrchestrationRun {
  /** Agent runs in this run, the lead included. */
  agentCount: number;
  pendingApprovals: number;
}

/** Keyset cursor for `list`: the last item of the previous page. */
export interface RunCursor {
  createdAt: IsoTimestamp;
  id: string;
}

export interface RunListOptions {
  projectId?: string;
  /** Only the runs of this ticket (its run history). */
  ticketId?: string;
  /** 1..MAX_PAGE_SIZE; default 50. */
  limit?: number;
  before?: RunCursor;
}

export interface RunStatusUpdate {
  /**
   * Only update when the current status is one of these; otherwise throw `DbError('conflict')`.
   * The engine decides transitions; this guard keeps two writers from both applying one.
   */
  from?: readonly RunStatus[];
  /** Sets `endedAt`; `null` clears it; absent leaves it unchanged. */
  endedAt?: IsoTimestamp | null;
}

/** What a removed run left on disk, for the caller to delete (the rows are already gone). */
export interface RunRemoval {
  /** Artifact paths relative to the data dir. */
  artifactPaths: string[];
  /** Worktrees still recorded as `active`. */
  activeWorktreePaths: string[];
}

/** Who leads a run (ADR-0044): its own lead, or the project's standing lead. */
export type RunLeadMode = 'run' | 'standing';

export interface OrchestrationRunsRepository {
  insert(input: RunInsertInput): OrchestrationRun;
  getById(id: string): OrchestrationRun | undefined;
  /** Newest first (`createdAt` DESC, `id` DESC), with agent and pending-approval counts. */
  list(options?: RunListOptions): RunListItem[];
  /** Runs in any of `statuses`, oldest first (restart handling: live runs → NEEDS_REVIEW). */
  listByStatus(statuses: readonly RunStatus[]): OrchestrationRun[];
  /** Returns the updated run, or undefined when it does not exist. */
  setStatus(id: string, status: RunStatus, update?: RunStatusUpdate): OrchestrationRun | undefined;
  setBudget(id: string, budget: RunBudget): OrchestrationRun | undefined;
  /**
   * ADR-0043 §7 (migration 0021): the policy hash the run's first agent started under in its VM,
   * or null (a run on the host, a policy that was not enforced, an older run). `undefined` when
   * the run does not exist.
   */
  getPolicySha256(id: string): string | null | undefined;
  /**
   * Records the policy hash, once: a hash already there is kept. True when this call wrote it.
   * `invalid_input` for anything but 64 lowercase hex characters.
   */
  setPolicySha256(id: string, sha256: string): boolean;
  /**
   * ADR-0044 §6 (migration 0024): who leads the run. `null`: its own per-run lead (every run made
   * without the standing lead, and every run from before 0024). `undefined` for an unknown run.
   */
  getLeadMode(id: string): RunLeadMode | null | undefined;
  /**
   * Records the mode, once: a mode already there is kept (a run never changes mode). True when this
   * call wrote it; false when one was already set (the same or another), or the run is unknown.
   */
  setLeadMode(id: string, mode: RunLeadMode): boolean;
  /**
   * ADR-0046 §2 (migration 0026): the playbook the run followed. `null` for a run made before
   * 0026; `undefined` for an unknown run. A run made from the workflow computed for a project with
   * no saved playbook reads `{ id: null, name: null, source: 'default' }`.
   */
  getPlaybook(id: string): RunPlaybook | null | undefined;
  /**
   * Records the playbook, once: one already there is kept (a run keeps its playbook's name for
   * good, whatever happens to the playbook). True when this call wrote it.
   */
  setPlaybook(id: string, playbook: RunPlaybook): boolean;
  /**
   * ADR-0046 §6, §9 (step D): replaces the recorded playbook when the lead's or the owner's choice
   * during a hold changes it, in the same transaction as the decision. True when the run exists.
   */
  replacePlaybook(id: string, playbook: RunPlaybook): boolean;
  /**
   * ADR-0046 §3 (migration 0027): the autonomy mode the run started under. `null` for a run made
   * before 0027 (it ran as strict); `undefined` for an unknown run.
   */
  getLeadAutonomy(id: string): LeadAutonomy | null | undefined;
  /** Records the mode, once: one already there is kept. True when this call wrote it. */
  setLeadAutonomy(id: string, mode: LeadAutonomy): boolean;
  /**
   * Deletes the run and, by cascade, its agents, sessions links, approvals, artifacts, workspaces,
   * and chat messages (ADR-0015). Returns undefined when it did not exist.
   */
  remove(id: string): RunRemoval | undefined;
}

interface RunDbRow {
  id: string;
  project_id: string;
  ticket_id: string | null;
  title: string;
  status: string;
  max_tokens_per_agent: number;
  soft_cost_usd_per_run: number | null;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
}

const COLUMNS = `id, project_id, ticket_id, title, status, max_tokens_per_agent, soft_cost_usd_per_run,
  created_at, updated_at, ended_at`;
const T = 'orchestration_runs';
const PREFIXED = COLUMNS.split(',')
  .map((col) => `r.${col.trim()}`)
  .join(', ');

function toRun(row: RunDbRow): OrchestrationRun {
  return parseStored(
    OrchestrationRunSchema,
    {
      id: row.id,
      projectId: row.project_id,
      ticketId: row.ticket_id,
      title: row.title,
      status: row.status,
      budget: {
        maxTokensPerAgent: row.max_tokens_per_agent,
        softCostUsdPerRun: row.soft_cost_usd_per_run,
      },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      endedAt: row.ended_at,
    },
    T,
    '*',
  );
}

export function createOrchestrationRunsRepository(
  ctx: RepositoryContext,
): OrchestrationRunsRepository {
  const c = ctx.connection;
  const insert = c.prepare(
    `INSERT INTO ${T} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL) RETURNING ${COLUMNS}`,
  );
  const byId = c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE id = ?`);
  const exists = c.prepare(`SELECT status FROM ${T} WHERE id = ?`).pluck();
  const setBudget = c.prepare(
    `UPDATE ${T} SET max_tokens_per_agent = ?, soft_cost_usd_per_run = ?, updated_at = ?
     WHERE id = ? RETURNING ${COLUMNS}`,
  );
  const artifactPaths = c
    .prepare('SELECT storage_path FROM artifacts WHERE run_id = ? ORDER BY storage_path')
    .pluck();
  const activeWorktrees = c
    .prepare(
      `SELECT worktree_path FROM managed_workspaces WHERE run_id = ? AND state = 'active'
       ORDER BY worktree_path`,
    )
    .pluck();
  const remove = c.prepare(`DELETE FROM ${T} WHERE id = ?`);
  // Prepared on first use: the column is migration 0021's, and a repository built over an older
  // database (the upgrade tests) must not need it.
  const policyOf = lazy(() => c.prepare(`SELECT policy_sha256 FROM ${T} WHERE id = ?`));
  const setPolicy = lazy(() =>
    c.prepare(`UPDATE ${T} SET policy_sha256 = ? WHERE id = ? AND policy_sha256 IS NULL`),
  );
  const leadModeOf = lazy(() => c.prepare(`SELECT lead_mode FROM ${T} WHERE id = ?`));
  const setLeadMode = lazy(() =>
    c.prepare(`UPDATE ${T} SET lead_mode = ? WHERE id = ? AND lead_mode IS NULL`),
  );
  // Migration 0026's columns, prepared on first use for the same reason.
  const playbookOf = lazy(() =>
    c.prepare(`SELECT playbook_id, playbook_name, playbook_source FROM ${T} WHERE id = ?`),
  );
  const setPlaybook = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET playbook_id = ?, playbook_name = ?, playbook_source = ?
        WHERE id = ? AND playbook_source IS NULL`,
    ),
  );
  const replacePlaybook = lazy(() =>
    c.prepare(
      `UPDATE ${T} SET playbook_id = ?, playbook_name = ?, playbook_source = ? WHERE id = ?`,
    ),
  );
  // Migration 0027's column.
  const leadAutonomyOf = lazy(() => c.prepare(`SELECT lead_autonomy FROM ${T} WHERE id = ?`));
  const setLeadAutonomy = lazy(() =>
    c.prepare(`UPDATE ${T} SET lead_autonomy = ? WHERE id = ? AND lead_autonomy IS NULL`),
  );

  return {
    insert(input) {
      const title = parseInput(OrchestrationRunSchema.shape.title, input.title, 'run title');
      const projectId = parseInput(
        OrchestrationRunSchema.shape.projectId,
        input.projectId,
        'run projectId',
      );
      const ticketId = parseInput(
        OrchestrationRunSchema.shape.ticketId,
        input.ticketId ?? null,
        'run ticketId',
      );
      const budget = parseInput(RunBudgetSchema, input.budget, 'run budget');
      const status = parseInput(RunStatusSchema, input.status ?? 'QUEUED', 'run status');
      const at = ctx.now().toISOString();
      return guardWrite('orchestration run', () =>
        toRun(
          insert.get(
            ctx.newId(),
            projectId,
            ticketId,
            title,
            status,
            budget.maxTokensPerAgent,
            budget.softCostUsdPerRun,
            at,
            at,
          ) as RunDbRow,
        ),
      );
    },
    getById(id) {
      const row = byId.get(id) as RunDbRow | undefined;
      return row && toRun(row);
    },
    list(options = {}) {
      const limit = pageLimit(options.limit);
      const where: string[] = [];
      const params: unknown[] = [];
      if (options.projectId !== undefined) {
        where.push('r.project_id = ?');
        params.push(options.projectId);
      }
      if (options.ticketId !== undefined) {
        where.push('r.ticket_id = ?');
        params.push(options.ticketId);
      }
      if (options.before) {
        const cursorAt = toStoredTimestamp(options.before.createdAt, 'cursor createdAt');
        where.push('(r.created_at < ? OR (r.created_at = ? AND r.id < ?))');
        params.push(cursorAt, cursorAt, options.before.id);
      }
      const rows = c
        .prepare(
          `SELECT ${PREFIXED},
             (SELECT COUNT(*) FROM agent_runs a WHERE a.run_id = r.id) AS agent_count,
             (SELECT COUNT(*) FROM approvals p WHERE p.run_id = r.id AND p.status = 'pending')
               AS pending_approvals
           FROM ${T} r
           ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
           ORDER BY r.created_at DESC, r.id DESC
           LIMIT ?`,
        )
        .all(...params, limit) as (RunDbRow & { agent_count: number; pending_approvals: number })[];
      return rows.map((row) => ({
        ...toRun(row),
        agentCount: row.agent_count,
        pendingApprovals: row.pending_approvals,
      }));
    },
    listByStatus(statuses) {
      if (statuses.length === 0) return [];
      const valid = statuses.map((s) => parseInput(RunStatusSchema, s, 'run status'));
      const rows = c
        .prepare(
          `SELECT ${COLUMNS} FROM ${T} WHERE status IN (${placeholders(valid.length)})
           ORDER BY created_at, id`,
        )
        .all(...valid) as RunDbRow[];
      return rows.map(toRun);
    },
    setStatus(id, status, update = {}) {
      const next = parseInput(RunStatusSchema, status, 'run status');
      const from = statusGuard(RunStatusSchema, update.from, 'run status');
      const sets = ['status = ?', 'updated_at = ?'];
      const params: unknown[] = [next, ctx.now().toISOString()];
      if (update.endedAt !== undefined) {
        sets.push('ended_at = ?');
        params.push(toStoredTimestampOrNull(update.endedAt, 'run endedAt'));
      }
      let where = 'id = ?';
      params.push(id);
      if (from) {
        where += ` AND status IN (${placeholders(from.length)})`;
        params.push(...from);
      }
      const row = c
        .prepare(`UPDATE ${T} SET ${sets.join(', ')} WHERE ${where} RETURNING ${COLUMNS}`)
        .get(...params) as RunDbRow | undefined;
      if (row) return toRun(row);
      const current = exists.get(id) as string | undefined;
      if (current === undefined) return undefined;
      throw new DbError('conflict', `run is ${current}, expected one of ${from?.join(', ')}`);
    },
    setBudget(id, budget) {
      const valid = parseInput(RunBudgetSchema, budget, 'run budget');
      const row = setBudget.get(
        valid.maxTokensPerAgent,
        valid.softCostUsdPerRun,
        ctx.now().toISOString(),
        id,
      ) as RunDbRow | undefined;
      return row && toRun(row);
    },
    getPolicySha256(id) {
      const row = policyOf().get(id) as { policy_sha256: string | null } | undefined;
      return row === undefined ? undefined : row.policy_sha256;
    },
    setPolicySha256(id, sha256) {
      if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
        throw new DbError('invalid_input', 'invalid run policy hash');
      }
      return setPolicy().run(sha256, id).changes > 0;
    },
    getLeadMode(id) {
      const row = leadModeOf().get(id) as { lead_mode: string | null } | undefined;
      if (row === undefined) return undefined;
      return row.lead_mode === 'run' || row.lead_mode === 'standing' ? row.lead_mode : null;
    },
    setLeadMode(id, mode) {
      if (mode !== 'run' && mode !== 'standing') {
        throw new DbError('invalid_input', 'invalid run lead mode');
      }
      return setLeadMode().run(mode, id).changes > 0;
    },
    getPlaybook(id) {
      const row = playbookOf().get(id) as
        | {
            playbook_id: string | null;
            playbook_name: string | null;
            playbook_source: string | null;
          }
        | undefined;
      if (row === undefined) return undefined;
      if (row.playbook_source === null) return null;
      return parseStored(
        RunPlaybookSchema,
        { id: row.playbook_id, name: row.playbook_name, source: row.playbook_source },
        T,
        'playbook_source',
      );
    },
    setPlaybook(id, playbook) {
      const valid = parseInput(RunPlaybookSchema, playbook, 'run playbook');
      return setPlaybook().run(valid.id, valid.name, valid.source, id).changes > 0;
    },
    replacePlaybook(id, playbook) {
      const valid = parseInput(RunPlaybookSchema, playbook, 'run playbook');
      return replacePlaybook().run(valid.id, valid.name, valid.source, id).changes > 0;
    },
    getLeadAutonomy(id) {
      const row = leadAutonomyOf().get(id) as { lead_autonomy: string | null } | undefined;
      if (row === undefined) return undefined;
      if (row.lead_autonomy === null) return null;
      return parseStored(LeadAutonomySchema, row.lead_autonomy, T, 'lead_autonomy');
    },
    setLeadAutonomy(id, mode) {
      const valid = parseInput(LeadAutonomySchema, mode, 'run lead autonomy');
      return setLeadAutonomy().run(valid, id).changes > 0;
    },
    remove(id) {
      return c.transaction((): RunRemoval | undefined => {
        const removal: RunRemoval = {
          artifactPaths: artifactPaths.all(id) as string[],
          activeWorktreePaths: activeWorktrees.all(id) as string[],
        };
        return remove.run(id).changes > 0 ? removal : undefined;
      })();
    },
  };
}
