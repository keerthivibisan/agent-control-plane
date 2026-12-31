import type {
  WorkflowDiff,
  WorkflowDiffField,
  WorkflowProposalDto,
  WorkflowProposalState,
} from '@acp/core/api';
import { useRef, useState, type ReactNode } from 'react';
import { Button } from '../../components/Button';
import { ShieldAlertIcon, WorkflowIcon } from '../../components/icons';
import type { PillTone } from '../../components/Pill';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { href } from '../../lib/router';
import { CardFrame, useDecision } from './CardFrame';
import { Confirm } from './Confirm';

const W = LEAD_CHAT_COPY.workflow;

const TONE: Record<WorkflowProposalState, PillTone> = {
  pending: 'accent',
  applied: 'success',
  discarded: 'neutral',
  stale: 'warning',
  failed: 'danger',
};

type Mark = 'added' | 'removed' | 'changed';

const MARK: Record<Mark, { glyph: string; word: string; row: string; glyphClass: string }> = {
  added: { glyph: '+', word: 'Added', row: 'bg-success-soft', glyphClass: 'text-success' },
  removed: { glyph: '−', word: 'Removed', row: 'bg-danger-soft', glyphClass: 'text-danger' },
  changed: { glyph: '~', word: 'Changed', row: 'bg-warning-soft', glyphClass: 'text-warning' },
};

/** One line of the diff, drawn like a diff line: a sign, a tinted row, the words. */
function Row({ mark, children }: { mark: Mark; children: ReactNode }) {
  const m = MARK[mark];
  return (
    <li className={`flex gap-2 rounded-control px-2 py-1 ${m.row}`} data-mark={mark}>
      <span
        aria-hidden="true"
        className={`w-3 shrink-0 text-center font-mono font-semibold ${m.glyphClass}`}
      >
        {m.glyph}
      </span>
      <span className="sr-only">{m.word}: </span>
      <div className="min-w-0 flex-1 text-caption break-words text-ink">{children}</div>
    </li>
  );
}

const fieldName = (field: string): string => W.fields[field] ?? field;

/** "Role: planner → implementer"; an empty side reads as "nothing". */
function FieldChange({ f }: { f: WorkflowDiffField }) {
  return (
    <span>
      <span className="text-dim">{fieldName(f.field)}: </span>
      <span className="line-through decoration-danger/60">{f.before ?? W.empty}</span>
      <span aria-hidden="true" className="px-1 text-dim">
        →
      </span>
      <span className="sr-only"> to </span>
      <span className="font-medium">{f.after ?? W.empty}</span>
    </span>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h4 className="text-micro font-semibold text-dim">{title}</h4>
      <ul className="flex flex-col gap-1">{children}</ul>
    </section>
  );
}

/** True when the diff has no line to show (the proposal only restates the playbook). */
export function diffIsEmpty(d: WorkflowDiff): boolean {
  return (
    d.playbook.length === 0 &&
    d.blocks.added.length === 0 &&
    d.blocks.removed.length === 0 &&
    d.blocks.changed.length === 0 &&
    d.arrows.added.length === 0 &&
    d.arrows.removed.length === 0 &&
    d.limits.length === 0
  );
}

