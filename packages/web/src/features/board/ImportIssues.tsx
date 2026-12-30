import type {
  GitHubIssueDto,
  GitHubIssueListDto,
  ImportIssuesResultDto,
  TicketCardDto,
} from '@acp/core/api';
import { Fragment, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Badge } from '../../components/Pill';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { EmptyState } from '../../components/EmptyState';
import { hintClass, inputClass, labelClass } from '../../components/Input';
import { Skeleton } from '../../components/Skeleton';
import {
  boardPaths,
  boardSchemas,
  importIssues,
  isIssuesPath,
  issuesPaths,
  issuesSchemas,
  linkTicketSource,
} from '../../lib/api';
import { ISSUES_COPY } from '../../lib/copy';
import { useApiQuery, useQueryStore } from '../../lib/query';
import { ActionError } from '../control/bits';
import { useBoardAction } from './actions';
import { AlertIcon, CheckCircleIcon, GitHubMark } from './icons';
import { boardColumns } from './moves';

const C = ISSUES_COPY;
/** Labels shown on a row before "+n more"; the rest are in the title attribute. */
const LABELS_SHOWN = 3;

/** The tickets an issue can still be linked to: not finished, not cancelled. */
function linkable(cards: readonly TicketCardDto[]): TicketCardDto[] {
  return cards.filter((t) => t.status !== 'DONE' && t.status !== 'CANCELLED');
}

function LabelBadges({ labels }: { labels: readonly string[] }) {
  if (labels.length === 0) return null;
  const shown = labels.slice(0, LABELS_SHOWN);
  const more = labels.length - shown.length;
  return (
    <span className="flex flex-wrap items-center gap-1" title={labels.join(', ')}>
      {shown.map((l) => (
        <Badge key={l}>{l}</Badge>
      ))}
      {more > 0 ? <span className="text-caption text-dim">{C.moreLabels(more)}</span> : null}
    </span>
  );
}

/** One issue: a checkbox row, or (when it has a ticket) a quiet row that names the ticket. */
function IssueRow({
  issue,
  checked,
  onToggle,
  linking,
  onLink,
  disabled,
}: {
  issue: GitHubIssueDto;
  checked: boolean;
  onToggle: () => void;
  linking: boolean;
  onLink: () => void;
  disabled: boolean;
}) {
  const has = issue.ticketKey !== null;
  return (
    <li
      data-testid={`issue-${issue.number}`}
      className={`flex flex-wrap items-start gap-x-3 gap-y-1 px-3 py-2.5 transition-colors ${
        checked ? 'bg-accent-soft' : has ? '' : 'hover:bg-hover'
      }`}
    >
      <label className="flex min-w-0 flex-1 basis-64 cursor-pointer items-start gap-3 has-[:disabled]:cursor-default">
        <input
          type="checkbox"
          checked={checked}
          disabled={has || disabled}
          onChange={onToggle}
          aria-label={`Issue #${issue.number}: ${issue.title}`}
          className="mt-[3px] size-4 shrink-0 accent-accent"
        />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 font-mono text-caption text-dim tabular-nums">
              #{issue.number}
            </span>
            <span className={`min-w-0 break-words ${has ? 'text-dim' : 'font-medium'}`}>
              {issue.title}
            </span>
          </span>
          <LabelBadges labels={issue.labels} />
        </span>
      </label>
      <span className="ml-7 flex shrink-0 items-center gap-2 pt-px sm:ml-0">
        {has ? (
          <Badge tone="done" mono title={C.alreadyOn(issue.ticketKey ?? '')}>
            {issue.ticketKey}
          </Badge>
        ) : (
          <Button
            size="sm"
            variant="quiet"
            onClick={onLink}
            disabled={disabled}
            data-link-for={issue.number}
            aria-expanded={linking}
            aria-label={C.link.openLabel(issue.number)}
          >
            {C.link.open}
          </Button>
        )}
      </span>
    </li>
  );
}

