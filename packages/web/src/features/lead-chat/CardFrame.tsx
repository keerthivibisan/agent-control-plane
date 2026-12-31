import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Pill, type PillTone } from '../../components/Pill';

/** The rule on a card's left edge says where it stands at a glance; the pill says it in words. */
const RULE: Record<PillTone, string> = {
  neutral: 'before:bg-line-strong',
  accent: 'before:bg-accent',
  success: 'before:bg-success',
  warning: 'before:bg-warning',
  danger: 'before:bg-danger',
  done: 'before:bg-done',
};

/**
 * The frame of every inline card in the chat (a skill or agent file, a Start card, a workflow
 * change): what it is, what it is about, where it stands, then its body and the owner's buttons.
 * One shape, so a card is learned once.
 */
export function CardFrame({
  testId,
  id,
  state,
  tone,
  stateLabel,
  stateTestId,
  kind,
  icon,
  title,
  label,
  children,
  footer,
}: {
  testId: string;
  id: string;
  state: string;
  tone: PillTone;
  stateLabel: string;
  stateTestId: string;
  /** What kind of card it is ("Workflow change"). */
  kind: string;
  icon: ReactNode;
  title: ReactNode;
  /** The accessible name of the card. */
  label: string;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const lastState = useRef(state);
  // A decision removes the button that was pressed: focus would fall to the page's top. When the
  // card's state changes while focus was in it (or lost with the button), the card takes focus.
  useEffect(() => {
    if (lastState.current === state) return;
    lastState.current = state;
    const el = ref.current;
    if (el === null) return;
    const active = document.activeElement;
    if (active === null || active === document.body || el.contains(active)) el.focus();
  }, [state]);

  return (
    <article
      ref={ref}
      tabIndex={-1}
      className={`relative flex flex-col gap-2.5 overflow-hidden rounded-card border border-line bg-panel py-3 pr-3 pl-4 shadow-card focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none before:absolute before:inset-y-0 before:left-0 before:w-1 ${RULE[tone]}`}
      data-testid={testId}
      data-card-id={id}
      data-state={state}
      aria-label={label}
    >
      <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="flex items-center gap-1.5 text-caption font-medium text-dim">
          {icon}
          {kind}
        </span>
        <span className="ml-auto">
          <Pill tone={tone} testId={stateTestId}>
            {stateLabel}
          </Pill>
        </span>
        <div className="w-full min-w-0 text-body leading-snug font-semibold break-words text-ink">
          {title}
        </div>
      </header>
      {children}
      {footer}
    </article>
  );
}

/** One decision at a time on a card: the pending label, and the refusal in words. */
export function useDecision() {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (which: string, work: () => Promise<unknown>) => {
    setPending(which);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  }, []);
  return { pending, error, run };
}
