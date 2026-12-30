import * as RadixDialog from '@radix-ui/react-dialog';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { CloseIcon } from './icons';

/**
 * A modal dialog (Radix Dialog): a dimmed backdrop, a labelled `role="dialog"` panel with
 * `aria-modal`, focus moved in on open (to `[data-autofocus]`, else the first control), Tab kept
 * inside, Escape and a click on the backdrop close it, and focus returns to whatever opened it
 * (unless a dialog opened as this one closed: that one gives it back when it closes).
 *
 * Open while mounted: the parent renders it to open it and removes it to close it (`onClose` is
 * the request to close). The same API as the board's own dialog, so features can switch over.
 * The panel carries Radix's `data-state`; never put the app's own `data-state` on it.
 */
/** The opener of a dialog that closed in this tick, for a dialog opened in the same render. */
const handoff: { opener: HTMLElement | null } = { opener: null };

export function Dialog({
  title,
  description,
  onClose,
  children,
  testId,
  wide = false,
  closeLabel,
  placement = 'top',
  footer,
}: {
  title: string;
  description?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  testId?: string;
  wide?: boolean;
  /** Accessible name of a close (×) button in the corner; no button without it. */
  closeLabel?: string;
  /**
   * `top` (the default) sits near the top and grows with its content. `centered` is for a dialog
   * with a long list: it is centred below the top bar and the demo banner, its body scrolls inside
   * it, and on a phone it is a full-height sheet. Both keep `footer` in view.
   */
  placement?: 'top' | 'centered';
  /** Buttons that stay in view under a scrolling body (`centered`), else just below the body. */
  footer?: ReactNode;
}) {
  const sheet = placement === 'centered';
  const panelRef = useRef<HTMLDivElement>(null);
  // Whatever had focus before the dialog opened gets it back when the dialog goes away (Radix only
  // does this for its own Trigger). Radix runs the close autofocus just after unmount (next tick).
  const openerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const active = document.activeElement;
    // Opened in the same render that closed another dialog (the palette's "New ticket"): focus
    // was in the closed one, so this one takes over its opener.
    openerRef.current =
      active instanceof HTMLElement && active !== document.body ? active : handoff.opener;
    return () => {
      handoff.opener = openerRef.current;
      window.setTimeout(() => {
        handoff.opener = null;
      }, 0);
    };
  }, []);

  return (
    <RadixDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <RadixDialog.Portal>
        {/* The overlay is also the scroll container, so a tall dialog scrolls with the wheel. */}
        <RadixDialog.Overlay
          className={`fixed inset-0 z-50 flex justify-center overflow-y-auto bg-overlay data-[state=open]:animate-fade-in ${
            sheet ? 'max-sm:items-stretch sm:px-4 sm:py-[7.5rem]' : 'items-start px-4 py-[8vh]'
          }`}
        >
          <RadixDialog.Content
            ref={panelRef}
            aria-modal="true"
            data-testid={testId}
            // Without a description, say so; otherwise Radix warns about a missing one.
            {...(description ? {} : { 'aria-describedby': undefined })}
            onOpenAutoFocus={(e) => {
              const target = panelRef.current?.querySelector<HTMLElement>('[data-autofocus]');
              if (target) {
                e.preventDefault();
                // Without preventScroll, a target at the foot of a dialog taller than the window
                // (the Start dialog's Start button) scrolls the overlay down on open, so the title
                // and the first choices start hidden above the top (WG-F).
                target.focus({ preventScroll: true });
              }
            }}
            onCloseAutoFocus={(e) => {
              // To the opener captured above, not to a Radix trigger (there is none), and only
              // while focus is still in this dialog or nowhere: a dialog opened as this one closed
              // keeps its own focus.
              e.preventDefault();
              const active = document.activeElement;
              const lost =
                active === null ||
                active === document.body ||
                panelRef.current?.contains(active) === true;
              const opener = openerRef.current;
              if (lost && opener?.isConnected) opener.focus();
            }}
            className={`relative w-full ${wide ? 'max-w-xl' : 'max-w-md'} border border-line bg-panel-raised shadow-pop focus:outline-none data-[state=open]:animate-dialog-in ${
              sheet
                ? 'flex flex-col max-sm:h-dvh max-sm:max-w-none max-sm:rounded-none max-sm:border-0 sm:my-auto sm:max-h-[calc(100dvh-15rem)] sm:rounded-overlay'
                : 'rounded-overlay p-4'
            }`}
          >
            <div className={sheet ? 'shrink-0 px-4 pt-4' : ''}>
              <RadixDialog.Title className="pr-10 text-title font-semibold">
                {title}
              </RadixDialog.Title>
              {description ? (
                <RadixDialog.Description className="mt-1 text-dim">
                  {description}
                </RadixDialog.Description>
              ) : null}
            </div>
            {closeLabel ? (
              <RadixDialog.Close
                aria-label={closeLabel}
                className="absolute top-3 right-3 inline-flex size-8 items-center justify-center rounded-control text-dim transition-colors hover:bg-hover hover:text-ink"
              >
                <CloseIcon size={16} />
              </RadixDialog.Close>
            ) : null}
            {sheet ? (
              <>
                <div className="mt-4 min-h-0 flex-1 overflow-y-auto px-4 pb-4">{children}</div>
                {footer ? (
                  <div className="shrink-0 rounded-b-overlay border-t border-line bg-sunken px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
                    {footer}
                  </div>
                ) : null}
              </>
            ) : (
              <>
                <div className="mt-4">{children}</div>
                {footer ? <div className="mt-4">{footer}</div> : null}
              </>
            )}
          </RadixDialog.Content>
        </RadixDialog.Overlay>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
