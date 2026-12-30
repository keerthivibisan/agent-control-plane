import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import { InternalIdSchema } from '../workspace/project-lead.js';
import {
  GITHUB_ISSUE_TITLE_MAX_CHARS,
  GitHubIssueUrlSchema,
  GitHubLabelSchema,
  GitHubRepoNameSchema,
  INTAKE_MAX_ISSUES_PER_READ,
  IntakeSettingsSchema,
  IssueNumberSchema,
  TicketSourceSchema,
} from '../workspace/ticket-source.js';
import { TicketKeySchema } from '../workspace/workspace.js';

/**
 * ADR-0048 §5, §6: the HTTP contract of GitHub issues as a ticket source and of a project's
 * intake. Read only: nothing here writes to GitHub, and no shape carries a token. An issue's title
 * is the issue author's text: the board caps it as a ticket title and every brief quotes it as
 * data. The body is not listed here; it becomes the ticket's description on import.
 */

/**
 * One open issue as `GET /api/projects/:id/issues` lists it: its title and labels as GitHub has
 * them (up to 256 and 50 characters), so one long label never breaks the list. The import cuts the
 * title to the ticket title cap (200) and each label to the ticket label cap (30), keeping at most
 * 10 labels.
 */
export const GitHubIssueDtoSchema = z.strictObject({
  number: IssueNumberSchema,
  title: z.string().min(1).max(GITHUB_ISSUE_TITLE_MAX_CHARS),
  labels: z.array(GitHubLabelSchema).max(100),
  url: GitHubIssueUrlSchema,
  /** The ticket already made from or linked to it; null when none. */
  ticketKey: TicketKeySchema.nullable(),
});
export type GitHubIssueDto = z.infer<typeof GitHubIssueDtoSchema>;

/** `GET /api/projects/:id/issues?label=`. `problem`: `gh` missing or logged out, in plain words. */
export const GitHubIssueListDtoSchema = z.strictObject({
  repo: GitHubRepoNameSchema.nullable(),
  label: GitHubLabelSchema.nullable(),
  issues: z.array(GitHubIssueDtoSchema).max(INTAKE_MAX_ISSUES_PER_READ),
  problem: z.string().min(1).max(300).nullable(),
});
export type GitHubIssueListDto = z.infer<typeof GitHubIssueListDtoSchema>;

/** `POST /api/projects/:id/issues/import` (CSRF): the picked issues become Backlog tickets. */
export const ImportIssuesRequestSchema = z.strictObject({
  numbers: z
    .array(IssueNumberSchema)
    .min(1)
    .max(INTAKE_MAX_ISSUES_PER_READ)
    .refine((n) => new Set(n).size === n.length, 'lists an issue twice'),
});
export type ImportIssuesRequest = z.infer<typeof ImportIssuesRequestSchema>;

/**
 * What an import did, per issue: `created` a ticket, found the one already made (`existing`), or
 * `refused` it (closed, gone, no longer carries the label) with the reason in plain words. One
 * refused issue never fails the others.
 */
export const ImportIssueResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    number: IssueNumberSchema,
    outcome: z.literal('created'),
    ticketKey: TicketKeySchema,
  }),
  z.strictObject({
    number: IssueNumberSchema,
    outcome: z.literal('existing'),
    ticketKey: TicketKeySchema,
  }),
  z.strictObject({
    number: IssueNumberSchema,
    outcome: z.literal('refused'),
    problem: z.string().min(1).max(300),
  }),
]);
export type ImportIssueResult = z.infer<typeof ImportIssueResultSchema>;

export const ImportIssuesResultDtoSchema = z.strictObject({
  results: z.array(ImportIssueResultSchema).max(INTAKE_MAX_ISSUES_PER_READ),
});
export type ImportIssuesResultDto = z.infer<typeof ImportIssuesResultDtoSchema>;

/** `POST /api/tickets/:id/source` (CSRF): links an existing ticket to an issue of the origin. */
export const LinkTicketSourceRequestSchema = z.strictObject({ number: IssueNumberSchema });
export type LinkTicketSourceRequest = z.infer<typeof LinkTicketSourceRequestSchema>;

export const TicketSourceDtoSchema = TicketSourceSchema;
export type TicketSourceDto = z.infer<typeof TicketSourceDtoSchema>;

/** `PUT /api/projects/:id/intake` (CSRF, the owner only). */
export const PutIntakeRequestSchema = IntakeSettingsSchema;
export type PutIntakeRequest = z.infer<typeof PutIntakeRequestSchema>;

/** `GET /api/projects/:id/intake`: the settings and how the timer is doing. Counts only. */
export const IntakeDtoSchema = z.strictObject({
  projectId: InternalIdSchema,
  /** Null: never set (intake off). */
  settings: IntakeSettingsSchema.nullable(),
  lastReadAt: IsoTimestampSchema.nullable(),
  /** Reads that failed in a row; the Board shows it. */
  failures: z.number().int().nonnegative(),
  lastProblem: z.string().min(1).max(300).nullable(),
});
export type IntakeDto = z.infer<typeof IntakeDtoSchema>;
