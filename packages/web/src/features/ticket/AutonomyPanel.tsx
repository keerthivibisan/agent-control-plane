import type { RunDecision } from '@acp/core';
import type { RunDetailDto } from '@acp/core/api';
import { useId, useState } from 'react';
import { Button } from '../../components/Button';
import { AlertIcon } from '../../components/icons';
import { Select, hintClass, labelClass } from '../../components/Input';
import { Badge } from '../../components/Pill';
import { continueRun, playbookPaths, playbookSchemas, startWithPlaybook } from '../../lib/api';
import { LEAD_AUTONOMY_COPY } from '../../lib/copy';
import { useApiQuery } from '../../lib/query';
import { ActionError } from '../control/bits';
import { useTicketAction } from './actions';

const C = LEAD_AUTONOMY_COPY.run;

/** The blocks the lead skipped, in the order it skipped them (ADR-0046 §6.2, §9). */
export function skippedBlocksOf(run: Pick<RunDetailDto, 'decisions'>): string[] {
  return (run.decisions ?? []).filter((d) => d.kind === 'skip').map((d) => d.subject.label);
}

/** One decision as a sentence for the owner: who, what, and the reason when there is one. */
export function decisionSentence(d: RunDecision): { line: string; reason: string | null } {
  const who = C.decisionBy[d.by];
  return {
    line: `${who} ${C.decisionKind[d.kind]} ${d.subject.label}`,
    reason: d.reason === '' ? null : d.reason,
  };
}

/** Where the playbook came from, in words; unknown sources read as the plain playbook line. */
export function playbookWords(run: Pick<RunDetailDto, 'playbook'>): {
  name: string;
  source: string | null;
} {
  const p = run.playbook;
  if (p === undefined) return { name: C.playbookDefault, source: null };
  return {
    name: p.name === null ? C.playbookDefault : C.playbookLine(p.name),
    source: C.source[p.source],
  };
}

/**
 * The run's playbook: its name and who chose it. A run from before playbooks shows nothing. The
 * mode shows beside it for a guided or open run (ADR-0046 §3, §9).
 */
export function PlaybookLine({ run }: { run: RunDetailDto }) {
  if (run.playbook === undefined && run.leadAutonomy === undefined) return null;
  const { name, source } = playbookWords(run);
  return (
    <p
      className="mx-5 mb-3 flex flex-wrap items-baseline gap-x-2 text-caption"
      data-testid="run-playbook"
    >
      <span className="font-medium text-ink" data-testid="run-playbook-name">
        {name}
      </span>
      {source !== null ? (
        <span className="text-dim" data-testid="run-playbook-source">
          {source}
        </span>
      ) : null}
      {run.leadAutonomy !== undefined ? (
        <Badge testId="run-autonomy">{C.modeWord(LEAD_AUTONOMY_COPY.word[run.leadAutonomy])}</Badge>
      ) : null}
    </p>
  );
}

