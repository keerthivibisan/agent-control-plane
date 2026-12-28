// ADR-0043: the parsers of the git broker's fixed commands. Synthetic output only.
import { describe, expect, it } from 'vitest';
import {
  fileChanges,
  parseLog,
  parseNameStatus,
  parseNumstat,
} from '../../src/workspace/git-broker-parse.js';

const ID_A = 'a'.repeat(40);
const ID_B = 'b'.repeat(40);

describe('git broker parsers', () => {
  it('reads -z name-status for plain, renamed and copied files, with odd names', () => {
    const out = [
      'M',
      'a b.txt',
      'D',
      'ünï.txt',
      'R087',
      'old name.txt',
      'new\tname.txt',
      'C100',
      'src.txt',
      'copy.txt',
      'T',
      '-dash',
      'A',
      'line\nbreak.txt',
      '',
    ].join('\0');

    expect(parseNameStatus(out)).toEqual([
      { path: 'a b.txt', status: 'modified' },
      { path: 'ünï.txt', status: 'deleted' },
      { path: 'new\tname.txt', oldPath: 'old name.txt', status: 'renamed' },
      { path: 'copy.txt', oldPath: 'src.txt', status: 'copied' },
      { path: '-dash', status: 'type-changed' },
      { path: 'line\nbreak.txt', status: 'added' },
    ]);
  });

  it('reads -z numstat: counts, binary as null, and a rename by its new name', () => {
    const out = [
      '3\t1\ta.txt',
      '-\t-\timg.bin',
      '0\t0\t',
      'old.txt',
      'new.txt',
      '2\t0\tname\twith\ttabs.txt',
      '',
    ].join('\0');

    const counts = parseNumstat(out);

    expect(counts.get('a.txt')).toEqual({ additions: 3, deletions: 1, binary: false });
    expect(counts.get('img.bin')).toEqual({ additions: null, deletions: null, binary: true });
    expect(counts.get('new.txt')).toEqual({ additions: 0, deletions: 0, binary: false });
    expect(counts.get('name\twith\ttabs.txt')).toEqual({
      additions: 2,
      deletions: 0,
      binary: false,
    });
    expect(counts.has('old.txt')).toBe(false);
  });

  it('labels an added file the tree had untracked, and only those', () => {
    const files = fileChanges(
      ['A', 'new.txt', 'A', 'staged-but-known.txt', 'M', 'new.txt.bak', ''].join('\0'),
      ['1\t0\tnew.txt', '1\t0\tstaged-but-known.txt', '1\t1\tnew.txt.bak', ''].join('\0'),
      new Set(['new.txt', 'new.txt.bak']),
    );

    expect(files.map((f) => [f.path, f.status])).toEqual([
      ['new.txt', 'untracked'],
      ['staged-but-known.txt', 'added'],
      // A modified file is never relabelled, whatever the set says.
      ['new.txt.bak', 'modified'],
    ]);
  });

  it('a file with no numstat record has unknown counts, not zero', () => {
    const [file] = fileChanges(['M', 'a.txt', ''].join('\0'), '');
    expect(file).toMatchObject({ additions: null, deletions: null, binary: false });
  });

  describe('log', () => {
    const line = (...fields: string[]) => `${fields.join('\x1f')}\0`;

    it('reads commits, parents and times; cuts a long author and subject', () => {
      const out =
        line(ID_A, ID_B, '1766570400', 'Ada', 'first') +
        line(ID_B, '', '0', 'x'.repeat(500), 'y'.repeat(500));

      const entries = parseLog(out);

      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual({
        commit: ID_A,
        parents: [ID_B],
        authoredAt: '2025-12-24T10:00:00.000Z',
        author: 'Ada',
        subject: 'first',
      });
      expect(entries[1]?.parents).toEqual([]);
      expect(entries[1]?.author).toHaveLength(200);
      expect(entries[1]?.author.endsWith('…')).toBe(true);
      expect(entries[1]?.subject).toHaveLength(200);
    });

    it('skips a record that is not shaped like a commit instead of guessing', () => {
      const out =
        line('not-a-commit', '', '1', 'a', 's') +
        line(ID_A, 'junk', '1', 'a', 's') +
        line(ID_A, '', 'soon', 'a', 's') +
        line(ID_A, '', '1') +
        line(ID_B, '', '1', 'a', 's');

      expect(parseLog(out).map((e) => e.commit)).toEqual([ID_B]);
    });

    it('keeps a subject that holds the separator (a forged commit) whole, and caps parents', () => {
      const forged = line(ID_A, '', '1', 'a', 'one', 'two');
      expect(parseLog(forged)[0]?.subject).toBe('one two');
      const parents = Array.from({ length: 17 }, () => ID_B).join(' ');
      expect(parseLog(line(ID_A, parents, '1', 'a', 's'))).toEqual([]);
    });
  });
});
