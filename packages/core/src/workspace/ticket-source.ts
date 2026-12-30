import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import { InternalIdSchema } from './project-lead.js';

/**
 * ADR-0048 §5, §6: where a ticket came from, and a project's intake of GitHub issues. Read only:
 * ACP reads issues with the owner's `gh` login and writes nothing to them. No token is part of any
 * of these shapes; ACP never stores one.
 */

/**
 * The name part of a repository: letters, digits, `.`, `_` and `-`, but never `.` or `..` alone,
 * which GitHub forbids and which would be a path step in a `--repo` argument or a URL.
 */
const REPO_PART = '(?!\\.{1,2}(?:/|$))[A-Za-z0-9._-]{1,100}';
const OWNER_PART = '[A-Za-z0-9][A-Za-z0-9-]{0,38}';

/** `owner/name` of a GitHub repository, as the code host status gives it. */
export const GitHubRepoNameSchema = z
  .string()
  .min(3)
  .max(200)
  .regex(new RegExp(`^${OWNER_PART}/${REPO_PART}$`), 'a repository as owner/name');

/** An issue's URL: only `https://github.com/<owner>/<name>/issues/<number>`. */
export const GitHubIssueUrlSchema = z
  .string()
  .max(400)
  .regex(
    new RegExp(`^https://github\\.com/${OWNER_PART}/${REPO_PART}/issues/[1-9][0-9]{0,9}$`),
    'a GitHub issue URL',
  );

/** GitHub's longest label name, in characters. */
export const GITHUB_LABEL_MAX_CHARS = 50;
/** GitHub's longest issue title, in characters. */
export const GITHUB_ISSUE_TITLE_MAX_CHARS = 256;

/**
 * A GitHub label as GitHub allows it (up to 50 characters), for the intake filter and the issue
 * list. A ticket's own labels are shorter (`TicketLabelSchema`, 30): the import cuts a longer one
 * to that cap, so the list can show every real label.
 */
export const GitHubLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(GITHUB_LABEL_MAX_CHARS)
  // A control character (a NUL above all) cannot be in a label, and a process cannot be started
  // with one in an argument: refuse it here, as a 400, rather than fail later.
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'A label cannot hold a control character');

export const IssueNumberSchema = z.number().int().min(1).max(9_999_999_999);

/** A ticket's link to one issue. Unique per project and issue, so importing twice makes one ticket. */
export const TicketSourceSchema = z.strictObject({
  ticketId: InternalIdSchema,
  provider: z.literal('github'),
  repo: GitHubRepoNameSchema,
  number: IssueNumberSchema,
  url: GitHubIssueUrlSchema,
  /** `import` (made from the issue), `link` (the owner linked an existing ticket), `intake`. */
  via: z.enum(['import', 'link', 'intake']),
  createdAt: IsoTimestampSchema,
});
export type TicketSource = z.infer<typeof TicketSourceSchema>;

/** The least, default and most minutes between two intake reads. */
export const INTAKE_MIN_INTERVAL_MINUTES = 5;
export const INTAKE_DEFAULT_INTERVAL_MINUTES = 15;
export const INTAKE_MAX_INTERVAL_MINUTES = 24 * 60;
/** Most issues one read (a click or the timer) lists. */
export const INTAKE_MAX_ISSUES_PER_READ = 50;

/**
 * A project's intake (ADR-0048 §6): off by default. With it on, a timer reads the open issues with
 * `label` every `intervalMinutes`. `autoQueue` is the owner's standing consent that each newly
 * imported issue gets a start request; off, imported tickets wait in the Backlog.
 */
export const IntakeSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  source: z.literal('github'),
  label: GitHubLabelSchema,
  intervalMinutes: z
    .number()
    .int()
    .min(INTAKE_MIN_INTERVAL_MINUTES)
    .max(INTAKE_MAX_INTERVAL_MINUTES),
  autoQueue: z.boolean(),
});
export type IntakeSettings = z.infer<typeof IntakeSettingsSchema>;