/** "Waiting for the project lead to choose": the fallback and a button to start now (§7.2, §7.4). */
export function PlaybookHold({ run }: { run: RunDetailDto }) {
  const hold = run.hold;
  const projectId = run.projectId;
  const list = useApiQuery(
    hold === null || hold === undefined ? null : playbookPaths.list(projectId),
    playbookSchemas.list,
  ).data;
  const start = useTicketAction(startWithPlaybook);
  const resume = useTicketAction(continueRun);
  const id = useId();
  const [picked, setPicked] = useState<string | null>(null);
  if (hold === null || hold === undefined) return null;
  // ADR-0046 §7.5: a restart ended the wait; the owner's Continue starts the run's own playbook.
  if (hold.recovered === true) {
    return (
      <div
        role="status"
        data-testid="playbook-hold-recovered"
        className="mx-5 mb-4 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-control border border-warning/30 bg-warning-soft px-4 py-3"
      >
        <AlertIcon size={16} className="shrink-0 self-start text-warning" />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-ink">{C.holdRecoveredTitle}</p>
          <p className="text-dim">
            {run.playbook?.name !== undefined && run.playbook.name !== null
              ? C.holdRecoveredText(run.playbook.name)
              : C.holdRecoveredTextNone}
          </p>
        </div>
        <Button
          variant="primary"
          disabled={resume.pending}
          onClick={() => void resume.run(run.id)}
          data-testid="playbook-hold-continue"
        >
          {resume.pending ? C.holdRecoveredPending : C.holdRecoveredAction}
        </Button>
        {resume.error ? (
          <div className="basis-full">
            <ActionError error={resume.error} message={C.holdRecoveredFailed} />
          </div>
        ) : null}
      </div>
    );
  }
  const playbooks = list?.playbooks ?? [];
  const fallbackId = run.playbook?.id ?? null;
  const chosen = picked ?? fallbackId ?? playbooks.find((p) => p.isDefault)?.id ?? '';
  const chosenName = playbooks.find((p) => p.id === chosen)?.name;
  return (
    <div
      role="status"
      data-testid="playbook-hold"
      className="mx-5 mb-4 flex flex-col gap-3 rounded-control border border-warning/30 bg-warning-soft px-4 py-3"
    >
      <div className="flex items-start gap-3">
        <AlertIcon size={16} className="mt-0.5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-ink">{C.holdTitle}</p>
          <p className="text-dim" data-testid="playbook-hold-fallback">
            {run.playbook?.name !== undefined && run.playbook.name !== null
              ? C.holdFallback(run.playbook.name)
              : C.holdFallbackNone}
          </p>
          <p className={hintClass}>{C.holdUntil(new Date(hold.expiresAt).toLocaleTimeString())}</p>
        </div>
      </div>
      {playbooks.length > 0 ? (
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <label htmlFor={id} className={labelClass}>
              {C.startWithLabel}
            </label>
            <Select
              id={id}
              value={chosen}
              onChange={(e) => setPicked(e.target.value)}
              className="max-w-xs"
              data-testid="playbook-hold-select"
            >
              {playbooks.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          </div>
          <Button
            variant="primary"
            disabled={start.pending || chosen === ''}
            onClick={() => void start.run(run.id, chosen)}
            data-testid="playbook-hold-start"
          >
            {C.startWith(chosenName ?? '')}
          </Button>
        </div>
      ) : null}
      {start.error ? <ActionError error={start.error} message={C.startWithFailed} /> : null}
    </div>
  );
}

/** The run's decisions in order, and the blocks it skipped (§9). Nothing when there are none. */
export function DecisionList({ run }: { run: RunDetailDto }) {
  const decisions = run.decisions ?? [];
  if (decisions.length === 0) return null;
  const skipped = skippedBlocksOf(run);
  return (
    <div className="mx-5 mb-3 flex flex-col gap-1.5 text-caption" data-testid="run-decisions">
      <p className="font-medium text-ink">{C.decisionsTitle}</p>
      <ol className="flex flex-col gap-1">
        {decisions.map((d) => {
          const s = decisionSentence(d);
          return (
            <li key={d.seq} data-testid="run-decision" data-kind={d.kind}>
              <span>{s.line}</span>
              {s.reason !== null ? (
                <span className="text-dim"> · {C.decisionWhy(s.reason)}</span>
              ) : null}
            </li>
          );
        })}
      </ol>
      {skipped.length > 0 ? (
        <p className="flex flex-wrap items-center gap-1.5" data-testid="run-skipped">
          <span className="text-dim">{C.skipped}:</span>
          {skipped.map((label) => (
            <span
              key={label}
              className="rounded border border-line bg-sunken px-1.5 py-0.5 text-dim line-through"
            >
              {label}
            </span>
          ))}
        </p>
      ) : null}
    </div>
  );
}

/**
 * What the plan approval shows of the run's autonomy (ADR-0046 §9): the playbook, who chose it and
 * why, the blocks skipped and the mode. Only for a run whose project lets the lead decide, or one
 * the lead already decided something on.
 */
export function PlanAutonomy({ run }: { run: RunDetailDto }) {
  if (run.leadAutonomy === undefined && (run.decisions ?? []).length === 0) return null;
  const { name, source } = playbookWords(run);
  const chosen = (run.decisions ?? []).find((d) => d.kind === 'playbook');
  const skipped = skippedBlocksOf(run);
  return (
    <div
      className="flex flex-col gap-1 rounded-control border border-line bg-sunken px-3 py-2.5 text-caption"
      data-testid="plan-autonomy"
    >
      <p>
        <span className="font-medium text-ink">{name}</span>
        {source !== null ? <span className="text-dim"> · {source}</span> : null}
        {run.leadAutonomy !== undefined ? (
          <span className="text-dim">
            {' '}
            · {C.modeWord(LEAD_AUTONOMY_COPY.word[run.leadAutonomy])}
          </span>
        ) : null}
      </p>
      {chosen !== undefined && chosen.reason !== '' ? (
        <p className="text-dim" data-testid="plan-autonomy-why">
          {C.decisionWhy(chosen.reason)}
        </p>
      ) : null}
      <p className="text-dim" data-testid="plan-autonomy-skipped">
        {skipped.length === 0 ? C.skippedNone : C.skippedBlocks(skipped.join(', '))}
      </p>
    </div>
  );
}
