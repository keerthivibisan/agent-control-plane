import { MAX_LEAD_CHAT_MESSAGE } from '@acp/core/api';
import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from 'react';
import { Button } from '../../components/Button';
import { SendIcon } from '../../components/icons';
import { fieldClass } from '../../components/Input';
import { LEAD_CHAT_COPY } from '../../lib/copy';

const C = LEAD_CHAT_COPY;

export type QuickAction = { id: string; label: string; action: 'send' | 'fill'; prompt: string };

export interface ComposerHandle {
  /** Puts text in the box for the owner to finish, caret at the end. */
  fill: (text: string) => void;
}

/** Longest the box grows, in px, before it scrolls. */
const MAX_HEIGHT = 168;

/**
 * The message box: Enter sends, Shift+Enter adds a line, and the box grows with its text. The quick
 * actions sit above it while the box is empty: a question or a Start card request sends at once
 * (nothing it does needs no approval), an "Add a ticket" waits for the owner's words.
 */
export function Composer({
  onSend,
  disabled,
  sending,
  showChips,
  composerRef,
}: {
  onSend: (text: string) => Promise<unknown>;
  /** The chat has ended: the box is replaced by the caller. */
  disabled?: boolean;
  sending: boolean;
  showChips: boolean;
  composerRef?: Ref<ComposerHandle>;
}) {
  const [text, setText] = useState('');
  const areaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    areaRef.current?.focus();
  }, []);

  // Grow with the text, up to a limit.
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, [text]);

  const fill = (value: string) => {
    setText(value);
    const el = areaRef.current;
    if (el) {
      el.focus();
      // After React writes the value: the caret at the end, ready to type.
      requestAnimationFrame(() => el.setSelectionRange(value.length, value.length));
    }
  };
  useImperativeHandle(composerRef, () => ({ fill }));

  const submit = async (value: string) => {
    if (value.trim() === '' || sending) return;
    setText('');
    await onSend(value);
    areaRef.current?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit(text);
    }
  };

  const chips = showChips && text === '' && !disabled;

  return (
    <div className="flex flex-col gap-2">
      {chips ? (
        <ul
          aria-label={C.chipsLabel}
          className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5"
          data-testid="chat-chips"
        >
          {C.chips.map((chip) => (
            <li key={chip.id} className="shrink-0">
              <button
                type="button"
                disabled={sending}
                onClick={() =>
                  chip.action === 'send' ? void submit(chip.prompt) : fill(chip.prompt)
                }
                className="rounded-full border border-line bg-control px-3 py-1 text-caption font-medium text-ink transition-colors hover:border-accent hover:bg-accent-soft disabled:opacity-50"
                data-chip={chip.id}
              >
                {chip.label}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-end gap-2">
        <textarea
          ref={areaRef}
          aria-label={C.input}
          placeholder={C.placeholder}
          rows={1}
          maxLength={MAX_LEAD_CHAT_MESSAGE}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
          className={`${fieldClass} max-h-42 min-h-10 flex-1 resize-none py-2 text-body leading-snug`}
          data-testid="chat-input"
        />
        <Button
          variant="primary"
          aria-label={C.send}
          className="h-10 w-10 px-0"
          disabled={sending || text.trim() === ''}
          onClick={() => void submit(text)}
        >
          <SendIcon size={16} />
        </Button>
      </div>
      <p className="hidden text-micro text-dim sm:block" aria-hidden="true">
        {C.composerHint}
      </p>
    </div>
  );
}
