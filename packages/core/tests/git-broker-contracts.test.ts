import { describe, expect, it } from 'vitest';
import {
  GIT_ANCHORS,
  GIT_BROKER_MAX_PATHS,
  GIT_BROKER_TOOL_NAMES,
  LEAD_ROLE_TOOL_NAMES,
  LEAD_TOOL_NAMES,
  GIT_BROKER_MAX_PATH_LENGTH,
  GIT_BROKER_REFUSALS,
  GIT_BROKER_REFUSAL_TEXT,
  GIT_COMPARISONS,
  GitCommitIdSchema,
  GitDiffInputSchema,
  GitDiffToolInputSchema,
  GitDiffResultSchema,
  GitLiteralPathSchema,
  GitLogInputSchema,
  GitLogToolInputSchema,
  GitShowInputSchema,
  GitShowToolInputSchema,
  GitStatusInputSchema,
  GitStatusToolInputSchema,
  GitStatusResultSchema,
  isLiteralRepoPath,
} from '../src/index.js';

/*
 * ADR-0043: the git broker's contracts. Inputs are closed and literal: no flag, ref, run id or
 * pathspec magic gets through. Synthetic values only.
 */

const VIEW = 'view-1';
const COMMIT = 'a'.repeat(40);

describe('literal repository paths', () => {
  it.each([
    'README.md',
    'src/deep/er/file.ts',
    'with space/ünï.txt',
    '-leading-dash',
    'src/-x',
    '*.ts', // a glob character is a file name here, not a pattern
    'a[1].txt',
    '.github/workflows/ci.yml',
    '.gitignore',
    '.gitattributes',
    'name:with:colons',
    'trailing.dot.',
  ])('accepts %j', (path) => {
    expect(isLiteralRepoPath(path)).toBe(true);
    expect(GitLiteralPathSchema.safeParse(path).success).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['absolute', '/etc/passwd'],
    ['drive letter', 'C:/Windows'],
    ['drive letter, relative form', 'c:file'],
    ['backslash', 'src\\file.ts'],
    ['parent segment', '../secret'],
    ['parent segment in the middle', 'src/../../secret'],
    ['parent segment at the end', 'src/..'],
    ['current-folder segment', './file'],
    ['current-folder segment in the middle', 'src/./file'],
    ['empty segment', 'src//file'],
    ['trailing slash', 'src/'],
    ['NUL', 'file\0.txt'],
    ['newline', 'file\n.txt'],
    ['control character', 'file\u0007.txt'],
    ['DEL', 'file\u007f.txt'],
    ['pathspec magic', ':(top)file'],
    ['pathspec exclude shorthand', ':!file'],
    ['pathspec glob magic', ':(glob)**/x'],
    ['git folder', '.git/config'],
    ['git folder, other case', '.GIT/config'],
    ['git folder alone', '.git'],
    ['too long', `${'a'.repeat(GIT_BROKER_MAX_PATH_LENGTH)}x`],
  ])('refuses %s', (_name, path) => {
    expect(isLiteralRepoPath(path)).toBe(false);
    expect(GitLiteralPathSchema.safeParse(path).success).toBe(false);
  });

  it('allows a nested folder called .git only where git itself would not read it as the repository', () => {
    // Only the first segment is the repository's own git folder; a vendored `.git` deeper down is
    // data. (The snapshot never contains one: the extractor leaves `.git` out at every level.)
    expect(isLiteralRepoPath('vendor/.git/HEAD')).toBe(true);
  });
});

describe('commit ids', () => {
  it.each([COMMIT, 'f'.repeat(64)])('accepts the full id %s', (id) => {
    expect(GitCommitIdSchema.safeParse(id).success).toBe(true);
  });

  it.each([
    ['HEAD', 'HEAD'],
    ['a branch', 'main'],
    ['a prefix', 'abc1234'],
    ['a relative revision', `${COMMIT}~1`],
    ['a range', `${COMMIT}..${COMMIT}`],
    ['a ref with a path', `${COMMIT}:README.md`],
    ['upper case', 'A'.repeat(40)],
    ['an option', '--all'],
    ['a 41-digit id', 'a'.repeat(41)],
  ])('refuses %s', (_name, id) => {
    expect(GitCommitIdSchema.safeParse(id).success).toBe(false);
  });
});