/** The inline "link a ticket" row under an issue. */
function LinkRow({
  issue,
  cards,
  onDone,
  onCancel,
}: {
  issue: GitHubIssueDto;
  cards: readonly TicketCardDto[];
  onDone: (key: string) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const link = useBoardAction(linkTicketSource);
  const store = useQueryStore();
  const [ticketId, setTicketId] = useState('');
  const options = linkable(cards);
  const rowRef = useRef<HTMLLIElement>(null);
  // Opening the row moves the eye and the keyboard to it, also when the list is scrolled.
  useEffect(() => {
    rowRef.current?.scrollIntoView?.({ block: 'nearest' });
    rowRef.current?.querySelector('select')?.focus({ preventScroll: true });
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (ticketId === '') return;
    const saved = await link.run(ticketId, issue.number);
    if (saved === null) return;
    store.invalidate(isIssuesPath);
    onDone(options.find((t) => t.id === ticketId)?.key ?? '');
  };

  return (
    <li ref={rowRef} className="border-t border-line-muted bg-sunken/60 px-3 py-3">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => void submit(e)}
        data-testid={`link-${issue.number}`}
      >
        <div className="flex min-w-48 flex-1 flex-col gap-1.5">
          <label htmlFor={id} className={labelClass}>
            {C.link.pick} for #{issue.number}
          </label>
          {options.length === 0 ? (
            <span className={hintClass}>{C.link.none}</span>
          ) : (
            <select
              id={id}
              value={ticketId}
              onChange={(e) => setTicketId(e.target.value)}
              className={inputClass('pr-8')}
            >
              <option value="">{C.link.placeholder}</option>
              {options.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.key} · {t.title}
                </option>
              ))}
            </select>
          )}
        </div>
        <Button type="submit" variant="primary" disabled={ticketId === '' || link.pending}>
          {link.pending ? C.link.linking : C.link.confirm}
        </Button>
        <Button onClick={onCancel} disabled={link.pending}>
          {C.link.cancel}
        </Button>
        <div className="basis-full empty:hidden">
          <ActionError error={link.error} message={C.link.failed} />
        </div>
      </form>
    </li>
  );
}

