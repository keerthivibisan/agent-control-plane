import {
  TicketPrioritySchema,
  TicketSchema,
  TicketStatusSchema,
  TicketTypeSchema,
  TicketTypeSourceSchema,
  type Ticket,
  type TicketPriority,
  type TicketStatus,
  type TicketType,
  type TicketTypeSource,
} from '@acp/core';
import { DbError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { parseInput, parseStored, parseStoredJson, placeholders } from '../../internal/validate.js';
import { guardWrite, statusGuard } from '../orchestration/shared.js';

export interface TicketInsertInput {
  /** A project with a setup (`not_found` otherwise): the key prefix comes from it. */
  projectId: string;
  title: string;
  /** Defaults to ''. */
  description?: string;
  /** Defaults to `feature`. */
  type?: TicketType;
  /**
   * Who set the type (ADR-0046 §6.4). Defaults to `owner`; the server passes `default` when the
   * owner left the type open.
   */
  typeSource?: TicketTypeSource;
  /** Defaults to `medium`. */
  priority?: TicketPriority;
  /** Defaults to []. */
  labels?: string[];
  /** New tickets land in `BACKLOG` (default) or `READY`. */
  status?: Extract<TicketStatus, 'BACKLOG' | 'READY'>;
}

/** Owner-editable fields; absent fields are unchanged. */
export interface TicketUpdate {
  title?: string;
  description?: string;
  /** A new type is the owner's: the source becomes `owner` and the lead's reason is cleared. */
  type?: TicketType;
  priority?: TicketPriority;
  labels?: string[];
}

/** A change of a ticket's type with its source (ADR-0046 §6.4). */
export interface TicketTypeChange {
  type: TicketType;
  typeSource: TicketTypeSource;
  /** The lead's reason while the source is `lead`; cleared otherwise. */
  typeReason?: string | null;
}

export interface TicketStatusUpdate {
  /**
   * Only update when the current status is one of these; otherwise `DbError('conflict')`. The
   * server decides transitions; this guard keeps two writers from both applying one.
   */
  from?: readonly TicketStatus[];
  /**
   * Sets the current run (a run of this ticket, else `invalid_input`; unknown → `not_found`);
   * `null` clears it; absent leaves it unchanged.
   */
  currentRunId?: string | null;
}

export interface TicketListOptions {
  /** Only tickets in these statuses. */
  statuses?: readonly TicketStatus[];
}

export interface TicketsRepository {
  /**
   * Creates a ticket with the project's next number (`<PROJECT_KEY>-<n>`). The number comes from
   * an atomic per-project counter and is never reused.
   */
  insert(input: TicketInsertInput): Ticket;
  getById(id: string): Ticket | undefined;
  /** The project's tickets in creation order (by number). */
  listForProject(projectId: string, options?: TicketListOptions): Ticket[];
  /** Returns the updated ticket, or undefined when it does not exist. */
  update(id: string, patch: TicketUpdate): Ticket | undefined;
  /**
   * Sets the type and its source (ADR-0046 §6.4). With `onlyIf`, only when the ticket's source is
   * that value now (the lead's proposal needs `default`; Keep needs `lead`); otherwise nothing
   * changes and the result is undefined, as for a ticket that does not exist.
   */
  setType(id: string, change: TicketTypeChange, onlyIf?: TicketTypeSource): Ticket | undefined;
  setStatus(id: string, status: TicketStatus, update?: TicketStatusUpdate): Ticket | undefined;
  /** Tickets of a project, any status (a project with tickets cannot be removed; ADR-0016). */
  countForProject(projectId: string): number;
}

interface TicketDbRow {
  id: string;
  project_id: string;
  seq: number;
  key: string;
  title: string;
  description: string;
  type: string;
  type_source: string;
  type_reason: string | null;
  priority: string;
  labels: string;
  status: string;
  current_run_id: string | null;
  created_at: string;
  updated_at: string;
}

const T = 'tickets';
const COLUMNS = `id, project_id, seq, key, title, description, type, type_source, type_reason,
  priority, labels, status, current_run_id, created_at, updated_at`;
/** The same without migration 0028's two columns: every ticket of an older database is the owner's. */
const COLUMNS_BEFORE_0028 = `id, project_id, seq, key, title, description, type,
  'owner' AS type_source, NULL AS type_reason, priority, labels, status, current_run_id,
  created_at, updated_at`;
const shape = TicketSchema.shape;

function toTicket(row: TicketDbRow): Ticket {
  return parseStored(
    TicketSchema,
    {
      id: row.id,
      projectId: row.project_id,
      key: row.key,
      title: row.title,
      description: row.description,
      type: row.type,
      typeSource: row.type_source,
      ...(row.type_reason !== null && { typeReason: row.type_reason }),
      priority: row.priority,
      labels: parseStoredJson(shape.labels, row.labels, T, 'labels'),
      status: row.status,
      currentRunId: row.current_run_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
    T,
    '*',
  );
}

export function createTicketsRepository(ctx: RepositoryContext): TicketsRepository {
  const c = ctx.connection;
  // `type_source` and `type_reason` are migration 0028's columns, and the upgrade tests build and
  // use this repository over older databases: without them every ticket reads as the owner's, and
  // a write of any other source there is a programming error.
  const hasSource = lazy(() =>
    (c.pragma(`table_info(${T})`) as { name: string }[]).some((col) => col.name === 'type_source'),
  );
  const columns = () => (hasSource() ? COLUMNS : COLUMNS_BEFORE_0028);
  const nextSeq = c.prepare(
    `UPDATE project_setup SET next_ticket_seq = next_ticket_seq + 1 WHERE project_id = ?
     RETURNING next_ticket_seq - 1 AS seq, project_key`,
  );
  const projectExists = c.prepare('SELECT 1 FROM projects WHERE id = ?').pluck();
  const insert = lazy(() =>
    hasSource()
      ? c.prepare(
          `INSERT INTO ${T} (id, project_id, seq, key, title, description, type, type_source,
             priority, labels, status, current_run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
           RETURNING ${columns()}`,
        )
      : c.prepare(
          `INSERT INTO ${T} (id, project_id, seq, key, title, description, type, priority, labels,
             status, current_run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
           RETURNING ${columns()}`,
        ),
  );
  const byId = lazy(() => c.prepare(`SELECT ${columns()} FROM ${T} WHERE id = ?`));
  const currentStatus = c.prepare(`SELECT status FROM ${T} WHERE id = ?`).pluck();
  const countForProject = c.prepare(`SELECT COUNT(*) FROM ${T} WHERE project_id = ?`).pluck();

  const insertTx = c.transaction(
    (
      projectId: string,
      fields: Omit<
        Ticket,
        'id' | 'projectId' | 'key' | 'currentRunId' | 'createdAt' | 'updatedAt' | 'typeReason'
      >,
    ): Ticket => {
      // The counter update and the insert commit together: two writers never share a number.
      const next = nextSeq.get(projectId) as { seq: number; project_key: string } | undefined;
      if (!next) {
        throw new DbError(
          'not_found',
          projectExists.get(projectId) === undefined
            ? 'project not found'
            : 'project has no agent setup (no project key for ticket numbers)',
        );
      }
      const at = ctx.now().toISOString();
      if (fields.typeSource !== 'owner' && !hasSource()) {
        throw new DbError('invalid_input', 'this database has no ticket type source yet');
      }
      const typeParams = hasSource() ? [fields.type, fields.typeSource] : [fields.type];
      return guardWrite('ticket', () =>
        toTicket(
          insert().get(
            ctx.newId(),
            projectId,
            next.seq,
            `${next.project_key}-${next.seq}`,
            fields.title,
            fields.description,
            ...typeParams,
            fields.priority,
            JSON.stringify(fields.labels),
            fields.status,
            at,
            at,
          ) as TicketDbRow,
        ),
      );
    },
  );

  return {
    insert(input) {
      const projectId = parseInput(shape.projectId, input.projectId, 'ticket projectId');
      const status = parseInput(shape.status, input.status ?? 'BACKLOG', 'ticket status');
      if (status !== 'BACKLOG' && status !== 'READY') {
        throw new DbError('invalid_input', 'a new ticket starts in BACKLOG or READY');
      }
      const fields = {
        title: parseInput(shape.title, input.title, 'ticket title'),
        description: parseInput(shape.description, input.description ?? '', 'ticket description'),
        type: parseInput(TicketTypeSchema, input.type ?? 'feature', 'ticket type'),
        typeSource: parseInput(
          TicketTypeSourceSchema,
          input.typeSource ?? 'owner',
          'ticket type source',
        ),
        priority: parseInput(TicketPrioritySchema, input.priority ?? 'medium', 'ticket priority'),
        labels: parseInput(shape.labels, input.labels ?? [], 'ticket labels'),
        status,
      };
      return insertTx.immediate(projectId, fields);
    },
    getById(id) {
      const row = byId().get(id) as TicketDbRow | undefined;
      return row && toTicket(row);
    },
    listForProject(projectId, options = {}) {
      const params: unknown[] = [projectId];
      let where = 'project_id = ?';
      if (options.statuses !== undefined) {
        if (options.statuses.length === 0) return [];
        const valid = options.statuses.map((s) => parseInput(TicketStatusSchema, s, 'status'));
        where += ` AND status IN (${placeholders(valid.length)})`;
        params.push(...valid);
      }
      const rows = c
        .prepare(`SELECT ${columns()} FROM ${T} WHERE ${where} ORDER BY seq`)
        .all(...params) as TicketDbRow[];
      return rows.map(toTicket);
    },
    update(id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.title !== undefined) {
        sets.push('title = ?');
        params.push(parseInput(shape.title, patch.title, 'ticket title'));
      }
      if (patch.description !== undefined) {
        sets.push('description = ?');
        params.push(parseInput(shape.description, patch.description, 'ticket description'));
      }
      if (patch.type !== undefined) {
        sets.push('type = ?');
        params.push(parseInput(TicketTypeSchema, patch.type, 'ticket type'));
        // The owner's own edit: the type is theirs now, and the lead's reason no longer applies.
        if (hasSource()) sets.push("type_source = 'owner'", 'type_reason = NULL');
      }
      if (patch.priority !== undefined) {
        sets.push('priority = ?');
        params.push(parseInput(TicketPrioritySchema, patch.priority, 'ticket priority'));
      }
      if (patch.labels !== undefined) {
        sets.push('labels = ?');
        params.push(JSON.stringify(parseInput(shape.labels, patch.labels, 'ticket labels')));
      }
      sets.push('updated_at = ?');
      params.push(ctx.now().toISOString(), id);
      const row = guardWrite(
        'ticket',
        () =>
          c
            .prepare(`UPDATE ${T} SET ${sets.join(', ')} WHERE id = ? RETURNING ${columns()}`)
            .get(...params) as TicketDbRow | undefined,
      );
      return row && toTicket(row);
    },
    setType(id, change, onlyIf) {
      if (!hasSource())
        throw new DbError('invalid_input', 'this database has no ticket type source yet');
      const type = parseInput(TicketTypeSchema, change.type, 'ticket type');
      const source = parseInput(TicketTypeSourceSchema, change.typeSource, 'ticket type source');
      const reason =
        source === 'lead'
          ? parseInput(shape.typeReason, change.typeReason ?? null, 'ticket type reason')
          : null;
      const guard =
        onlyIf === undefined
          ? undefined
          : parseInput(TicketTypeSourceSchema, onlyIf, 'ticket type source');
      const row = guardWrite(
        'ticket',
        () =>
          c
            .prepare(
              `UPDATE ${T} SET type = ?, type_source = ?, type_reason = ?, updated_at = ?
               WHERE id = ?${guard === undefined ? '' : ' AND type_source = ?'}
               RETURNING ${columns()}`,
            )
            .get(
              type,
              source,
              reason,
              ctx.now().toISOString(),
              id,
              ...(guard === undefined ? [] : [guard]),
            ) as TicketDbRow | undefined,
      );
      return row && toTicket(row);
    },
    setStatus(id, status, update = {}) {
      const next = parseInput(TicketStatusSchema, status, 'ticket status');
      const from = statusGuard(TicketStatusSchema, update.from, 'ticket status');
      const sets = ['status = ?', 'updated_at = ?'];
      const params: unknown[] = [next, ctx.now().toISOString()];
      if (update.currentRunId !== undefined) {
        sets.push('current_run_id = ?');
        params.push(
          update.currentRunId === null
            ? null
            : parseInput(shape.currentRunId, update.currentRunId, 'ticket currentRunId'),
        );
      }
      let where = 'id = ?';
      params.push(id);
      if (from) {
        where += ` AND status IN (${placeholders(from.length)})`;
        params.push(...from);
      }
      const row = guardWrite(
        'ticket',
        () =>
          c
            .prepare(`UPDATE ${T} SET ${sets.join(', ')} WHERE ${where} RETURNING ${columns()}`)
            .get(...params) as TicketDbRow | undefined,
      );
      if (row) return toTicket(row);
      const current = currentStatus.get(id) as string | undefined;
      if (current === undefined) return undefined;
      throw new DbError('conflict', `ticket is ${current}, expected one of ${from?.join(', ')}`);
    },
    countForProject(projectId) {
      return countForProject.get(projectId) as number;
    },
  };
}
