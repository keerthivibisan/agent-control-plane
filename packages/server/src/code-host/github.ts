import { GitBranchNameSchema } from '@acp/core';
import {
  GitHubOwnerSchema,
  type CodeHostProvider,
  type PullRequestMergeMethod,
  type PullRequestState,
} from '@acp/core/api';
import { z } from 'zod';
import { CodeHostError, MESSAGES } from './errors.js';
import { repoSlug, type RemoteRepo } from './remote.js';
import type { CliResult, CliRunner } from './runner.js';

/**
 * One code host's CLI behind a small interface (ADR-0025 §1): GitHub through `gh` now, GitLab
 * through `glab` later. Every call is an argument array with `--flag=value` for text, so a title
 * or a branch can never be read as another option; the repository is always passed as
 * `owner/name` from `origin`, so the CLI never picks another remote.
 */

/** A pull request as the host reports it. */
export interface PullRequestInfo {
  number: number;
  url: string;
  state: PullRequestState;
  baseBranch: string;
  headBranch: string;
  /** When it was merged; null while open or when closed unmerged. */
  mergedAt: string | null;
  /** The commit the merge made on the base branch, when the host says. */
  mergeCommit: string | null;
}

export interface CreatePullRequestInput {
  base: string;
  head: string;
  title: string;
  /** A file holding the body (written by the service, removed after the call). */
  bodyFile: string;
  draft: boolean;
}

/**
 * What GitHub says about merging a pull request (G-G), read only after `gh pr merge` failed, to
 * say why in plain words. Each field is null when the host did not say.
 */
export interface MergeReadiness {
  state: PullRequestState;
  isDraft: boolean | null;
  /** `MERGEABLE`, `CONFLICTING` or `UNKNOWN` (still computing). */
  mergeable: string | null;
  /** E.g. `CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, `DRAFT`, `UNSTABLE`. */
  mergeStateStatus: string | null;
}

/** Which merge methods the repository allows (G-G); null when the host did not say. */
export type MergeMethodsAllowed = Record<PullRequestMergeMethod, boolean | null>;

/** An issue as `gh` reports it (ADR-0048 §5). Its text is the issue author's: untrusted data. */
export interface IssueInfo {
  number: number;
  title: string;
  /** Empty for a list (`gh issue list` is asked for no bodies); the issue's text for a view. */
  body: string;
  labels: string[];
  url: string;
  state: 'open' | 'closed';
}

export interface CodeHostCli {
  readonly provider: CodeHostProvider;
  /** E.g. `gh`. */
  readonly cliName: string;
  /** By exit code only; output is never read. */
  installed(cwd: string): Promise<boolean>;
  /** Logged in to the provider's host (`github.com`), by exit code only; output is never read. */
  loggedIn(cwd: string): Promise<boolean>;
  /** The repository's default branch; null when the host cannot tell. */
  defaultBranch(cwd: string, remote: RemoteRepo): Promise<string | null>;
  /** Open pull requests whose head is `head` (in this repository). */
  openForHead(cwd: string, remote: RemoteRepo, head: string): Promise<PullRequestInfo[]>;
  /** Creates the pull request; returns its number. */
  create(cwd: string, remote: RemoteRepo, input: CreatePullRequestInput): Promise<number>;
  view(cwd: string, remote: RemoteRepo, number: number): Promise<PullRequestInfo>;
  /** The logged-in account's name (`gh api user`), checked as a GitHub owner (ADR-0025 §7). */
  login(cwd: string): Promise<string>;
  /**
   * `gh repo create <target> --private|--public` (ADR-0025 §7): never `--source`, `--push` or
   * `--clone`, so nothing local is touched. Its output is not read; the exit code decides.
   */
  createRepository(cwd: string, target: string, visibility: 'private' | 'public'): Promise<void>;
  /**
   * `gh pr merge <number> --repo=<owner>/<name> --merge|--squash|--rebase [--delete-branch]`
   * (ADR-0025 §9). The caller runs it outside the project's checkout; the result is returned
   * as is (its output unread) for the caller to map.
   */
  merge(
    cwd: string,
    remote: RemoteRepo,
    number: number,
    method: PullRequestMergeMethod,
    deleteBranch: boolean,
  ): Promise<CliResult>;
  /** The pull request's merge state (`gh pr view --json`); null when it cannot be read. */
  mergeReadiness(cwd: string, remote: RemoteRepo, number: number): Promise<MergeReadiness | null>;
  /** The repository's allowed merge methods (`gh repo view --json`); null when unreadable. */
  mergeMethods(cwd: string, remote: RemoteRepo): Promise<MergeMethodsAllowed | null>;
  /**
   * The repository's open issues, newest first (ADR-0048 §5): a read, never a write. `label` null
   * lists every open issue. Bodies are not asked for.
   */
  listIssues(
    cwd: string,
    remote: RemoteRepo,
    options: { label: string | null; limit: number },
  ): Promise<IssueInfo[]>;
  /** One issue with its body (`gh issue view --json`); throws `gh-failed` when it cannot be read. */
  viewIssue(cwd: string, remote: RemoteRepo, number: number): Promise<IssueInfo>;
}

