import type { CliResult, CliRunner, CliRunOptions } from '../../src/code-host/index.js';
import { CANARY, REPO, createFakeGh, type FakeGh } from './fake-gh.js';

/**
 * The fake `gh` of `fake-gh.ts` plus `gh issue list` and `gh issue view` (ADR-0048 §5). Issues live
 * in memory; the fake answers only for `--repo=acme/widgets` and only reads. Every call is kept,
 * and `writes` lists any call that is not a read (it must stay empty: nothing is written to an
 * issue). Synthetic data only.
 */

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: 'OPEN' | 'CLOSED';
  /** Overrides the URL (a hostile or foreign one). */
  url?: string;
}

export interface FakeGhIssues extends FakeGh {
  issues: FakeIssue[];
  /** A canned result for `gh issue list` / `gh issue view`. */
  issueFail: { list?: CliResult; view?: CliResult };
  /** `issue view` for these numbers never answers (a hung `gh`). */
  hangView: Set<number>;
  /** Calls to anything but a read. */
  writes(): { file: string; args: string[] }[];
  /** The `issue list` and `issue view` calls. */
  issueCalls(): { file: string; args: string[]; options: CliRunOptions }[];
}

const ok = (stdout: string): CliResult => ({
  exitCode: 0,
  stdout,
  timedOut: false,
  notFound: false,
});
const flag = (args: readonly string[], name: string): string | undefined =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

export function createFakeGhIssues(): FakeGhIssues {
  const base = createFakeGh();
  const baseRun = base.run;
  const issues: FakeIssue[] = [];
  const issueFail: FakeGhIssues['issueFail'] = {};
  const hangView = new Set<number>();
  const all: FakeGhIssues['calls'] = [];
  const urlOf = (i: FakeIssue) => i.url ?? `https://github.com/${REPO}/issues/${i.number}`;

  const run: CliRunner = (file, args, options) => {
    all.push({ file, args: [...args], options });
    if (args[0] !== 'issue') return baseRun(file, args, options);
    if (!base.state.installed) {
      return Promise.resolve({ exitCode: null, stdout: '', timedOut: false, notFound: true });
    }
    if (flag(args, 'repo') !== REPO) return Promise.resolve({ ...ok(''), exitCode: 1 });
    if (args[1] === 'list') {
      if (issueFail.list !== undefined) return Promise.resolve(issueFail.list);
      const label = flag(args, 'label');
      const limit = Number(flag(args, 'limit') ?? '30');
      const picked = issues
        .filter((i) => i.state === 'OPEN' && (label === undefined || i.labels.includes(label)))
        .slice(0, limit);
      return Promise.resolve(
        ok(
          JSON.stringify(
            picked.map((i) => ({
              number: i.number,
              title: i.title,
              labels: i.labels.map((name) => ({ name, color: 'ededed' })),
              url: urlOf(i),
            })),
          ),
        ),
      );
    }
    if (args[1] === 'view') {
      if (issueFail.view !== undefined) return Promise.resolve(issueFail.view);
      if (hangView.has(Number(args[2]))) return new Promise<CliResult>(() => undefined);
      const issue = issues.find((i) => String(i.number) === args[2]);
      if (issue === undefined) return Promise.resolve({ ...ok(''), exitCode: 1 });
      return Promise.resolve(
        ok(
          JSON.stringify({
            number: issue.number,
            title: issue.title,
            body: issue.body,
            labels: issue.labels.map((name) => ({ name })),
            url: urlOf(issue),
            state: issue.state,
          }),
        ),
      );
    }
    return Promise.resolve({ ...ok(`unknown issue command ${CANARY}`), exitCode: 1 });
  };

  const isRead = (args: readonly string[]) =>
    args[0] === '--version' ||
    (args[0] === 'auth' && args[1] === 'status') ||
    (args[0] === 'issue' && (args[1] === 'list' || args[1] === 'view'));

  return Object.assign(base, {
    run,
    calls: all,
    issues,
    issueFail,
    hangView,
    writes: () => all.filter((c) => !isRead(c.args)).map(({ file, args }) => ({ file, args })),
    issueCalls: () => all.filter((c) => c.args[0] === 'issue'),
  });
}