function ListSkeleton() {
  return (
    <div
      role="status"
      aria-label={C.loading}
      className="divide-y divide-line-muted rounded-card border border-line"
    >
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="flex items-start gap-3 px-3 py-3">
          <Skeleton className="mt-1 size-4" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/4" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** What an import did, in the owner's words, with the reason for each issue that was refused. */
function ImportResult({ result }: { result: ImportIssuesResultDto }) {
  const created = result.results.filter((r) => r.outcome === 'created');
  const existing = result.results.filter((r) => r.outcome === 'existing');
  const refused = result.results.filter((r) => r.outcome === 'refused');
  return (
    <div data-testid="import-result" className="flex flex-col gap-3">
      <p className="flex items-center gap-2 font-medium">
        <CheckCircleIcon size={16} className="shrink-0 text-success" />
        {C.result.title}
      </p>
      <ul className="flex flex-col gap-1.5 text-body">
        {created.length > 0 ? (
          <li>
            {C.result.created(created.length)}:{' '}
            {created.map((r, i) => (
              <span key={r.number}>
                {i > 0 ? ', ' : ''}
                <Badge tone="done" mono>
                  {r.outcome === 'created' ? r.ticketKey : ''}
                </Badge>
              </span>
            ))}
          </li>
        ) : null}
        {existing.length > 0 ? <li>{C.result.existing(existing.length)}.</li> : null}
        {refused.length > 0 ? (
          <li>
            {C.result.refused(refused.length)}:
            <ul className="mt-1 flex flex-col gap-1 text-danger">
              {refused.map((r) => (
                <li key={r.number} className="flex items-start gap-2">
                  <AlertIcon size={16} className="mt-0.5 shrink-0" />
                  <span>
                    {C.result.issue(r.number)}: {r.outcome === 'refused' ? r.problem : ''}
                  </span>
                </li>
              ))}
            </ul>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

/** What the page says once the dialog closes. */
export function importSummary(result: ImportIssuesResultDto): string {
  return C.result.summary(
    result.results.flatMap((r) => (r.outcome === 'created' ? [r.ticketKey] : [])),
  );
}

/**
 * "Import from GitHub" (ADR-0048 §5): the project's origin lists its open issues (optionally one
 * label) on the owner's click; each picked issue becomes a Backlog ticket, and an existing ticket
 * can be linked to an issue. The server reads with the owner's own `gh` login and writes nothing
 * to GitHub; the dialog never sees a token. Issue text is the issue author's: it is shown as plain
 * text only.
 */
export function ImportIssuesDialog({
  projectId,
  onClose,
  onDone,
}: {
  projectId: string;
  onClose: () => void;
  onDone: (summary: string) => void;
}) {
  const store = useQueryStore();
  const labelId = useId();
  const [draft, setDraft] = useState('');
  const [label, setLabel] = useState('');
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  const [linking, setLinking] = useState<number | null>(null);
  const [linked, setLinked] = useState<string | null>(null);
  const [result, setResult] = useState<ImportIssuesResultDto | null>(null);
  const run = useBoardAction(importIssues);
  const rootRef = useRef<HTMLDivElement>(null);
  // Where focus goes back to when the link row closes (its select is gone by then).
  const refocusLink = useRef<number | null>(null);

  const list = useApiQuery(issuesPaths.list(projectId, label), issuesSchemas.list);
  const board = useApiQuery(boardPaths.board(projectId), boardSchemas.board);
  const cards = useMemo(
    () => (board.data === undefined ? [] : boardColumns(board.data).flatMap((c) => c.tickets)),
    [board.data],
  );
  const data: GitHubIssueListDto | undefined = list.data;

  const importable = (data?.issues ?? []).filter((i) => i.ticketKey === null);
  const chosen = importable.filter((i) => picked.has(i.number));
  const allPicked = importable.length > 0 && chosen.length === importable.length;
  const someChosen = chosen.length > 0 && chosen.length < importable.length;
  const busy = run.pending;

  const toggle = (n: number) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });

  // A closed link row takes its select with it: put focus back on that issue's "Link a ticket".
  useEffect(() => {
    if (linking !== null || refocusLink.current === null) return;
    const n = refocusLink.current;
    refocusLink.current = null;
    rootRef.current?.querySelector<HTMLElement>(`[data-link-for="${n}"]`)?.focus();
  }, [linking]);
  // The Import button is gone once the result shows: focus Done, so the keyboard is not lost and
  // a screen reader hears the result.
  useEffect(() => {
    if (result !== null) document.querySelector<HTMLElement>('[data-done]')?.focus();
  }, [result]);

  const apply = (e: FormEvent) => {
    e.preventDefault();
    setPicked(new Set());
    setLinking(null);
    setLinked(null);
    setLabel(draft.trim());
  };

  const doImport = async () => {
    const done = await run.run(
      projectId,
      chosen.map((i) => i.number),
    );
    if (done === null) return;
    store.invalidate(isIssuesPath);
    setPicked(new Set());
    setLinked(null);
    setResult(done);
  };

  const close = () => {
    if (!busy) onClose();
  };
  const finish = () => onDone(result === null ? '' : importSummary(result));

  const footer = (
    <div className="flex items-center justify-between gap-2">
      <span className="text-caption text-dim tabular-nums" aria-hidden="true">
        {result === null ? C.selected(chosen.length) : ''}
      </span>
      <div className="flex gap-2">
        {result === null ? (
          <>
            <Button onClick={close} disabled={busy}>
              {C.cancel}
            </Button>
            <Button
              variant="primary"
              disabled={chosen.length === 0 || busy}
              onClick={() => void doImport()}
            >
              {busy ? C.importing : C.import(chosen.length)}
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={finish} data-autofocus data-done>
            {C.done}
          </Button>
        )}
      </div>
    </div>
  );

  return (
    <Dialog
      title={C.title}
      description={C.description}
      onClose={result === null ? close : finish}
      testId="import-issues"
      wide
      closeLabel={C.close}
      placement="centered"
      footer={footer}
    >
      <div ref={rootRef} className="flex flex-col gap-4">
        {/* The repository, as plain text: room is kept while it loads, nothing when gh is not ready. */}
        {data === undefined ? (
          <p className="min-h-5" aria-hidden="true" />
        ) : data.repo === null ? null : (
          <p className="flex min-h-5 items-center gap-2 text-body">
            <GitHubMark size={16} className="shrink-0 text-dim" />
            <span className="sr-only">{C.repoLabel}: </span>
            <span data-testid="issues-repo" className="min-w-0 font-medium break-all">
              {data.repo}
            </span>
          </p>
        )}
        <form className="flex flex-wrap items-end gap-3" onSubmit={apply}>
          <div className="flex min-w-48 flex-1 flex-col gap-1.5">
            <label htmlFor={labelId} className={labelClass}>
              {C.labelField}
            </label>
            <input
              id={labelId}
              data-autofocus
              value={draft}
              maxLength={50}
              onChange={(e) => setDraft(e.target.value)}
              placeholder={C.labelPlaceholder}
              aria-describedby={`${labelId}-hint`}
              disabled={result !== null}
              className={inputClass()}
            />
          </div>
          <Button type="submit" disabled={busy || result !== null}>
            {C.show}
          </Button>
          <span id={`${labelId}-hint`} className={`basis-full ${hintClass}`}>
            {C.labelHint}
          </span>
        </form>

        {result !== null ? (
          <ImportResult result={result} />
        ) : list.data === undefined ? (
          list.error !== null ? (
            <div className="rounded-card border border-dashed border-line">
              <EmptyState
                compact
                testId="issues-error"
                icon={<AlertIcon size={16} />}
                title={C.error.title}
                text={list.error.kind === 'http' ? list.error.message : C.error.offline}
                action={
                  <Button size="sm" onClick={() => store.invalidate(isIssuesPath)}>
                    {C.error.retry}
                  </Button>
                }
              />
            </div>
          ) : (
            <ListSkeleton />
          )
        ) : data?.problem !== null && data?.problem !== undefined ? (
          <div className="rounded-card border border-dashed border-line">
            <EmptyState
              compact
              testId="issues-problem"
              icon={<AlertIcon size={16} />}
              title={C.problem.title}
              text={data.problem}
              action={
                <Button size="sm" onClick={() => store.invalidate(isIssuesPath)}>
                  {C.refresh}
                </Button>
              }
            />
          </div>
        ) : (data?.issues.length ?? 0) === 0 ? (
          <div className="rounded-card border border-dashed border-line">
            <EmptyState
              compact
              testId="issues-empty"
              title={C.empty.title}
              text={label === '' ? C.empty.noLabel : C.empty.withLabel(label)}
            />
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <label className="flex cursor-pointer items-center gap-2 text-caption text-dim">
                <input
                  type="checkbox"
                  ref={(el) => {
                    // "Some, not all": the mixed state, for the eye and for a screen reader.
                    if (el !== null) el.indeterminate = someChosen;
                  }}
                  checked={allPicked}
                  aria-checked={someChosen ? 'mixed' : allPicked}
                  disabled={importable.length === 0 || busy}
                  onChange={() =>
                    setPicked(allPicked ? new Set() : new Set(importable.map((i) => i.number)))
                  }
                  className="size-4 accent-accent"
                />
                {C.selectAll(importable.length)}
              </label>
              <span className="text-caption text-dim tabular-nums">
                {C.count(data?.issues.length ?? 0)}
              </span>
            </div>
            <ul
              aria-label={C.listLabel}
              className="divide-y divide-line-muted rounded-card border border-line"
            >
              {(data?.issues ?? []).map((issue) => (
                <Fragment key={issue.number}>
                  <IssueRow
                    issue={issue}
                    checked={picked.has(issue.number)}
                    onToggle={() => toggle(issue.number)}
                    linking={linking === issue.number}
                    onLink={() => setLinking(linking === issue.number ? null : issue.number)}
                    disabled={busy}
                  />
                  {linking === issue.number ? (
                    <LinkRow
                      issue={issue}
                      cards={cards}
                      onCancel={() => {
                        refocusLink.current = issue.number;
                        setLinking(null);
                      }}
                      onDone={(key) => {
                        refocusLink.current = issue.number;
                        setLinking(null);
                        setLinked(C.link.linked(key, issue.number));
                      }}
                    />
                  ) : null}
                </Fragment>
              ))}
            </ul>
          </div>
        )}

        <p role="status" aria-live="polite" className="sr-only">
          {result !== null ? C.result.title : (linked ?? C.selected(chosen.length))}
        </p>
        {linked !== null && result === null ? (
          <p className="flex items-center gap-2 text-caption text-dim" data-testid="issues-linked">
            <CheckCircleIcon size={15} className="shrink-0 text-success" />
            {linked}
          </p>
        ) : null}
        {result === null ? <ActionError error={run.error} message={C.failed} /> : null}
      </div>
    </Dialog>
  );
}
