import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../../components/Button';
import { ArrowDownIcon, AssistantIcon, ChevronRightIcon } from '../../components/icons';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { MarkdownPreview } from '../skills/markdown';
import { BoardLine } from './BoardLine';
import { ProposalCard } from './ProposalCard';
import { StartCard } from './StartCard';
import { useTicketLinks } from './ticket-links';
import type { LeadChat, ChatItem } from './use-lead-chat';
import { WorkflowDiffCard } from './WorkflowDiffCard';

const C = LEAD_CHAT_COPY;

/** The owner's messages and the lead's things, as the thread shows them: steps are one group. */
export type Entry =
  | { key: string; kind: 'owner'; item: Extract<ChatItem, { kind: 'owner' }> }
  | { key: string; kind: 'steps'; lines: string[] }
  | { key: string; kind: 'item'; item: ChatItem };

/** Runs of activity lines fold into one "N steps" entry; everything else stays as it came. */
export function toEntries(items: readonly ChatItem[]): Entry[] {
  const out: Entry[] = [];
  for (const item of items) {
    if (item.kind === 'ended') continue;
    if (item.kind === 'owner') {
      out.push({ key: item.key, kind: 'owner', item });
    } else if (item.kind === 'activity') {
      const last = out.at(-1);
      if (last?.kind === 'steps') last.lines.push(item.text);
      else out.push({ key: item.key, kind: 'steps', lines: [item.text] });
    } else {
      out.push({ key: item.key, kind: 'item', item });
    }
  }
  return out;
}

/** The lead's mark, one per run of its things: the round star on the accent's soft fill. */
function Avatar() {
  return (
    <span
      aria-hidden="true"
      className="flex size-7 shrink-0 items-center justify-center rounded-full border border-accent/30 bg-accent-soft text-accent"
    >
      <AssistantIcon size={14} />
    </span>
  );
}

/** Left column of the lead's things: the avatar on the first of a run, a spacer after it. */
function LeadRow({ first, children }: { first: boolean; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-x-2.5">
      {first ? <Avatar /> : <span aria-hidden="true" />}
      <div className="flex min-w-0 flex-col gap-1">
        {first ? (
          <p className="text-micro leading-none font-semibold text-dim">
            <span data-testid="chat-lead-name">{C.lead}</span>
          </p>
        ) : null}
        {children}
      </div>
    </div>
  );
}