describe('tool inputs', () => {
  it('accepts a minimal git_status, git_diff, git_log and git_show', () => {
    expect(GitStatusInputSchema.safeParse({ viewId: VIEW }).success).toBe(true);
    expect(
      GitDiffInputSchema.safeParse({ viewId: VIEW, comparison: 'workspace-vs-head' }).success,
    ).toBe(true);
    expect(GitLogInputSchema.safeParse({ viewId: VIEW, anchor: 'ticket-tip' }).success).toBe(true);
    expect(GitShowInputSchema.safeParse({ viewId: VIEW, commit: COMMIT }).success).toBe(true);
  });

  it('knows exactly the four comparisons and the four anchors of the design', () => {
    expect([...GIT_COMPARISONS]).toEqual([
      'workspace-vs-head',
      'workspace-vs-start',
      'change-vs-ticket',
      'ticket-vs-start',
    ]);
    expect([...GIT_ANCHORS]).toEqual(['workspace-head', 'workspace-start', 'ticket-tip', 'target']);
  });

  it.each([
    ['an unknown comparison', { viewId: VIEW, comparison: 'main..feature' }],
    ['a git flag as a comparison', { viewId: VIEW, comparison: '--output=/tmp/x' }],
    ['an extra key', { viewId: VIEW, comparison: 'workspace-vs-head', args: ['--stat'] }],
    ['a run id', { viewId: VIEW, comparison: 'workspace-vs-head', runId: 'r1' }],
    ['a ref', { viewId: VIEW, comparison: 'workspace-vs-head', ref: 'main' }],
    ['no view', { comparison: 'workspace-vs-head' }],
    ['an empty view', { viewId: '', comparison: 'workspace-vs-head' }],
    ['a view with a path in it', { viewId: '../x', comparison: 'workspace-vs-head' }],
    ['a view with a space', { viewId: 'a b', comparison: 'workspace-vs-head' }],
    ['a traversing path', { viewId: VIEW, comparison: 'workspace-vs-head', paths: ['../x'] }],
    ['pathspec magic', { viewId: VIEW, comparison: 'workspace-vs-head', paths: [':(top)x'] }],
    ['an absolute path', { viewId: VIEW, comparison: 'workspace-vs-head', paths: ['/etc/x'] }],
    ['a NUL in a path', { viewId: VIEW, comparison: 'workspace-vs-head', paths: ['a\0b'] }],
    [
      'too many paths',
      {
        viewId: VIEW,
        comparison: 'workspace-vs-head',
        paths: Array.from({ length: GIT_BROKER_MAX_PATHS + 1 }, (_, i) => `f${i}`),
      },
    ],
  ])('git_diff refuses %s', (_name, input) => {
    expect(GitDiffInputSchema.safeParse(input).success).toBe(false);
  });

  it('git_diff accepts up to the most paths', () => {
    const paths = Array.from({ length: GIT_BROKER_MAX_PATHS }, (_, i) => `dir/f${i}.ts`);
    expect(
      GitDiffInputSchema.safeParse({ viewId: VIEW, comparison: 'ticket-vs-start', paths }).success,
    ).toBe(true);
  });

  it.each([
    ['a ref as the anchor', { viewId: VIEW, anchor: 'main' }],
    ['a commit as the anchor', { viewId: VIEW, anchor: COMMIT }],
    ['a path with magic', { viewId: VIEW, anchor: 'target', path: ':!x' }],
    ['a cursor with a slash', { viewId: VIEW, anchor: 'target', cursor: '../x' }],
    ['a cursor with a space', { viewId: VIEW, anchor: 'target', cursor: 'a b' }],
    ['a flag key', { viewId: VIEW, anchor: 'target', all: true }],
  ])('git_log refuses %s', (_name, input) => {
    expect(GitLogInputSchema.safeParse(input).success).toBe(false);
  });

  it.each([
    ['a ref instead of a commit', { viewId: VIEW, commit: 'HEAD' }],
    ['an abbreviated commit', { viewId: VIEW, commit: 'abc1234' }],
    ['a file without its path', { viewId: VIEW, commit: COMMIT, what: 'file' }],
    ['a traversing path', { viewId: VIEW, commit: COMMIT, what: 'file', path: '../x' }],
    ['an unknown mode', { viewId: VIEW, commit: COMMIT, what: 'blame', path: 'x' }],
    ['an extra key', { viewId: VIEW, commit: COMMIT, format: '%H' }],
  ])('git_show refuses %s', (_name, input) => {
    expect(GitShowInputSchema.safeParse(input).success).toBe(false);
  });

  it('git_show reads a file at a commit when it has its path', () => {
    expect(
      GitShowInputSchema.safeParse({ viewId: VIEW, commit: COMMIT, what: 'file', path: 'a b.txt' })
        .success,
    ).toBe(true);
  });

  it('git_status refuses extra keys', () => {
    expect(GitStatusInputSchema.safeParse({ viewId: VIEW, staged: true }).success).toBe(false);
  });
});

