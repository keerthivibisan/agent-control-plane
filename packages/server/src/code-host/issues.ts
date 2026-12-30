import {
  GITHUB_ISSUE_TITLE_MAX_CHARS,
  GitHubLabelSchema,
  INTAKE_MAX_ISSUES_PER_READ,
  type TicketSource,
} from '@acp/core';
import {
  GitHubIssueListDtoSchema,
  ImportIssuesRequestSchema,
  ImportIssuesResultDtoSchema,
  LinkTicketSourceRequestSchema,
  type GitHubIssueListDto,
  type ImportIssueResult,
  type ImportIssuesResultDto,
  type TicketSourceDto,
} from '@acp/core/api';
import { DbError, type TicketSourcesRepository } from '@acp/db';
import { HttpError, badRequest, notFound } from '../errors.js';
import { silentLogger, type Logger } from '../logger.js';
import { CodeHostError, codeHostHttpError } from './errors.js';
import type { IssueInfo } from './github.js';
import type { CodeHostService } from './service.js';

/**
 * GitHub issues as a ticket source (ADR-0048 §5, 0.7.0 P9). Three owner actions, each on a click:
 * list the origin's open issues, import picked ones as Backlog tickets, link an existing ticket to
 * one. Everything towards GitHub is a read through the owner's own `gh` login (ADR-0025): nothing
 * is written to an issue, no token is read, stored or logged, and no timer runs here (the timer
 * is P10's, ADR-0048 §6). The one thing that goes back is "Closes #n" in the body of a pull request
 * the owner opens (the code host service adds it).
 *
 * An issue's title, labels and body are the issue author's text: untrusted data. They are cut to
 * the ticket's own caps on the way in, and every brief quotes a ticket's text as data (ADR-0044),
 * so nothing here interprets them. Logs carry ids, counts and codes only, never issue text.
 */

/** The ticket caps (core's `CreateTicketRequestSchema`): the import cuts to these. */
export const TICKET_TITLE_MAX_CHARS = 200;
export const TICKET_DESCRIPTION_MAX_CHARS = 20_000;
export const TICKET_LABEL_MAX_CHARS = 30;
export const TICKET_LABELS_MAX = 10;

export interface IssuesTicketsPort {
  /** Makes the Backlog ticket (the board's own `createTicket`: its caps, its notice). */
  create(
    projectId: string,
    body: { title: string; description: string; labels: string[] },
  ): Promise<{ id: string; key: string }>;
  /** A ticket's project and key; undefined when it does not exist. */
  find(ticketId: string): { id: string; projectId: string; key: string } | undefined;
}

export interface ProjectIssuesDeps {
  codeHost: Pick<CodeHostService, 'issueRepository' | 'listIssues' | 'readIssue'>;
  /** The registered project's folder; undefined for an unknown project. */
  projectRootOf: (projectId: string) => string | undefined;
  tickets: IssuesTicketsPort;
  sources: Pick<TicketSourcesRepository, 'insert' | 'getByTicket' | 'getByIssue' | 'listByProject'>;
  logger?: Logger;
}

export interface ProjectIssues {
  /** `GET /api/projects/:id/issues?label=`: never throws for `gh` trouble; `problem` says it. */
  list(projectId: string, label: string | undefined): Promise<GitHubIssueListDto>;
  /** `POST /api/projects/:id/issues/import`: one result per picked issue. */
  importIssues(projectId: string, body: unknown): Promise<ImportIssuesResultDto>;
  /** `POST /api/tickets/:id/source`: links an existing ticket to one issue of the origin. */
  link(ticketId: string, body: unknown): Promise<TicketSourceDto>;
}

/** Cuts to `max` characters without splitting a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** One line of plain text: control characters and runs of white space become one space. */
export function oneLine(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  return cutText(text.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim(), max);
}

/** The ticket title of an issue: one line, at most 200 characters, never empty. */
export function ticketTitleOf(issue: Pick<IssueInfo, 'number' | 'title'>): string {
  const title = oneLine(issue.title, TICKET_TITLE_MAX_CHARS);
  return title === '' ? `GitHub issue #${issue.number}` : title;
}