/** The change as a list: playbook fields, blocks, arrows and limits (ADR-0047 §6). */
function DiffList({ diff }: { diff: WorkflowDiff }) {
  const S = W.sections;
  return (
    <div className="flex flex-col gap-2.5" data-testid="chat-workflow-diff">
      {diff.playbook.length > 0 ? (
        <Group title={S.playbook}>
          {diff.playbook.map((f) => (
            <Row key={f.field} mark="changed">
              <FieldChange f={f} />
            </Row>
          ))}
        </Group>
      ) : null}
      {diff.blocks.added.length > 0 ? (
        <Group title={S.added}>
          {diff.blocks.added.map((b) => (
            <Row key={b.id} mark="added">
              {b.label}
            </Row>
          ))}
        </Group>
      ) : null}
      {diff.blocks.removed.length > 0 ? (
        <Group title={S.removed}>
          {diff.blocks.removed.map((b) => (
            <Row key={b.id} mark="removed">
              {b.label}
            </Row>
          ))}
        </Group>
      ) : null}
      {diff.blocks.changed.length > 0 ? (
        <Group title={S.changed}>
          {diff.blocks.changed.map((b) => (
            <Row key={b.id} mark="changed">
              <span className="font-medium">{b.label}</span>
              <ul className="mt-0.5 flex flex-col gap-0.5">
                {b.fields.map((f) => (
                  <li key={f.field}>
                    <FieldChange f={f} />
                  </li>
                ))}
              </ul>
            </Row>
          ))}
        </Group>
      ) : null}
      {diff.arrows.added.length > 0 ? (
        <Group title={S.arrowsAdded}>
          {diff.arrows.added.map((a) => (
            <Row key={a} mark="added">
              {a}
            </Row>
          ))}
        </Group>
      ) : null}
      {diff.arrows.removed.length > 0 ? (
        <Group title={S.arrowsRemoved}>
          {diff.arrows.removed.map((a) => (
            <Row key={a} mark="removed">
              {a}
            </Row>
          ))}
        </Group>
      ) : null}
      {diff.limits.length > 0 ? (
        <Group title={S.limits}>
          {diff.limits.map((f) => (
            <Row key={f.field} mark="changed">
              <FieldChange f={f} />
            </Row>
          ))}
        </Group>
      ) : null}
      {diffIsEmpty(diff) ? <p className="text-caption text-dim">{W.nothingChanged}</p> : null}
    </div>
  );
}

