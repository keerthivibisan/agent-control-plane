import {
  GIT_BROKER_MAX_TEXT_CHARS,
  GitCommitIdSchema,
  type GitFileChange,
  type GitLogEntry,
} from '@acp/core';

/**
 * Parsers for the output of the git broker's fixed commands (ADR-0043). Pure: no git calls, no
 * logging. Everything comes from `-z` output, so a name with a space, a newline, a quote or a
 * leading dash is read exactly as git wrote it.
 */

type FileStatus = GitFileChange['status'];

interface NameStatus {
  path: string;
  oldPath?: string;
  status: FileStatus;
}

function statusOf(letter: string): FileStatus {
  switch (letter) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'type-changed';
    default: // M, U and anything newer
      return 'modified';
  }
}

/** `diff -z --name-status -M`: `M\0path\0`, or `R100\0old\0new\0` for a rename or a copy. */
export function parseNameStatus(output: string): NameStatus[] {
  const parts = output.split('\0');
  const files: NameStatus[] = [];
  let i = 0;
  while (i < parts.length) {
    const code = parts[i++];
    if (code === undefined || code === '') continue;
    const letter = code.charAt(0);
    if (letter === 'R' || letter === 'C') {
      const from = parts[i++];
      const to = parts[i++];
      if (from !== undefined && to !== undefined && to !== '') {
        files.push({ path: to, oldPath: from, status: statusOf(letter) });
      }
    } else {
      const path = parts[i++];
      if (path !== undefined && path !== '') files.push({ path, status: statusOf(letter) });
    }
  }
  return files;
}

interface Counts {
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

/**
 * `diff -z --numstat -M`: `add\tdel\tpath\0`, or `add\tdel\t\0old\0new\0` for a rename. A binary
 * file reports `-` for both: its counts are unavailable (null), never zero.
 */
export function parseNumstat(output: string): Map<string, Counts> {
  const parts = output.split('\0');
  const counts = new Map<string, Counts>();
  let i = 0;
  while (i < parts.length) {
    const record = parts[i++];
    if (record === undefined || record === '') continue;
    // Split on the first two tabs only: the path itself may contain tabs.
    const firstTab = record.indexOf('\t');
    const secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab === -1 || secondTab === -1) continue;
    const add = record.slice(0, firstTab);
    const del = record.slice(firstTab + 1, secondTab);
    let path = record.slice(secondTab + 1);
    if (path === '') {
      i++; // the rename's source
      path = parts[i++] ?? '';
    }
    if (path === '') continue;
    const binary = add === '-' && del === '-';
    counts.set(path, {
      additions: /^\d+$/.test(add) ? Number(add) : null,
      deletions: /^\d+$/.test(del) ? Number(del) : null,
      binary,
    });
  }
  return counts;
}

/**
 * The files of a comparison, from its `--name-status` and `--numstat` output. `untracked`: paths
 * the tree has that git did not know (reported `added` by the comparison, which staged them in
 * the broker's own temporary index).
 */
export function fileChanges(
  nameStatus: string,
  numstat: string,
  untracked: ReadonlySet<string> = new Set(),
): GitFileChange[] {
  const counts = parseNumstat(numstat);
  return parseNameStatus(nameStatus).map((file) => {
    const c = counts.get(file.path);
    return {
      path: file.path,
      ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
      status: file.status === 'added' && untracked.has(file.path) ? 'untracked' : file.status,
      binary: c?.binary ?? false,
      additions: c?.additions ?? null,
      deletions: c?.deletions ?? null,
    };
  });
}

/** The `--format` of the broker's commit lines: id, parents, author time, author, subject. */
export const LOG_FORMAT = '--format=%H%x1f%P%x1f%at%x1f%an%x1f%s';

function cap(text: string): string {
  const chars = [...text];
  return chars.length <= GIT_BROKER_MAX_TEXT_CHARS
    ? text
    : `${chars.slice(0, GIT_BROKER_MAX_TEXT_CHARS - 1).join('')}…`;
}

/**
 * `git log -z` with `LOG_FORMAT`: one NUL-ended record per commit. A record that is not shaped
 * like one (a commit id or a time that does not parse) is skipped, never guessed at. The author
 * and the subject are cut to `GIT_BROKER_MAX_TEXT_CHARS`; the message body is never asked for.
 */
export function parseLog(output: string): GitLogEntry[] {
  const entries: GitLogEntry[] = [];
  for (const record of output.split('\0')) {
    const fields = record.replace(/^\n+/, '').split('\x1f');
    if (fields.length < 5) continue;
    const [commit, parents, at, author, ...subject] = fields;
    const parsedCommit = GitCommitIdSchema.safeParse(commit);
    if (!parsedCommit.success || at === undefined || !/^\d{1,12}$/.test(at)) continue;
    const parentIds = (parents ?? '').split(' ').filter((p) => p !== '');
    if (parentIds.length > 16) continue;
    if (!parentIds.every((p) => GitCommitIdSchema.safeParse(p).success)) continue;
    entries.push({
      commit: parsedCommit.data,
      parents: parentIds,
      authoredAt: new Date(Number(at) * 1000).toISOString(),
      author: cap(author ?? ''),
      // A subject cannot hold the separator unless the commit object was forged; keep the rest.
      subject: cap(subject.join(' ')),
    });
  }
  return entries;
}