/** At most 10 labels of at most 30 characters, in GitHub's order, without repeats. */
export function ticketLabelsOf(labels: readonly string[]): string[] {
  const out: string[] = [];
  for (const label of labels) {
    const cut = oneLine(label, TICKET_LABEL_MAX_CHARS);
    if (cut !== '' && !out.includes(cut)) out.push(cut);
    if (out.length === TICKET_LABELS_MAX) break;
  }
  return out;
}

/**
 * The ticket's description: one line saying where it came from, then the issue's body, cut so the
 * whole stays inside the ticket's cap. The body keeps its line breaks and loses only NUL bytes.
 */
export function ticketDescriptionOf(repo: string, issue: IssueInfo): string {
  const head = `From GitHub issue ${repo}#${issue.number}: ${issue.url}`;
  const body = issue.body.replace(/\0/g, '').replace(/\r\n?/g, '\n').trim();
  if (body === '') return head;
  return `${head}\n\n${cutText(body, TICKET_DESCRIPTION_MAX_CHARS - head.length - 2)}`;
}

/** The labels as the list shows them: GitHub's own, up to 50 characters, single line. */
function listLabelsOf(labels: readonly string[]): string[] {
  const out: string[] = [];
  for (const label of labels) {
    const clean = oneLine(label, 50);
    if (GitHubLabelSchema.safeParse(clean).success && !out.includes(clean)) out.push(clean);
  }
  return out.slice(0, 100);
}

const PLAIN = {
  timeout: 'GitHub did not answer in time. Try again.',
  failed: 'The GitHub CLI could not read the issue. Check gh in a terminal and try again.',
  closed: 'The issue is closed.',
} as const;

function plainProblem(error: CodeHostError): string {
  return error.message.length > 300 ? error.message.slice(0, 299) : error.message;
}

