import { TicketSourceSchema, type TicketSource } from '@acp/core';
import { DbError } from '../../errors.js';
import type { RepositoryContext } from '../../internal/context.js';
import { lazy } from '../../internal/lazy.js';
import { parseInput, parseStored, storedTimestamp } from '../../internal/validate.js';
import { guardWrite } from '../orchestration/shared.js';

/** One ticket's link to a GitHub issue (ADR-0048 §5, migration 0030). */
export interface TicketSourceRecord extends TicketSource {
  projectId: string;
}

export interface TicketSourceInsert {
  ticketId: string;
  provider?: 'github';
  repo: string;
  number: number;
  url: string;
  via: TicketSource['via'];
}

export interface TicketSourcesRepository {
  /**
   * Links the ticket to the issue. `not_found` for an unknown ticket, `conflict` when the ticket
   * already has a source or the project already has a ticket for that issue, `invalid_input` for
   * a shape the contract refuses.
   */
  insert(input: TicketSourceInsert): TicketSourceRecord;
  getByTicket(ticketId: string): TicketSourceRecord | undefined;
  /** The ticket made from or linked to the issue in this project, if any. */
  getByIssue(projectId: string, repo: string, number: number): TicketSourceRecord | undefined;
  /** Every source of a project, oldest first (the issue list marks the issues it already has). */
  listByProject(projectId: string): TicketSourceRecord[];
}

interface SourceDbRow {
  ticket_id: string;
  project_id: string;
  provider: string;
  repo: string;
  number: number;
  url: string;
  via: string;
  created_at: string;
}

const T = 'ticket_sources';
const COLUMNS = 'ticket_id, project_id, provider, repo, number, url, via, created_at';

function toRecord(row: SourceDbRow): TicketSourceRecord {
  const source = parseStored(
    TicketSourceSchema,
    {
      ticketId: row.ticket_id,
      provider: row.provider,
      repo: row.repo,
      number: row.number,
      url: row.url,
      via: row.via,
      createdAt: storedTimestamp(row.created_at, T, 'created_at'),
    },
    T,
    'row',
  );
  return { ...source, projectId: row.project_id };
}

export function createTicketSourcesRepository(ctx: RepositoryContext): TicketSourcesRepository {
  const c = ctx.connection;
  // The project comes from the ticket itself, so a row can never name another project's ticket.
  const insert = lazy(() =>
    c.prepare(
      `INSERT INTO ${T} (${COLUMNS})
       SELECT id, project_id, ?, ?, ?, ?, ?, ? FROM tickets WHERE id = ?
       RETURNING ${COLUMNS}`,
    ),
  );
  const byTicket = lazy(() => c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE ticket_id = ?`));
  const byIssue = lazy(() =>
    c.prepare(
      `SELECT ${COLUMNS} FROM ${T}
       WHERE project_id = ? AND provider = 'github' AND repo = ? AND number = ?`,
    ),
  );
  const byProject = lazy(() =>
    c.prepare(`SELECT ${COLUMNS} FROM ${T} WHERE project_id = ? ORDER BY created_at, ticket_id`),
  );

  return {
    insert(input) {
      const at = ctx.now().toISOString();
      // The contract validates the shape (repo, issue URL, number); `projectId` is filled below.
      const checked = parseInput(
        TicketSourceSchema,
        { ...input, provider: input.provider ?? 'github', createdAt: at },
        'ticket source',
      );
      const row = guardWrite('ticket source', () =>
        insert().get(
          checked.provider,
          checked.repo,
          checked.number,
          checked.url,
          checked.via,
          at,
          checked.ticketId,
        ),
      ) as SourceDbRow | undefined;
      if (row === undefined) throw new DbError('not_found', 'ticket source: no such ticket');
      return toRecord(row);
    },
    getByTicket(ticketId) {
      const row = byTicket().get(ticketId) as SourceDbRow | undefined;
      return row === undefined ? undefined : toRecord(row);
    },
    getByIssue(projectId, repo, number) {
      const row = byIssue().get(projectId, repo, number) as SourceDbRow | undefined;
      return row === undefined ? undefined : toRecord(row);
    },
    listByProject(projectId) {
      return (byProject().all(projectId) as SourceDbRow[]).map(toRecord);
    },
  };
}
