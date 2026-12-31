import type { LeadChatStartCardDto, LeadChatStartCardState } from '@acp/core/api';
import { Button } from '../../components/Button';
import { PlayIcon } from '../../components/icons';
import type { PillTone } from '../../components/Pill';
import { projectLeadPaths, projectLeadSchemas } from '../../lib/api';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { useApiQuery } from '../../lib/query';
import { href } from '../../lib/router';
import { CardFrame, useDecision } from './CardFrame';
import type { TicketRef } from './ticket-links';

const S = LEAD_CHAT_COPY.startCard;
const STRIP = LEAD_CHAT_COPY.strip;

const TONE: Record<LeadChatStartCardState, PillTone> = {
  pending: 'accent',
  queued: 'done',
  started: 'success',
  discarded: 'neutral',
  failed: 'danger',
};

/**
 * `queue_ticket`'s card (ADR-0047 §5): the ticket, the playbook that would apply and the capacity
 * in words. Nothing starts until the owner presses Start here, the same consent as the board's
 * Start button; with the lead on it joins the lead's queue, with it off it is a plain Start.
 */
export function StartCard({
  card,
  projectId,
  ticket,
  onDecide,
}: {
  card: LeadChatStartCardDto;
  projectId: string;
  ticket: TicketRef;
  onDecide: (decision: 'approve' | 'discard') => Promise<void>;
}) {
  const { pending, error, run } = useDecision();
  // The queue read the status strip also makes: while starts are on hold, a card that waits for
  // Start says why in words, at the place of the decision.
  const queue = useApiQuery(projectLeadPaths.queue(projectId), projectLeadSchemas.queue);
  const hold = queue.data?.capacity.hold ?? null;
  const holdWhy = hold === null ? null : (STRIP.holdWhy[hold] ?? null);
  return (
    <CardFrame
      testId="chat-start-card"
      id={card.id}
      state={card.state}
      tone={TONE[card.state]}
      stateLabel={S.states[card.state]}
      stateTestId="chat-start-state"
      kind={S.kind}
      icon={<PlayIcon size={14} />}
      label={`${S.kind} ${card.ticketKey}`}
      title={
        <>
          <a
            className="font-mono text-caption font-semibold text-accent no-underline hover:underline"
            href={ticket.href}
          >
            {card.ticketKey}
          </a>
          {ticket.title !== null ? <span className="ml-2">{ticket.title}</span> : null}
        </>
      }
      footer={
        card.state === 'pending' ? (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                size="sm"
                disabled={pending !== null}
                aria-label={S.approveLabel(card.ticketKey)}
                onClick={() => void run('approve', () => onDecide('approve'))}
              >
                {pending === 'approve' ? '…' : S.approve}
              </Button>
              <Button
                size="sm"
                disabled={pending !== null}
                aria-label={S.discardLabel(card.ticketKey)}
                onClick={() => void run('discard', () => onDecide('discard'))}
              >
                {S.discard}
              </Button>
            </div>
            <p className="text-micro text-dim">{S.ownerOnly}</p>
          </div>
        ) : null
      }
    >
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-caption">
        <dt className="text-dim">{S.playbook}</dt>
        <dd className="min-w-0 font-medium break-words" data-testid="chat-start-playbook">
          {card.playbookName ?? S.defaultPlaybook}
        </dd>
        <dt className="text-dim">{S.capacity}</dt>
        <dd className="min-w-0 break-words" data-testid="chat-start-capacity">
          {card.capacity ?? <span className="text-dim">{S.capacityUnknown}</span>}
        </dd>
      </dl>
      {card.state === 'pending' && holdWhy !== null ? (
        <p className="text-caption text-warning" data-testid="chat-start-hold">
          {STRIP.holdNote(holdWhy)}
        </p>
      ) : null}
      {card.state === 'queued' ? (
        <p className="text-caption" data-testid="chat-start-queued">
          {S.queuedText}{' '}
          <a className="font-medium" href={href.projectPage(projectId, 'lead')}>
            {S.seeQueue}
          </a>
        </p>
      ) : null}
      {card.state === 'started' ? (
        <p className="text-caption" data-testid="chat-start-started">
          {S.startedText}{' '}
          {card.runId !== null ? (
            <a className="font-medium" href={ticket.href}>
              {S.seeRun}
            </a>
          ) : null}
        </p>
      ) : null}
      {card.state === 'failed' && card.problem !== null ? (
        <p className="text-caption text-danger" role="alert">
          {card.problem}
        </p>
      ) : null}
      {error !== null ? (
        <p className="text-caption text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </CardFrame>
  );
}