function Steps({ lines, active }: { lines: string[]; active: boolean }) {
  const [open, setOpen] = useState(false);
  const last = lines.at(-1) ?? '';
  return (
    <div className="flex flex-col gap-1" data-testid="chat-steps">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${C.stepsLabel}: ${C.steps(lines.length)}`}
        onClick={() => setOpen((o) => !o)}
        className="flex w-fit max-w-full items-center gap-1.5 rounded-control text-left text-micro text-dim hover:text-ink"
      >
        <ChevronRightIcon
          size={12}
          className={`shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
        />
        <span className="font-medium whitespace-nowrap">{C.steps(lines.length)}</span>
        {!open ? (
          <span className="truncate" data-testid="chat-steps-last">
            {active ? `· ${last}` : null}
          </span>
        ) : null}
      </button>
      {open ? (
        <ul
          className="flex flex-col gap-0.5 border-l border-line pl-3 text-micro text-dim"
          data-testid="chat-steps-list"
        >
          {lines.map((l, n) => (
            <li key={n} className="break-words">
              {l}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** The lead is at work: three quiet dots and, once it has said, what it is looking at. */
function Working({ now }: { now: string | null }) {
  return (
    <LeadRow first={false}>
      <p
        role="status"
        className="flex items-center gap-2 text-caption text-dim"
        data-testid="chat-working"
      >
        <span aria-hidden="true" className="flex items-center gap-1">
          {[0, 1, 2].map((n) => (
            <span
              key={n}
              className="size-1.5 rounded-full bg-accent motion-safe:animate-pulse"
              style={{ animationDelay: `${n * 180}ms` }}
            />
          ))}
        </span>
        <span className="min-w-0 truncate">{now === null ? C.working : C.workingOn(now)}</span>
      </p>
    </LeadRow>
  );
}

function OwnerMessage({
  entry,
  onRetry,
  busy,
}: {
  entry: Extract<Entry, { kind: 'owner' }>;
  onRetry: (key: string) => void;
  busy: boolean;
}) {
  const { item } = entry;
  return (
    <div className="flex flex-col items-end gap-1" data-testid="chat-owner">
      <div
        className={`max-w-[88%] rounded-card rounded-br-sm px-3.5 py-2 text-body leading-relaxed break-words whitespace-pre-wrap text-ink ${
          item.failure === null ? 'bg-accent-soft' : 'border border-danger/50 bg-danger-soft'
        }`}
      >
        <span className="sr-only">{C.you}: </span>
        {item.text}
      </div>
      {item.failure !== null ? (
        <div
          role="alert"
          className="flex max-w-[88%] flex-col items-end gap-1 text-caption text-danger"
          data-testid="chat-owner-failed"
        >
          <p className="text-right">
            <span className="font-semibold">{C.errorTitle}.</span> {item.failure.text}
          </p>
          {item.failure.hint !== null ? <p className="text-ink">{item.failure.hint}</p> : null}
          <Button size="sm" disabled={busy} onClick={() => onRetry(entry.key)}>
            {C.retry}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The conversation: the owner's messages on the right in the accent's soft fill, the lead's on the
 * left under its mark, its steps folded into one line, board lines and cards in the lead's column.
 * It follows new things while the owner reads the bottom, and offers a jump when they scrolled up.
 */
export function Thread({
  chat,
  projectId,
  working,
  empty,
}: {
  chat: LeadChat;
  projectId: string;
  working: boolean;
  /** Shown while there is nothing yet (the empty state with its quick actions). */
  empty: ReactNode;
}) {
  const logRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const entries = toEntries(chat.items);
  const links = useTicketLinks(projectId);

  const jump = (smooth: boolean) => {
    const el = logRef.current;
    if (!el) return;
    // `scrollTo` with options is missing in old engines and in jsdom; the plain write always works.
    if (smooth && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  };

  // New things scroll into view while the owner is at the bottom; otherwise they see a jump button.
  // The owner's own message always brings the thread down.
  useLayoutEffect(() => {
    // The empty state reads from its top, even when it is taller than the box.
    if (chat.items.length === 0 && !working) return;
    if (chat.items.at(-1)?.kind === 'owner') stick.current = true;
    if (stick.current) jump(false);
    else setAway(true);
  }, [chat.items, chat.now, working]);

  const onScroll = () => {
    const el = logRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
    stick.current = near;
    if (near) setAway(false);
  };

  // A lead's thing is the first of its run when the entry before it is the owner's (or none).
  const firstOfRun = (n: number) =>
    entries[n - 1] === undefined || entries[n - 1]?.kind === 'owner';

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={logRef}
        role="log"
        aria-label={C.messages}
        aria-live="polite"
        aria-relevant="additions"
        onScroll={onScroll}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto scroll-smooth px-4 py-4 motion-reduce:scroll-auto"
        data-testid="chat-log"
      >
        {entries.length === 0 && !working ? empty : null}
        {entries.map((entry, n) => {
          if (entry.kind === 'owner') {
            return (
              <OwnerMessage
                key={entry.key}
                entry={entry}
                busy={chat.sending}
                onRetry={(k) => void chat.retry(k)}
              />
            );
          }
          const first = firstOfRun(n);
          if (entry.kind === 'steps') {
            const isLast = n === entries.length - 1;
            return (
              <LeadRow key={entry.key} first={first}>
                <Steps lines={entry.lines} active={working && isLast} />
              </LeadRow>
            );
          }
          const { item } = entry;
          switch (item.kind) {
            case 'lead':
              return (
                <LeadRow key={entry.key} first={first}>
                  <div
                    className="animate-fade-in text-body break-words text-ink"
                    data-testid="chat-lead-text"
                  >
                    <span className="sr-only">{C.lead}: </span>
                    {/* Model text as React elements only (no HTML), links shown as text. */}
                    <MarkdownPreview source={item.text} empty="" compact />
                  </div>
                </LeadRow>
              );
            case 'board':
              return (
                <LeadRow key={entry.key} first={first}>
                  <BoardLine action={item.action} projectId={projectId} />
                </LeadRow>
              );
            case 'proposal': {
              const proposal = chat.proposals[item.id];
              return proposal ? (
                <LeadRow key={entry.key} first={first}>
                  <ProposalCard proposal={proposal} onDecide={(d) => chat.decide(proposal.id, d)} />
                </LeadRow>
              ) : null;
            }
            case 'start': {
              const card = chat.cards[item.id];
              return card ? (
                <LeadRow key={entry.key} first={first}>
                  <StartCard
                    card={card}
                    projectId={projectId}
                    ticket={links(card.ticketKey)}
                    onDecide={(d) => chat.decideCard(card.id, d)}
                  />
                </LeadRow>
              ) : null;
            }
            case 'workflow': {
              const proposal = chat.workflows[item.id];
              return proposal ? (
                <LeadRow key={entry.key} first={first}>
                  <WorkflowDiffCard
                    proposal={proposal}
                    projectId={projectId}
                    mode={chat.session?.mode ?? chat.pickers.mode}
                    onDecide={(d, confirm) => chat.decideWorkflow(proposal.id, d, confirm)}
                  />
                </LeadRow>
              ) : null;
            }
            case 'error':
              return (
                <div
                  key={entry.key}
                  role="alert"
                  className="rounded-control border border-danger/50 bg-danger-soft px-3 py-2 text-caption text-danger"
                  data-testid="chat-error"
                >
                  {item.text}
                </div>
              );
            default:
              return null;
          }
        })}
        {working ? <Working now={chat.now} /> : null}
      </div>
      {away ? (
        <button
          type="button"
          onClick={() => {
            stick.current = true;
            setAway(false);
            jump(true);
          }}
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-panel-raised px-3 py-1 text-caption font-medium text-ink shadow-pop hover:bg-hover"
          data-testid="chat-jump"
        >
          <ArrowDownIcon size={14} />
          {C.newMessages}
        </button>
      ) : null}
    </div>
  );
}
