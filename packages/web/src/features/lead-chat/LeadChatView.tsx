import { useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '../../components/Button';
import { AssistantIcon, CloseIcon, OfflineIcon, OptionsIcon } from '../../components/icons';
import { Pill } from '../../components/Pill';
import { Skeleton } from '../../components/Skeleton';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { ChatSettings } from './ChatSettings';
import { Composer, type ComposerHandle, type QuickAction } from './Composer';
import { LeadStatusStrip } from './LeadStatusStrip';
import { Thread } from './Thread';
import { live, type LeadChat } from './use-lead-chat';

const C = LEAD_CHAT_COPY;

type Idea = QuickAction & { blurb: string };

/** The empty chat: who this is, what it can do, and the things to try (the quick actions). */
function EmptyChat({
  looking,
  disabled,
  onPick,
}: {
  looking: boolean;
  disabled: boolean;
  onPick: (a: QuickAction) => void;
}) {
  if (looking) {
    return (
      <div role="status" className="flex flex-col gap-3 py-2" data-testid="chat-loading">
        <span className="sr-only">{C.loading}</span>
        <Skeleton className="h-4 w-2/5" />
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-4/5" />
      </div>
    );
  }
  const ideas: readonly Idea[] = [...C.chips, ...C.moreIdeas];
  return (
    <div className="flex flex-col gap-4 py-2" data-testid="chat-empty">
      <div className="flex flex-col items-start gap-2.5">
        <span
          aria-hidden="true"
          className="flex size-10 items-center justify-center rounded-full border border-accent/30 bg-accent-soft text-accent"
        >
          <AssistantIcon size={20} />
        </span>
        <h3 className="text-title font-semibold">{C.empty.title}</h3>
        <p className="max-w-prose text-body leading-relaxed text-dim">{C.empty.text}</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <h4 className="text-caption font-semibold text-dim">{C.empty.suggestionsLabel}</h4>
        <ul aria-label={C.empty.suggestionsLabel} className="flex flex-col gap-1.5">
          {ideas.map((idea) => (
            <li key={idea.id}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onPick(idea)}
                className="flex w-full flex-col gap-0.5 rounded-control border border-line bg-control px-3 py-2 text-left transition-colors hover:border-accent hover:bg-accent-soft disabled:opacity-50"
                data-idea={idea.id}
              >
                <span className="text-caption font-semibold text-ink">{idea.label}</span>
                <span className="text-caption text-dim">{idea.blurb}</span>
              </button>
            </li>
          ))}
        </ul>
        <p className="text-micro text-dim">{C.empty.suggestionsHint}</p>
      </div>
    </div>
  );
}

/** Shown while the stream is down: the conversation is kept and catches up on its own. */
function ConnectionBanner() {
  return (
    <div
      role="status"
      className="flex items-start gap-2 border-b border-warning/40 bg-warning-soft px-4 py-2 text-caption"
      data-testid="chat-offline"
    >
      <OfflineIcon size={16} className="mt-0.5 shrink-0 text-warning" />
      <p className="text-ink">
        <span className="font-semibold">{C.offline.title}.</span> {C.offline.text}
      </p>
    </div>
  );
}

/** The first look for a chat got no answer: said at once, with a way to ask again. */
function LookupBanner({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex items-start gap-2 border-b border-warning/40 bg-warning-soft px-4 py-2 text-caption"
      data-testid="chat-lookup-failed"
    >
      <OfflineIcon size={16} className="mt-0.5 shrink-0 text-warning" />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="text-ink">
          <span className="font-semibold">{C.offline.lookupTitle}.</span> {C.offline.lookupText}
        </p>
        <Button size="sm" className="self-start" onClick={onRetry}>
          {C.offline.tryAgain}
        </Button>
      </div>
    </div>
  );
}

/**
 * The project lead's conversation (ADR-0047 §1): the header with the lead's state, slots and queue
 * always in view, the thread, and the message box. The floating panel and the Lead page's Chat tab
 * both show this one component over the one chat.
 */
