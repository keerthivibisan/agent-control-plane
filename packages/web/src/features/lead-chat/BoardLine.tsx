import type { LeadChatBoardActionDto, LeadChatBoardActionKind } from '@acp/core/api';
import type { ReactNode } from 'react';
import {
  CommentIcon,
  MoveIcon,
  NotesIcon,
  PencilIcon,
  PlusSmallIcon,
  QuestionIcon,
} from '../../components/icons';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { href } from '../../lib/router';
import { useTicketLinks } from './ticket-links';

const B = LEAD_CHAT_COPY.board;

const ICON: Record<LeadChatBoardActionKind, (p: { size: number }) => ReactNode> = {
  created: (p) => <PlusSmallIcon {...p} />,
  updated: (p) => <PencilIcon {...p} />,
  moved: (p) => <MoveIcon {...p} />,
  commented: (p) => <CommentIcon {...p} />,
  asked: (p) => <QuestionIcon {...p} />,
  'notes-changed': (p) => <NotesIcon {...p} />,
};

/**
 * What a board tool did, as one line with a link (ADR-0047 §4): "Created WEB-14". The words are
 * the app's own (the server writes them); the ticket key links to the ticket. A question for the
 * owner (`ask_owner`) stands out as a small callout, because it waits for an answer; the answer
 * box is on the Lead page, where the question lives after the chat ends.
 */
export function BoardLine({
  action,
  projectId,
}: {
  action: LeadChatBoardActionDto;
  projectId: string;
}) {
  const links = useTicketLinks(projectId);
  const ticket = action.ticketKey === null ? null : links(action.ticketKey);
  const Icon = ICON[action.kind];

  if (action.kind === 'asked') {
    return (
      <div
        className="flex flex-col gap-1.5 rounded-control border border-accent/40 bg-accent-soft px-3 py-2"
        data-testid="chat-board-line"
        data-kind="asked"
      >
        <p className="flex items-center gap-1.5 text-caption font-semibold text-accent">
          <Icon size={14} />
          {B.kinds.asked}
        </p>
        <p className="text-body leading-snug break-words text-ink">{action.summary}</p>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption">
          <a className="font-medium" href={href.projectPage(projectId, 'lead')}>
            {B.answer}
          </a>
          {ticket !== null && action.ticketKey !== null ? (
            <a href={ticket.href} aria-label={B.open(action.ticketKey)} className="font-mono">
              {action.ticketKey}
            </a>
          ) : null}
        </p>
      </div>
    );
  }

  return (
    <p
      className="flex min-w-0 items-start gap-2 text-caption text-dim"
      data-testid="chat-board-line"
      data-kind={action.kind}
    >
      <span
        aria-hidden="true"
        className="mt-px flex size-5 shrink-0 items-center justify-center rounded-full border border-line bg-subtle text-dim"
      >
        <Icon size={12} />
      </span>
      <span className="min-w-0 flex-1 pt-px break-words">
        <span className="sr-only">{B.kinds[action.kind]}: </span>
        <Summary action={action} href={ticket?.href ?? null} />
        {action.kind === 'notes-changed' ? (
          <>
            {' '}
            <a href={href.projectPage(projectId, 'lead')} className="font-medium">
              {B.notes}
            </a>
          </>
        ) : null}
      </span>
    </p>
  );
}

/**
 * The server's words, with the ticket key inside them made a link. When the words do not name
 * the key, the link follows them.
 */
function Summary({ action, href: to }: { action: LeadChatBoardActionDto; href: string | null }) {
  const key = action.ticketKey;
  if (key === null || to === null) return <span className="text-ink">{action.summary}</span>;
  const link = (
    <a href={to} aria-label={B.open(key)} className="font-mono font-medium">
      {key}
    </a>
  );
  const at = action.summary.indexOf(key);
  if (at < 0) {
    return (
      <>
        <span className="text-ink">{action.summary}</span> {link}
      </>
    );
  }
  return (
    <span className="text-ink">
      {action.summary.slice(0, at)}
      {link}
      {action.summary.slice(at + key.length)}
    </span>
  );
}