/** "Flow in words" before and after, side by side where there is room (ADR-0040's words). */
function Flow({ diff, isNew }: { diff: WorkflowDiff; isNew: boolean }) {
  const column = (title: string, lines: string[], testId: string) => (
    <div
      className="min-w-0 flex-1 rounded-control border border-line bg-sunken px-2.5 py-2"
      data-testid={testId}
    >
      <h5 className="mb-1 text-micro font-semibold text-dim">{title}</h5>
      {lines.length === 0 ? (
        <p className="text-caption text-dim">{isNew ? W.flowNone : W.empty}</p>
      ) : (
        <ol className="flex list-decimal flex-col gap-0.5 pl-4 text-caption marker:text-dim">
          {lines.map((l, n) => (
            <li key={n} className="break-words">
              {l}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      {column(W.flowBefore, diff.flowBefore, 'chat-workflow-before')}
      {column(W.flowAfter, diff.flowAfter, 'chat-workflow-after')}
    </div>
  );
}

/**
 * The lead's workflow proposal (ADR-0047 §6): what would change as a list, the flow in words
 * before and after, the "Weakens the safety floor" mark with its second confirmation, and Approve
 * and Discard. Nothing is saved until Approve, in Approve and in Auto mode alike. The server
 * checks the playbook's `updatedAt`, so a change made meanwhile comes back as "Out of date".
 */
export function WorkflowDiffCard({
  proposal,
  projectId,
  mode,
  onDecide,
}: {
  proposal: WorkflowProposalDto;
  projectId: string;
  /** Auto never applies to workflow changes; the card says so. */
  mode: 'approve' | 'auto';
  onDecide: (decision: 'approve' | 'discard', confirmWeakening: boolean) => Promise<void>;
}) {
  const { pending, error, run } = useDecision();
  const [confirming, setConfirming] = useState(false);
  const approveRef = useRef<HTMLButtonElement>(null);
  const { diff } = proposal;
  const weakens = diff.weakensFloor.length > 0;
  const isNew = proposal.playbookId === null;
  const open = proposal.state === 'pending';
  // Back from the confirmation: the buttons return, and focus with them (on Approve).
  const goBack = () => {
    setConfirming(false);
    requestAnimationFrame(() => approveRef.current?.focus());
  };

  return (
    <CardFrame
      testId="chat-workflow-card"
      id={proposal.id}
      state={proposal.state}
      tone={proposal.state === 'pending' && weakens ? 'danger' : TONE[proposal.state]}
      stateLabel={W.states[proposal.state]}
      stateTestId="chat-workflow-state"
      kind={W.kind}
      icon={<WorkflowIcon size={14} />}
      label={`${W.kind}: ${proposal.playbookName}`}
      title={
        <>
          {isNew ? <span className="mr-2 text-dim">{W.newPlaybook}</span> : null}
          {proposal.playbookName}
        </>
      }
      footer={
        open && !confirming ? (
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap gap-2">
              <Button
                ref={approveRef}
                variant="primary"
                size="sm"
                disabled={pending !== null}
                aria-label={W.approveLabel(proposal.playbookName)}
                onClick={() =>
                  weakens
                    ? setConfirming(true)
                    : void run('approve', () => onDecide('approve', false))
                }
              >
                {pending === 'approve' ? '…' : W.approve}
              </Button>
              <Button
                size="sm"
                disabled={pending !== null}
                aria-label={W.discardLabel(proposal.playbookName)}
                onClick={() => void run('discard', () => onDecide('discard', false))}
              >
                {W.discard}
              </Button>
            </div>
            {mode === 'auto' ? (
              <p className="text-micro text-dim" data-testid="chat-workflow-auto-note">
                {LEAD_CHAT_COPY.autoNotForWorkflows}
              </p>
            ) : null}
          </div>
        ) : null
      }
    >
      <p className="text-caption leading-relaxed break-words" data-testid="chat-workflow-summary">
        {proposal.summary}
      </p>

      {weakens ? (
        <div
          className="flex flex-col gap-1.5 rounded-control border border-danger/50 bg-danger-soft px-3 py-2"
          data-testid="chat-workflow-weakens"
        >
          <p className="flex items-center gap-1.5 text-caption font-semibold text-danger">
            <ShieldAlertIcon size={15} />
            {W.weakens}
          </p>
          <ul className="list-disc pl-5 text-caption text-ink marker:text-danger">
            {diff.weakensFloor.map((w, n) => (
              <li key={`${w.kind}-${n}`} className="break-words">
                <span className="font-medium">{W.weakenKinds[w.kind]}.</span> {w.words}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {proposal.state === 'stale' ? (
        <p className="text-caption text-warning" role="alert" data-testid="chat-workflow-stale">
          {W.staleText}
        </p>
      ) : null}
      {proposal.state === 'applied' ? (
        <p className="text-caption text-success" data-testid="chat-workflow-applied">
          {W.appliedText}{' '}
          <a className="font-medium" href={href.projectPage(projectId, 'workflow')}>
            {W.openWorkflow}
          </a>
        </p>
      ) : null}
      {proposal.state === 'failed' && proposal.problem !== null ? (
        <p className="text-caption text-danger" role="alert">
          {proposal.problem}
        </p>
      ) : null}

      <details open={open} className="group flex flex-col gap-2">
        <summary className="cursor-pointer text-caption font-medium text-dim select-none hover:text-ink">
          {W.changes}
        </summary>
        <div className="mt-2 flex flex-col gap-3">
          <DiffList diff={diff} />
          <div className="flex flex-col gap-1.5">
            <h4 className="text-micro font-semibold text-dim">{W.flow}</h4>
            <Flow diff={diff} isNew={isNew} />
          </div>
        </div>
      </details>

      {confirming && open ? (
        <Confirm
          label={W.confirmTitle}
          testId="chat-workflow-confirm"
          className="flex flex-col gap-2 rounded-control border border-danger/50 bg-danger-soft px-3 py-2.5"
          onCancel={goBack}
        >
          <p className="text-caption">
            <span className="font-semibold">{W.confirmTitle}</span> {W.confirmText}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="danger"
              size="sm"
              disabled={pending !== null}
              onClick={() => void run('confirm', () => onDecide('approve', true))}
            >
              {pending === 'confirm' ? '…' : W.confirm}
            </Button>
            <Button size="sm" disabled={pending !== null} onClick={goBack}>
              {W.back}
            </Button>
          </div>
        </Confirm>
      ) : null}
      {error !== null ? (
        <p className="text-caption text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </CardFrame>
  );
}