/** One writer at a time per project, so two clicks on Import never make two tickets. */
function keyedLock() {
  const tails = new Map<string, Promise<unknown>>();
  return async function locked<T>(key: string, job: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    const run = previous.then(job, job);
    const tail = run.catch(() => undefined);
    tails.set(key, tail);
    try {
      return await run;
    } finally {
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}

export function createProjectIssues(deps: ProjectIssuesDeps): ProjectIssues {
  const logger = deps.logger ?? silentLogger;
  const locked = keyedLock();

  function rootOf(projectId: string): string {
    const root = deps.projectRootOf(projectId);
    if (root === undefined) throw notFound('Project not found');
    return root;
  }

  function keyOf(ticketId: string): string | undefined {
    return deps.tickets.find(ticketId)?.key;
  }

  /** The record as the contract shows it (no project id). */
  function asDto(source: TicketSource & { projectId?: string }): TicketSourceDto {
    return {
      ticketId: source.ticketId,
      provider: source.provider,
      repo: source.repo,
      number: source.number,
      url: source.url,
      via: source.via,
      createdAt: source.createdAt,
    };
  }

  return {
    async list(projectId, labelInput) {
      const root = rootOf(projectId);
      let label: string | null = null;
      if (labelInput !== undefined && labelInput.trim() !== '') {
        const parsed = GitHubLabelSchema.safeParse(labelInput);
        if (!parsed.success) throw badRequest('The label is not a GitHub label', 'invalid_request');
        label = parsed.data;
      }
      const empty = { repo: null, label, issues: [] };
      try {
        const { repo, issues } = await deps.codeHost.listIssues(root, {
          label,
          limit: INTAKE_MAX_ISSUES_PER_READ,
        });
        const known = new Map(
          deps.sources
            .listByProject(projectId)
            .filter((s) => s.repo.toLowerCase() === repo.toLowerCase())
            .map((s) => [s.number, s.ticketId] as const),
        );
        const rows = issues.slice(0, INTAKE_MAX_ISSUES_PER_READ).map((issue) => {
          const ticketId = known.get(issue.number);
          return {
            number: issue.number,
            title: oneLine(issue.title, GITHUB_ISSUE_TITLE_MAX_CHARS) || `Issue #${issue.number}`,
            labels: listLabelsOf(issue.labels),
            url: issue.url,
            ticketKey: ticketId === undefined ? null : (keyOf(ticketId) ?? null),
          };
        });
        logger.log('info', 'github issues listed', { projectId, count: rows.length });
        return GitHubIssueListDtoSchema.parse({ repo, label, issues: rows, problem: null });
      } catch (error) {
        if (!(error instanceof CodeHostError)) throw error;
        logger.log('info', 'github issues not listed', { projectId, code: error.code });
        return GitHubIssueListDtoSchema.parse({ ...empty, problem: plainProblem(error) });
      }
    },

    async importIssues(projectId, body) {
      const root = rootOf(projectId);
      const { numbers } = ImportIssuesRequestSchema.parse(body);
      return locked(projectId, async () => {
        let repo: string;
        try {
          repo = await deps.codeHost.issueRepository(root);
        } catch (error) {
          if (error instanceof CodeHostError) throw codeHostHttpError(error);
          throw error;
        }
        const results: ImportIssueResult[] = [];
        for (const number of numbers) {
          const existing = deps.sources.getByIssue(projectId, repo, number);
          const existingKey = existing === undefined ? undefined : keyOf(existing.ticketId);
          if (existing !== undefined && existingKey !== undefined) {
            results.push({ number, outcome: 'existing', ticketKey: existingKey });
            continue;
          }
          let issue: IssueInfo;
          try {
            issue = await deps.codeHost.readIssue(root, number);
          } catch (error) {
            if (!(error instanceof CodeHostError)) throw error;
            if (error.code === 'gh-not-installed' || error.code === 'gh-not-logged-in') {
              throw codeHostHttpError(error);
            }
            results.push({
              number,
              outcome: 'refused',
              problem: error.code === 'timeout' ? PLAIN.timeout : PLAIN.failed,
            });
            continue;
          }
          if (issue.state !== 'open') {
            results.push({ number, outcome: 'refused', problem: PLAIN.closed });
            continue;
          }
          const ticket = await deps.tickets.create(projectId, {
            title: ticketTitleOf(issue),
            description: ticketDescriptionOf(repo, issue),
            labels: ticketLabelsOf(issue.labels),
          });
          deps.sources.insert({
            ticketId: ticket.id,
            repo,
            number,
            url: issue.url,
            via: 'import',
          });
          results.push({ number, outcome: 'created', ticketKey: ticket.key });
        }
        logger.log('info', 'github issues imported', {
          projectId,
          picked: numbers.length,
          created: results.filter((r) => r.outcome === 'created').length,
          existing: results.filter((r) => r.outcome === 'existing').length,
          refused: results.filter((r) => r.outcome === 'refused').length,
        });
        return ImportIssuesResultDtoSchema.parse({ results });
      });
    },

    async link(ticketId, body) {
      const ticket = deps.tickets.find(ticketId);
      if (ticket === undefined) throw notFound('Ticket not found');
      const { number } = LinkTicketSourceRequestSchema.parse(body);
      const root = rootOf(ticket.projectId);
      return locked(ticket.projectId, async () => {
        if (deps.sources.getByTicket(ticketId) !== undefined) {
          throw new HttpError(
            409,
            'ticket_has_source',
            `${ticket.key} is already linked to a GitHub issue`,
          );
        }
        let repo: string;
        let issue: IssueInfo;
        try {
          repo = await deps.codeHost.issueRepository(root);
          issue = await deps.codeHost.readIssue(root, number);
        } catch (error) {
          if (error instanceof CodeHostError) throw codeHostHttpError(error);
          throw error;
        }
        const taken = deps.sources.getByIssue(ticket.projectId, repo, number);
        if (taken !== undefined) {
          const by = keyOf(taken.ticketId);
          throw new HttpError(
            409,
            'issue_already_linked',
            by === undefined
              ? `Issue #${number} already has a ticket`
              : `Issue #${number} already has a ticket: ${by}`,
          );
        }
        try {
          const saved = deps.sources.insert({
            ticketId,
            repo,
            number,
            url: issue.url,
            via: 'link',
          });
          logger.log('info', 'ticket linked to a github issue', { ticketId, number });
          return asDto(saved);
        } catch (error) {
          if (error instanceof DbError && error.code === 'conflict') {
            throw new HttpError(
              409,
              'issue_already_linked',
              `Issue #${number} already has a ticket`,
            );
          }
          throw error;
        }
      });
    },
  };
}