/** Time limits per command (ms): short checks, longer for calls that write on the host. */
export const GH_TIMEOUTS = {
  version: 10_000,
  auth: 15_000,
  user: 15_000,
  repo: 20_000,
  list: 30_000,
  create: 60_000,
  view: 30_000,
  /** `gh pr merge` writes on GitHub (and may delete the head branch there). */
  merge: 60_000,
  /** `gh issue list` and `gh issue view`: reads only. */
  issues: 30_000,
} as const;

/** Most bytes one issue read may give: 50 issues with titles and labels, or one 65k body. */
const ISSUE_OUTPUT_BYTES = 2 * 1024 * 1024;

const Commit = z.string().regex(/^[0-9a-f]{7,64}$/);
const PullUrl = z.string().url().max(500).startsWith('https://');
const State = z
  .string()
  .transform((s) => s.toLowerCase())
  .pipe(z.enum(['open', 'merged', 'closed']));

const RepoViewSchema = z.object({
  defaultBranchRef: z.object({ name: z.string() }).nullable().optional(),
});
const PullListSchema = z
  .array(
    z.object({
      number: z.number().int().positive(),
      url: PullUrl,
      state: State,
      baseRefName: GitBranchNameSchema,
      headRefName: GitBranchNameSchema,
    }),
  )
  .max(100);
const PullViewSchema = z.object({
  number: z.number().int().positive(),
  url: PullUrl,
  state: State,
  baseRefName: GitBranchNameSchema,
  headRefName: GitBranchNameSchema,
  mergedAt: z.string().nullable().optional(),
  mergeCommit: z.object({ oid: z.string() }).nullable().optional(),
});

const ReadinessSchema = z.object({
  state: State,
  isDraft: z.boolean().nullable().optional(),
  mergeable: z
    .string()
    .regex(/^[A-Z_]{1,40}$/)
    .nullable()
    .optional(),
  mergeStateStatus: z
    .string()
    .regex(/^[A-Z_]{1,40}$/)
    .nullable()
    .optional(),
});
const MethodsSchema = z.object({
  mergeCommitAllowed: z.boolean().nullable().optional(),
  squashMergeAllowed: z.boolean().nullable().optional(),
  rebaseMergeAllowed: z.boolean().nullable().optional(),
});

const IssueLabels = z.array(z.object({ name: z.string() })).max(200);
const IssueListSchema = z
  .array(
    z.object({
      number: z.number().int().positive(),
      title: z.string(),
      labels: IssueLabels,
      url: z.string().max(500),
    }),
  )
  .max(1000);
const IssueViewSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().optional(),
  labels: IssueLabels,
  url: z.string().max(500),
  state: z
    .string()
    .transform((v) => v.toLowerCase())
    .pipe(z.enum(['open', 'closed'])),
});

/** The one URL an issue of this repository has; anything else from the CLI is dropped. */
function issueUrlOk(url: string, slug: string, number: number): boolean {
  return url.toLowerCase() === `https://github.com/${slug}/issues/${number}`.toLowerCase();
}

function failed(result: CliResult, what: string): CodeHostError {
  if (result.notFound) return new CodeHostError('gh-not-installed', MESSAGES.notInstalled);
  if (result.timedOut) {
    return new CodeHostError('timeout', `GitHub did not answer in time (${what}); try again`);
  }
  const exit = result.exitCode === null ? 'no exit code' : `exit ${result.exitCode}`;
  return new CodeHostError(
    'gh-failed',
    `The GitHub CLI could not ${what} (${exit}); check gh in a terminal and try again`,
  );
}

function parseJson<T>(schema: z.ZodType<T>, stdout: string, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new CodeHostError('gh-failed', `The GitHub CLI gave an unreadable answer (${what})`);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new CodeHostError('gh-failed', `The GitHub CLI gave an unexpected answer (${what})`);
  }
  return parsed.data;
}