describe('results', () => {
  const base = {
    viewId: VIEW,
    resolved: { start: COMMIT, head: COMMIT, ticketTip: null, target: null },
    capturedAt: '2026-12-24T10:00:00.000Z',
    vmGeneration: 3,
    exclusions: ['node_modules'],
  };

  it('a status page names its total and its next page', () => {
    const result = {
      ...base,
      base: COMMIT,
      files: [
        { path: 'a.ts', status: 'modified', binary: false, additions: 1, deletions: 2 },
        { path: 'img.png', status: 'untracked', binary: true, additions: null, deletions: null },
        {
          path: 'new.ts',
          oldPath: 'old.ts',
          status: 'renamed',
          binary: false,
          additions: 0,
          deletions: 0,
        },
      ],
      total: 3,
      nextCursor: null,
    };
    expect(GitStatusResultSchema.safeParse(result).success).toBe(true);
  });

  it('a diff carries its truncation marker and cannot silently lack it', () => {
    const result = {
      ...base,
      comparison: 'workspace-vs-head',
      from: COMMIT,
      to: null,
      files: [],
      totalFiles: 0,
      patch: '',
      truncated: false,
    };
    expect(GitDiffResultSchema.safeParse(result).success).toBe(true);
    const { truncated: _omitted, ...without } = result;
    expect(GitDiffResultSchema.safeParse(without).success).toBe(false);
  });

  it('a binary file has no line counts, not zeros', () => {
    const file = {
      path: 'x.bin',
      status: 'modified',
      binary: true,
      additions: null,
      deletions: null,
    };
    expect(
      GitStatusResultSchema.safeParse({
        ...base,
        base: COMMIT,
        files: [file],
        total: 1,
        nextCursor: null,
      }).success,
    ).toBe(true);
  });

  it('a result refuses a stray key (nothing unreviewed leaves the host)', () => {
    expect(
      GitStatusResultSchema.safeParse({
        ...base,
        base: COMMIT,
        files: [],
        total: 0,
        nextCursor: null,
        stderr: 'fatal: …',
      }).success,
    ).toBe(false);
  });
});

describe('refusals', () => {
  it('every refusal has one fixed sentence', () => {
    for (const code of GIT_BROKER_REFUSALS) {
      expect(GIT_BROKER_REFUSAL_TEXT[code].length).toBeGreaterThan(10);
    }
    expect(Object.keys(GIT_BROKER_REFUSAL_TEXT).sort()).toEqual([...GIT_BROKER_REFUSALS].sort());
  });

  it('no sentence carries a placeholder an input could fill', () => {
    for (const text of Object.values(GIT_BROKER_REFUSAL_TEXT)) {
      expect(text).not.toMatch(/[<>{}$%]/);
    }
  });
});

describe('the agent-facing tool inputs (ADR-0043)', () => {
  it('have no view id: the host binds it, and an agent that sends one is refused', () => {
    for (const [schema, input] of [
      [GitStatusToolInputSchema, {}],
      [GitDiffToolInputSchema, { comparison: 'workspace-vs-head' }],
      [GitLogToolInputSchema, { anchor: 'target' }],
      [GitShowToolInputSchema, { commit: COMMIT }],
    ] as const) {
      expect(schema.safeParse(input).success).toBe(true);
      expect(schema.safeParse({ ...input, viewId: VIEW }).success).toBe(false);
      expect(schema.safeParse({ ...input, runId: 'r', ref: 'main', flags: ['-c'] }).success).toBe(
        false,
      );
      expect('viewId' in schema.shape).toBe(false);
    }
  });

  it('take no ref, range, prefix or flag where a commit or an enum goes', () => {
    for (const commit of ['main', 'HEAD', `${COMMIT}~1`, COMMIT.slice(0, 10), '--output=x', '-c']) {
      expect(GitShowToolInputSchema.safeParse({ commit }).success, commit).toBe(false);
    }
    expect(GitDiffToolInputSchema.safeParse({ comparison: 'HEAD~1' }).success).toBe(false);
    expect(GitLogToolInputSchema.safeParse({ anchor: 'refs/heads/main' }).success).toBe(false);
    expect(
      GitDiffToolInputSchema.safeParse({ comparison: 'workspace-vs-head', paths: ['../x'] })
        .success,
    ).toBe(false);
  });

  it('are the tools of the lead contract, and in no role’s default set', () => {
    for (const name of GIT_BROKER_TOOL_NAMES) {
      expect(LEAD_TOOL_NAMES).toContain(name);
      expect(LEAD_ROLE_TOOL_NAMES).not.toContain(name);
    }
    expect([...GIT_BROKER_TOOL_NAMES]).toEqual(['git_status', 'git_diff', 'git_log', 'git_show']);
  });
});
