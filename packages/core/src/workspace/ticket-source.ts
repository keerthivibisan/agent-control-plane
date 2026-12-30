import { z } from 'zod';
import { IsoTimestampSchema } from '../domain/time.js';
import { TicketLabelSchema } from './workspace.js';

/**
 * ADR-0048 §5, §6: where a ticket came from, and a project's intake of GitHub issues. Read only:
 * ACP reads issues with the owner's `gh` login and writes nothing to them. No token is part of any
 * of these shapes; ACP never stores one.
 */

/** `owner/name` of a GitHub repository, as the code host status gives it. */
export const GitHubRepoNameSchema = z
  .string()
  .min(3)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/, 'a repository as owner/name');

/** An issue's URL: only `https://github.com/<owner>/<name>/issues/<number>`. */
export const GitHubIssueUrlSchema = z
  .string()
  .max(400)
  .regex(
    /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}\/issues\/[1-9][0-9]{0,9}$/,
    'a GitHub issue URL',
  );

export const IssueNumberSchema = z.number().int().min(1).max(9_999_999_999);

/** A ticket's link to one issue. Unique per project and issue, so importing twice makes one ticket. */
export const TicketSourceSchema = z.strictObject({
  ticketId: z.string().min(1),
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
  label: TicketLabelSchema,
  intervalMinutes: z
    .number()
    .int()
    .min(INTAKE_MIN_INTERVAL_MINUTES)
    .max(INTAKE_MAX_INTERVAL_MINUTES),
  autoQueue: z.boolean(),
});
export type IntakeSettings = z.infer<typeof IntakeSettingsSchema>;