function toInfo(pr: z.infer<typeof PullViewSchema>): PullRequestInfo {
  const oid = pr.mergeCommit?.oid;
  return {
    number: pr.number,
    url: pr.url,
    state: pr.state,
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    mergedAt: pr.mergedAt ?? null,
    mergeCommit: oid !== undefined && Commit.safeParse(oid).success ? oid : null,
  };
}

export function createGitHubCli(run: CliRunner, command = 'gh'): CodeHostCli {
  const repoArg = (remote: RemoteRepo) => `--repo=${repoSlug(remote)}`;

  return {
    provider: 'github',
    cliName: 'gh',

    async installed(cwd) {
      const r = await run(command, ['--version'], { cwd, timeoutMs: GH_TIMEOUTS.version });
      return r.exitCode === 0;
    },

    async loggedIn(cwd) {
      // `ssh.github.com` and `www.github.com` remotes are github.com accounts too.
      const r = await run(command, ['auth', 'status', '--hostname=github.com'], {
        cwd,
        timeoutMs: GH_TIMEOUTS.auth,
      });
      return r.exitCode === 0;
    },

    async defaultBranch(cwd, remote) {
      const r = await run(command, ['repo', 'view', repoSlug(remote), '--json=defaultBranchRef'], {
        cwd,
        timeoutMs: GH_TIMEOUTS.repo,
        maxOutputBytes: 64 * 1024,
      });
      if (r.exitCode !== 0) return null;
      try {
        const name = parseJson(RepoViewSchema, r.stdout, 'repo view').defaultBranchRef?.name;
        return name !== undefined && GitBranchNameSchema.safeParse(name).success ? name : null;
      } catch {
        return null;
      }
    },

    async openForHead(cwd, remote, head) {
      const r = await run(
        command,
        [
          'pr',
          'list',
          repoArg(remote),
          `--head=${head}`,
          '--state=open',
          '--limit=20',
          '--json=number,url,state,baseRefName,headRefName',
        ],
        { cwd, timeoutMs: GH_TIMEOUTS.list, maxOutputBytes: 256 * 1024 },
      );
      if (r.exitCode !== 0) throw failed(r, 'list pull requests');
      return parseJson(PullListSchema, r.stdout, 'pr list')
        .filter((pr) => pr.headRefName === head)
        .map((pr) => ({
          number: pr.number,
          url: pr.url,
          state: pr.state,
          baseBranch: pr.baseRefName,
          headBranch: pr.headRefName,
          mergedAt: null,
          mergeCommit: null,
        }));
    },

    async create(cwd, remote, input) {
      const r = await run(
        command,
        [
          'pr',
          'create',
          repoArg(remote),
          `--base=${input.base}`,
          `--head=${input.head}`,
          `--title=${input.title}`,
          `--body-file=${input.bodyFile}`,
          ...(input.draft ? ['--draft'] : []),
        ],
        { cwd, timeoutMs: GH_TIMEOUTS.create, maxOutputBytes: 64 * 1024 },
      );
      if (r.exitCode !== 0) throw failed(r, 'open the pull request');
      // `gh pr create` prints the new pull request's URL; only its number is taken from it.
      const slug = repoSlug(remote).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(`/${slug}/pull/([1-9][0-9]{0,9})\\b`, 'i').exec(r.stdout);
      if (match?.[1] === undefined) {
        throw new CodeHostError(
          'gh-failed',
          'The GitHub CLI did not say which pull request it opened',
        );
      }
      return Number(match[1]);
    },

    async view(cwd, remote, number) {
      const r = await run(
        command,
        [
          'pr',
          'view',
          String(number),
          repoArg(remote),
          '--json=number,url,state,baseRefName,headRefName,mergedAt,mergeCommit',
        ],
        { cwd, timeoutMs: GH_TIMEOUTS.view, maxOutputBytes: 64 * 1024 },
      );
      if (r.exitCode !== 0) throw failed(r, 'read the pull request');
      const pr = toInfo(parseJson(PullViewSchema, r.stdout, 'pr view'));
      if (pr.number !== number) {
        throw new CodeHostError('gh-failed', 'The GitHub CLI answered for another pull request');
      }
      return pr;
    },

    async login(cwd) {
      const r = await run(command, ['api', '--hostname=github.com', 'user', '--jq=.login'], {
        cwd,
        timeoutMs: GH_TIMEOUTS.user,
        maxOutputBytes: 4 * 1024,
      });
      if (r.exitCode !== 0) throw failed(r, 'read your GitHub account name');
      const login = GitHubOwnerSchema.safeParse(r.stdout.trim());
      if (!login.success) {
        throw new CodeHostError('gh-failed', 'The GitHub CLI gave an unexpected account name');
      }
      return login.data;
    },

    async createRepository(cwd, target, visibility) {
      const r = await run(command, ['repo', 'create', target, `--${visibility}`], {
        cwd,
        timeoutMs: GH_TIMEOUTS.create,
        maxOutputBytes: 64 * 1024,
      });
      if (r.exitCode === 0) return;
      if (r.notFound) throw new CodeHostError('code_host_not_ready', MESSAGES.createNotInstalled);
      if (r.timedOut) {
        throw new CodeHostError(
          'timeout',
          'GitHub did not answer in time, so the repository may or may not exist now. Look on GitHub: if it is there, connect it as an existing repository.',
        );
      }
      // gh's own words (stdout or stderr) are never shown: one plain sentence instead.
      throw new CodeHostError('repository_create_failed', MESSAGES.createFailed);
    },

    merge(cwd, remote, number, method, deleteBranch) {
      return run(
        command,
        [
          'pr',
          'merge',
          String(number),
          repoArg(remote),
          `--${method}`,
          ...(deleteBranch ? ['--delete-branch'] : []),
        ],
        { cwd, timeoutMs: GH_TIMEOUTS.merge, maxOutputBytes: 64 * 1024 },
      );
    },

    async mergeReadiness(cwd, remote, number) {
      const r = await run(
        command,
        [
          'pr',
          'view',
          String(number),
          repoArg(remote),
          '--json=state,isDraft,mergeable,mergeStateStatus',
        ],
        { cwd, timeoutMs: GH_TIMEOUTS.view, maxOutputBytes: 16 * 1024 },
      );
      if (r.exitCode !== 0) return null;
      try {
        const v = parseJson(ReadinessSchema, r.stdout, 'pr view');
        return {
          state: v.state,
          isDraft: v.isDraft ?? null,
          mergeable: v.mergeable ?? null,
          mergeStateStatus: v.mergeStateStatus ?? null,
        };
      } catch {
        return null;
      }
    },

    async listIssues(cwd, remote, options) {
      const r = await run(
        command,
        [
          'issue',
          'list',
          repoArg(remote),
          '--state=open',
          ...(options.label === null ? [] : [`--label=${options.label}`]),
          `--limit=${options.limit}`,
          '--json=number,title,labels,url',
        ],
        { cwd, timeoutMs: GH_TIMEOUTS.issues, maxOutputBytes: ISSUE_OUTPUT_BYTES },
      );
      if (r.exitCode !== 0) throw failed(r, 'list issues');
      const slug = repoSlug(remote);
      return parseJson(IssueListSchema, r.stdout, 'issue list')
        .filter((i) => issueUrlOk(i.url, slug, i.number))
        .map((i) => ({
          number: i.number,
          title: i.title,
          body: '',
          labels: i.labels.map((l) => l.name),
          url: i.url,
          state: 'open' as const,
        }));
    },

    async viewIssue(cwd, remote, number) {
      const r = await run(
        command,
        [
          'issue',
          'view',
          String(number),
          repoArg(remote),
          '--json=number,title,body,labels,url,state',
        ],
        { cwd, timeoutMs: GH_TIMEOUTS.issues, maxOutputBytes: ISSUE_OUTPUT_BYTES },
      );
      if (r.exitCode !== 0) throw failed(r, 'read the issue');
      const issue = parseJson(IssueViewSchema, r.stdout, 'issue view');
      if (issue.number !== number || !issueUrlOk(issue.url, repoSlug(remote), number)) {
        // A pull request's number answers with a pull request URL, and a moved issue with another.
        throw new CodeHostError('gh-failed', 'The GitHub CLI answered for another issue');
      }
      return {
        number,
        title: issue.title,
        body: issue.body ?? '',
        labels: issue.labels.map((l) => l.name),
        url: issue.url,
        state: issue.state,
      };
    },

    async mergeMethods(cwd, remote) {
      const r = await run(
        command,
        [
          'repo',
          'view',
          repoSlug(remote),
          '--json=mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed',
        ],
        { cwd, timeoutMs: GH_TIMEOUTS.repo, maxOutputBytes: 16 * 1024 },
      );
      if (r.exitCode !== 0) return null;
      try {
        const v = parseJson(MethodsSchema, r.stdout, 'repo view');
        return {
          merge: v.mergeCommitAllowed ?? null,
          squash: v.squashMergeAllowed ?? null,
          rebase: v.rebaseMergeAllowed ?? null,
        };
      } catch {
        return null;
      }
    },
  };
}
