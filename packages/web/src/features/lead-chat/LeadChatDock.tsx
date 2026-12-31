import { useCallback, useEffect, useRef } from 'react';
import { AssistantIcon, CloseIcon } from '../../components/icons';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { useLeadChatContext } from './LeadChatContext';
import { LeadChatView } from './LeadChatView';

const C = LEAD_CHAT_COPY;

/**
 * The floating project lead chat (ADR-0047 §1): a round button at the bottom right of every
 * project page and the panel it opens. The chat lives in the shell's provider, so closing the
 * panel keeps it (and the session) for the page's life; the stream is open only while a chat
 * surface shows. On the Lead page's Chat tab the same conversation fills the page, and the button
 * and panel step aside.
 *
 * A badge on the button counts what waits for the owner's decision in the chat (a Start card, a
 * workflow change, a file), so closing the panel never hides a question.
 */
export function LeadChatDock() {
  const ctx = useLeadChatContext();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const setPanelOpen = ctx?.setPanelOpen;
  const open = ctx?.panelOpen ?? false;
  const wasOpen = useRef(false);

  const close = useCallback(() => setPanelOpen?.(false), [setPanelOpen]);

  // Focus goes back to the button once the panel is gone: on a phone the button is hidden while the
  // sheet is open, so focusing it in the same tick as the close would do nothing.
  useEffect(() => {
    if (wasOpen.current && !open) buttonRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  if (ctx === null || ctx.pageShowing) return null;
  const { chat, projectId, projectName } = ctx;
  const waiting = chat.decisions;

  return (
    <>
      {open ? (
        <LeadChatView
          chat={chat}
          projectId={projectId}
          projectName={projectName}
          variant="panel"
          onClose={close}
        />
      ) : null}
      <button
        ref={buttonRef}
        type="button"
        aria-label={open ? C.close : C.open}
        aria-expanded={open}
        title={open ? C.close : C.open}
        data-testid="chat-button"
        onClick={() => (open ? close() : setPanelOpen?.(true))}
        className={`fixed right-4 bottom-4 z-40 size-12 items-center justify-center rounded-full border border-accent-fill-edge bg-accent-fill text-accent-fill-ink shadow-pop transition-transform duration-150 hover:scale-105 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas focus-visible:outline-none sm:right-6 sm:bottom-6 ${
          // The bottom sheet covers the button on narrow screens; its header has the close button.
          open ? 'hidden sm:inline-flex' : 'inline-flex'
        }`}
      >
        {open ? <CloseIcon size={20} /> : <AssistantIcon size={22} />}
        {!open && waiting > 0 ? (
          <span
            data-testid="chat-badge"
            className="absolute -top-1 -right-1 flex h-5 min-w-5 items-center justify-center rounded-full border-2 border-canvas bg-danger-emphasis px-1 text-micro font-semibold text-on-emphasis tabular-nums"
          >
            <span aria-hidden="true">{waiting}</span>
            <span className="sr-only">{C.waiting(waiting)}</span>
          </span>
        ) : null}
      </button>
    </>
  );
}
