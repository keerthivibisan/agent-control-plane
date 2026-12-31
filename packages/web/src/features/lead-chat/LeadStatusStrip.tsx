import { useEffect, useId, useState } from 'react';
import { Pill, type PillTone } from '../../components/Pill';
import {
  isLeadUnavailable,
  isProjectLeadPath,
  projectLeadPaths,
  projectLeadSchemas,
} from '../../lib/api';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { useApiQuery, useQueryStore } from '../../lib/query';
import { href } from '../../lib/router';
import type { ProjectLeadDto } from '@acp/core/api';

const S = LEAD_CHAT_COPY.strip;

/** How often the lead and its queue are read while the chat shows. */
export const STRIP_POLL_MS = 5_000;

interface LeadWord {
  label: string;
  tone: PillTone;
  tip: string | null;
}

/** The lead's state in a word: off, stopped, waiting for the owner, working or idle. */
export function leadWord(lead: ProjectLeadDto): LeadWord {
  if (!lead.enabled) return { label: S.off, tone: 'neutral', tip: S.offTip };
  if (lead.needsContinue || lead.state === 'interrupted') {
    return { label: S.stopped, tone: 'warning', tip: null };
  }
  if (lead.openQuestions.length > 0) return { label: S.waiting, tone: 'warning', tip: null };
  if (lead.state === 'idle') return { label: S.idle, tone: 'neutral', tip: null };
  return { label: S.working, tone: 'accent', tip: null };
}

/** One dot per slot, filled for those in use: how full the machine is, at a glance. */
function SlotDots({ used, total }: { used: number; total: number }) {
  const dots = Array.from({ length: Math.min(total, 8) }, (_, n) => n < used);
  return (
    <span aria-hidden="true" className="flex items-center gap-0.5">
      {dots.map((filled, n) => (
        <span
          key={n}
          className={`size-1.5 rounded-full ${filled ? 'bg-accent' : 'border border-line-strong'}`}
        />
      ))}
    </span>
  );
}

/**
 * The lead's state, its slots and its queue, always in view above the conversation (UI bar,
 * 0.7.0). The state comes from the lead read the Lead page also uses. The slots and the queue come
 * from `GET …/lead/queue` (ADR-0048 §3, P5): a server without it answers 404 and that part stays
 * hidden, so the strip lights up on its own when the queue lands.
 */
export function LeadStatusStrip({ projectId }: { projectId: string }) {
  const store = useQueryStore();
  const lead = useApiQuery(projectLeadPaths.lead(projectId), projectLeadSchemas.lead);
  const queueRead = useApiQuery(projectLeadPaths.queue(projectId), projectLeadSchemas.queue);

  // The panel is not the Lead page: it keeps its own reads fresh while it shows.
  useEffect(() => {
    const matches = isProjectLeadPath(projectId);
    // Nothing is read for a tab nobody looks at.
    const timer = setInterval(() => {
      if (!document.hidden) store.invalidate(matches);
    }, STRIP_POLL_MS);
    return () => clearInterval(timer);
  }, [store, projectId]);
  const [explaining, setExplaining] = useState(false);
  const noteId = useId();

  if (lead.data === undefined && isLeadUnavailable(lead.error)) return null;
  const word = lead.data === undefined ? null : leadWord(lead.data);
  const cap = queueRead.data?.capacity;
  const queued = queueRead.data?.queued.length ?? 0;
  if (word === null && cap === undefined) return null;

  const hold = cap?.hold ?? null;
  const holdWhy = hold === null ? null : (S.holdWhy[hold] ?? null);

  return (
    <div className="flex flex-col gap-1.5">
      <div
        className="flex flex-wrap items-center gap-x-2 gap-y-1.5"
        role="group"
        aria-label={S.label}
        data-testid="chat-lead-strip"
      >
        {word !== null ? (
          <Pill
            tone={word.tone}
            testId="chat-lead-state"
            {...(word.tip === null ? {} : { title: word.tip })}
          >
            {word.label}
          </Pill>
        ) : null}
        {cap !== undefined ? (
          <>
            <button
              type="button"
              className="inline-flex h-5 items-center gap-1.5 rounded-full border border-line px-2 text-caption text-dim tabular-nums hover:border-line-strong hover:text-ink"
              data-testid="chat-lead-slots"
              aria-label={S.slotsLabel(cap.usedOnMachine, cap.slots)}
              aria-expanded={explaining}
              aria-controls={noteId}
              onClick={() => setExplaining((o) => !o)}
            >
              <SlotDots used={cap.usedOnMachine} total={cap.slots} />
              {S.slots(cap.usedOnMachine, cap.slots)}
            </button>
            {queued > 0 ? (
              <span
                className="inline-flex h-5 items-center rounded-full border border-line px-2 text-caption text-dim tabular-nums"
                data-testid="chat-lead-queue"
                aria-label={S.queueLabel(queued)}
              >
                {S.queue(queued)}
              </span>
            ) : null}
            {hold !== null ? (
              <span
                className="inline-flex h-5 items-center rounded-full border border-warning/50 bg-warning-soft px-2 text-caption font-medium text-warning"
                data-testid="chat-lead-hold"
              >
                {S.hold}
              </span>
            ) : null}
          </>
        ) : null}
        <a className="ml-auto text-caption" href={href.projectPage(projectId, 'lead')}>
          {S.openLead}
        </a>
      </div>
      {/* The why is text on the page, not a tooltip: touch, keyboard and screen readers get it. */}
      {holdWhy !== null ? (
        <p className="text-caption text-warning" data-testid="chat-lead-hold-why">
          {S.holdNote(holdWhy)}
        </p>
      ) : null}
      {cap !== undefined ? (
        <p
          id={noteId}
          hidden={!explaining}
          className="rounded-control border border-line bg-panel px-2.5 py-1.5 text-caption text-dim"
          data-testid="chat-lead-slots-why"
        >
          {cap.summary}
        </p>
      ) : null}
    </div>
  );
}
