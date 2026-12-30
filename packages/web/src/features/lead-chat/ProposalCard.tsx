import type { LeadChatProposalDto, LeadChatProposalState } from '@acp/core/api';
import { Button } from '../../components/Button';
import { AlertIcon, BotIcon, SkillsIcon } from '../../components/icons';
import type { PillTone } from '../../components/Pill';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { CardFrame, useDecision } from './CardFrame';

const P = LEAD_CHAT_COPY.proposal;

const TONE: Record<LeadChatProposalState, PillTone> = {
  pending: 'accent',
  applied: 'success',
  discarded: 'neutral',
  written: 'warning',
  failed: 'danger',
};

/**
 * One skill or agent file the lead drafted (ADR-0035 §5, kept by ADR-0047 §1). The preview is the
 * file as the app writes it, shown as plain text (repository data, never HTML). Apply and Discard
 * while it waits, in Approve mode.
 */
export function ProposalCard({
  proposal,
  onDecide,
}: {
  proposal: LeadChatProposalDto;
  /**
   * Decides a pending file. Only Approve mode creates pending proposals; one made before the owner
   * switched to Auto stays decidable here rather than stuck.
   */
  onDecide: (decision: 'apply' | 'discard') => Promise<void>;
}) {
  const { pending, error, run } = useDecision();

  return (
    <CardFrame
      testId="chat-proposal"
      id={proposal.id}
      state={proposal.state}
      tone={TONE[proposal.state]}
      stateLabel={P.states[proposal.state]}
      stateTestId="chat-proposal-state"
      kind={P.kinds[proposal.kind]}
      icon={proposal.kind === 'skill' ? <SkillsIcon size={14} /> : <BotIcon size={14} />}
      title={<span className="font-mono text-caption">{proposal.slug}</span>}
      label={`${P.kinds[proposal.kind]} ${proposal.slug}`}
      footer={
        proposal.state === 'pending' ? (
          <div className="flex gap-2">
            <Button
              variant="primary"
              size="sm"
              disabled={pending !== null}
              aria-label={P.applyLabel(proposal.path)}
              onClick={() => void run('apply', () => onDecide('apply'))}
            >
              {P.apply}
            </Button>
            <Button
              size="sm"
              disabled={pending !== null}
              aria-label={P.discardLabel(proposal.path)}
              onClick={() => void run('discard', () => onDecide('discard'))}
            >
              {P.discard}
            </Button>
          </div>
        ) : null
      }
    >
      <p className="font-mono text-micro break-all text-dim">{proposal.path}</p>
      {proposal.replace ? (
        <p
          className="flex items-center gap-1.5 text-caption font-medium text-warning"
          data-testid="chat-proposal-replace"
        >
          <AlertIcon size={14} />
          {P.replaces}
        </p>
      ) : null}
      {proposal.state === 'failed' && proposal.problem !== null ? (
        <p className="text-caption text-danger" role="alert">
          {proposal.problem}
        </p>
      ) : null}
      <details className="group rounded-control border border-line bg-sunken">
        <summary className="cursor-pointer px-2 py-1 text-caption font-medium text-dim select-none hover:text-ink">
          {P.preview}
        </summary>
        <pre
          className="max-h-64 overflow-auto border-t border-line px-2 py-1.5 font-mono text-micro whitespace-pre-wrap break-words text-ink"
          data-testid="chat-proposal-content"
        >
          {proposal.content}
        </pre>
      </details>
      {error !== null ? (
        <p className="text-caption text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </CardFrame>
  );
}