export function LeadChatView({
  chat,
  projectId,
  projectName,
  variant,
  onClose,
}: {
  chat: LeadChat;
  projectId: string;
  projectName: string;
  variant: 'panel' | 'page';
  onClose?: () => void;
}) {
  const { session } = chat;
  const [options, setOptions] = useState(false);
  const composer = useRef<ComposerHandle>(null);

  const running = live(session);
  const mode = session?.mode ?? chat.pickers.mode;
  const closed = (session !== null && !running) || chat.items.some((i) => i.kind === 'ended');
  const working = session?.status === 'working' || chat.sending;

  const pick = (a: QuickAction) => {
    if (a.action === 'send') void chat.send(a.prompt);
    else composer.current?.fill(a.prompt);
  };

  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    // A confirmation inside the chat handles its own Esc first (and stops it); the typed draft is
    // kept per project, so closing here loses nothing.
    if (e.key === 'Escape' && onClose !== undefined && !e.defaultPrevented) {
      e.stopPropagation();
      onClose();
    }
  };

  const inPanel = variant === 'panel';
  return (
    <section
      role={inPanel ? 'dialog' : 'region'}
      aria-modal={inPanel ? 'false' : undefined}
      aria-label={C.dialog(projectName)}
      onKeyDown={onKey}
      data-testid={inPanel ? 'chat-panel' : 'chat-page'}
      className={
        inPanel
          ? 'fixed inset-x-0 bottom-0 z-40 flex h-[88dvh] flex-col overflow-hidden rounded-t-overlay border border-line bg-panel text-ink shadow-pop sm:inset-x-auto sm:right-6 sm:bottom-22 sm:h-[min(760px,calc(100dvh-var(--spacing-topbar)-7rem))] sm:w-[480px] sm:rounded-overlay'
          : 'mx-auto flex h-[calc(100dvh-var(--spacing-topbar)-13rem)] min-h-[20rem] w-full max-w-3xl flex-col overflow-hidden rounded-card border border-line bg-panel text-ink shadow-card sm:h-[calc(100dvh-var(--spacing-topbar)-15rem)] sm:min-h-[28rem]'
      }
    >
      <header className="flex flex-col gap-2.5 border-b border-line bg-subtle px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-full border border-accent/30 bg-accent-soft text-accent"
          >
            <AssistantIcon size={16} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-body leading-tight font-semibold">{C.title}</h2>
            {projectName === '' ? null : (
              <p className="truncate text-micro text-dim">{projectName}</p>
            )}
          </div>
          {mode === 'auto' ? (
            <Pill tone="warning" testId="chat-mode-badge" title={C.modeTips.auto}>
              {C.modes.auto}
            </Pill>
          ) : null}
          <Button
            variant="quiet"
            size="sm"
            aria-label={C.settings}
            aria-expanded={options}
            aria-controls="chat-options"
            title={C.settings}
            onClick={() => setOptions((o) => !o)}
            data-testid="chat-options-toggle"
          >
            <OptionsIcon size={16} />
          </Button>
          {onClose !== undefined ? (
            <Button variant="quiet" size="sm" aria-label={C.close} onClick={onClose}>
              <CloseIcon size={16} />
            </Button>
          ) : null}
        </div>
        <LeadStatusStrip projectId={projectId} />
        <div id="chat-options" hidden={!options} className="border-t border-line pt-2.5">
          {options ? <ChatSettings chat={chat} /> : null}
        </div>
      </header>

      {chat.connection === 'reconnecting' ? <ConnectionBanner /> : null}
      {chat.lookupFailed && session === null ? <LookupBanner onRetry={chat.retryLookup} /> : null}
      {/* One short sentence when a card needs the owner, in place of reading the whole card. */}
      <p role="status" className="sr-only" data-testid="chat-announce">
        {chat.announcement}
      </p>

      <Thread
        chat={chat}
        projectId={projectId}
        working={working}
        empty={
          <EmptyChat
            looking={chat.looking && session === null}
            disabled={chat.sending || closed}
            onPick={pick}
          />
        }
      />

      <footer className="border-t border-line bg-panel px-3 py-2.5">
        {closed ? (
          <div className="flex flex-col gap-2" data-testid="chat-ended">
            <p className="text-caption text-dim">
              {session?.status === 'failed' && session.failure !== null
                ? C.failed(session.failure)
                : (chat.items.find((i) => i.kind === 'ended')?.text ?? C.ended)}
            </p>
            <Button
              variant="primary"
              size="sm"
              className="self-start"
              disabled={chat.busy}
              onClick={() => void chat.newChat()}
            >
              {C.startNew}
            </Button>
          </div>
        ) : (
          <Composer
            composerRef={composer}
            value={chat.draft}
            onChange={chat.setDraft}
            onSend={chat.send}
            uploads={chat.uploads}
            onFiles={chat.addFiles}
            onRemoveFile={chat.removeUpload}
            sending={chat.sending}
            showChips={!chat.looking && chat.items.length > 0}
            autoFocus={inPanel}
          />
        )}
      </footer>
    </section>
  );
}
