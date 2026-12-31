import { useEffect } from 'react';
import { QUEUED_COPY as C } from '../lib/copy';
import { dismissQueued, useQueuedNotice } from '../lib/queued-notice';

/** How long the notice stays when the owner does nothing. */
const SHOW_MS = 12_000;

/**
 * "Queued, waits for a slot": shown after Start or an owner action answered `202` (ADR-0048). It is
 * a status line, not a dialog: it takes no focus and goes away by itself.
 */
export function QueuedNoticeBar() {
  const notice = useQueuedNotice();
  const id = notice?.id;
  useEffect(() => {
    if (id === undefined) return undefined;
    const timer = setTimeout(dismissQueued, SHOW_MS);
    return () => clearTimeout(timer);
  }, [id]);

  if (notice === null) return null;
  const a = notice.answer;
  const detail = 'resume' in a ? C.resume(a.resume.ticketKey) : C.start(a.request.ticketKey);
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-20 z-50 flex justify-center px-4">
      <div
        role="status"
        className="pointer-events-auto flex max-w-lg items-start gap-3 rounded-card border border-line bg-panel px-4 py-3 text-sm text-ink shadow-card"
      >
        <p>
          <strong className="font-semibold">{C.title}</strong> {detail}
        </p>
        <button
          type="button"
          onClick={dismissQueued}
          className="shrink-0 rounded px-1 text-dim hover:text-ink focus-visible:outline focus-visible:outline-2"
        >
          {C.dismiss}
        </button>
      </div>
    </div>
  );
}
