import { MAX_LEAD_CHAT_MESSAGE } from '@acp/core/api';
import {
  useEffect,
  useImperativeHandle,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
  type Ref,
} from 'react';
import { Button } from '../../components/Button';
import { SendIcon } from '../../components/icons';
import { fieldClass } from '../../components/Input';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { AttachButton, DropZone, UploadList } from '../attachments/Attachments';
import type { ChatUpload } from './use-lead-chat';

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
 * (nothing it does needs no approval), an "Add a ticket" waits for the owner's words. Files attach
 * as on the board: the paperclip, a paste or a drop on the box (`features/attachments`).
 *
 * The text is the chat's (`value`), kept per project so closing the panel or switching tabs does
 * not lose it. `autoFocus` is for the floating panel, which the owner just opened to type in; on
 * the Lead page it would take the keyboard away from the tab list (and open a phone's keyboard).
 */
export function Composer({
  value,
  onChange,
  onSend,
  uploads,
  onFiles,
  onRemoveFile,
  sending,
  showChips,
  autoFocus,
  composerRef,
}: {
  value: string;
  onChange: (text: string) => void;
  onSend: (text: string, withFiles: boolean) => Promise<unknown>;
  uploads: readonly ChatUpload[];
  onFiles: (files: File[]) => void;
  onRemoveFile: (key: string) => void;
  sending: boolean;
  showChips: boolean;
  autoFocus: boolean;
  composerRef?: Ref<ComposerHandle>;
}) {
  const text = value;
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const uploading = uploads.some((u) => u.status === 'uploading');

  useEffect(() => {
    if (autoFocus) areaRef.current?.focus();
  }, [autoFocus]);

  // Grow with the text, up to a limit.
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, [text]);

  const fill = (next: string) => {
    onChange(next);
    const el = areaRef.current;
    if (el) {
      el.focus();
      // After React writes the value: the caret at the end, ready to type.
      requestAnimationFrame(() => el.setSelectionRange(next.length, next.length));
    }
  };
  useImperativeHandle(composerRef, () => ({ fill }));

  const submit = async (message: string, withFiles: boolean) => {
    if (message.trim() === '' || sending || (withFiles && uploading)) return;
    if (withFiles) onChange('');
    await onSend(message, withFiles);
    areaRef.current?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submit(text, true);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.files];
    if (files.length === 0) return;
    // A pasted picture or file is attached; pasted text goes in the box as usual.
    e.preventDefault();
    onFiles(files);
  };

  const chips = showChips && text === '' && uploads.length === 0;

  return (
    <DropZone onFiles={onFiles} className="flex flex-col gap-2" testId="chat-dropzone">
      {chips ? (
        <ul
          aria-label={C.chipsLabel}
          className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5 [mask-image:linear-gradient(to_right,black_calc(100%-1.5rem),transparent)]"
          data-testid="chat-chips"
        >
          {C.chips.map((chip) => (
            <li key={chip.id} className="shrink-0">
              <button
                type="button"
                disabled={sending}
                onClick={() =>
                  chip.action === 'send' ? void submit(chip.prompt, false) : fill(chip.prompt)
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
      {uploads.length > 0 ? (
        <div aria-label={C.attach.list} role="group" className="max-h-28 overflow-y-auto">
          <UploadList uploads={uploads} onRemove={onRemoveFile} />
        </div>
      ) : null}
      <div className="flex items-end gap-2">
        <AttachButton
          onFiles={onFiles}
          label=""
          ariaLabel={C.attach.label}
          className="h-10 w-10 shrink-0 px-0"
        />
        <textarea
          ref={areaRef}
          aria-label={C.input}
          placeholder={C.placeholder}
          rows={1}
          maxLength={MAX_LEAD_CHAT_MESSAGE}
          value={text}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={onKey}
          onPaste={onPaste}
          className={`${fieldClass} max-h-42 min-h-10 flex-1 resize-none py-2 text-body leading-snug`}
          data-testid="chat-input"
        />
        <Button
          variant="primary"
          aria-label={C.send}
          className="h-10 w-10 px-0"
          disabled={sending || uploading || text.trim() === ''}
          onClick={() => void submit(text, true)}
        >
          <SendIcon size={16} />
        </Button>
      </div>
      <p className="hidden text-micro text-dim sm:block" aria-hidden="true">
        {C.composerHint}
      </p>
    </DropZone>
  );
}
