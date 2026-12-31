import type { AgentEffort, ManagedProviderId } from '@acp/core';
import {
  LeadChatStreamEventSchema,
  type LeadChatBoardActionDto,
  type LeadChatMode,
  type LeadChatProposalDto,
  type LeadChatSessionDto,
  type LeadChatStartCardDto,
  type LeadChatStreamEvent,
  type WorkflowProposalDto,
} from '@acp/core/api';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ATTACHMENT_COPY } from '../activity/copy';
import { checkFile } from '../attachments/limits';
import { refusalText, type Upload } from '../attachments/use-uploads';
import { readDraft, writeDraft } from './draft-store';
import {
  ApiError,
  applyLeadChatProposal,
  applyWorkflowProposal,
  approveLeadChatCard,
  discardLeadChatCard,
  discardLeadChatProposal,
  discardWorkflowProposal,
  endLeadChat,
  getLeadChatSession,
  isBoardPath,
  isProjectLeadPath,
  leadChatPaths,
  sendLeadChatMessage,
  setLeadChatMode,
  startLeadChat,
  uploadLeadChatAttachment,
} from '../../lib/api';
import { LEAD_CHAT_COPY } from '../../lib/copy';
import { useQueryStore } from '../../lib/query';
import type { EventSourceFactory, EventSourceLike } from '../../lib/useEventStream';

const C = LEAD_CHAT_COPY;

/** The header's choices. `model` '' means the provider's default (sent as null). */
export interface ChatPickers {
  provider: ManagedProviderId;
  model: string;
  effort: AgentEffort;
  mode: LeadChatMode;
}

/** `sonnet` for Claude Code; Codex runs its own default (ADR-0035 §2). */
export function defaultModel(provider: ManagedProviderId): string {
  return provider === 'claude-code' ? 'sonnet' : '';
}

export const DEFAULT_PICKERS: ChatPickers = {
  provider: 'claude-code',
  model: defaultModel('claude-code'),
  effort: 'medium',
  mode: 'approve',
};

/** Why a message did not go, in the app's words, and what to try (Codex: its login). */
export interface SendFailure {
  text: string;
  hint: string | null;
  /** The server could not be reached at all (as opposed to refusing the message). */
  unreachable: boolean;
}

/** A file sent with a message: its id in the chat (for a second try) and its name. */
export interface SentFile {
  id: string;
  name: string;
}

/** A file picked for the next message: an `Upload` row (checked in the browser, then sent). */
export interface ChatUpload extends Upload {
  /** Its id in the chat once uploaded. */
  chatId: string | null;
}

export type ChatItem =
  | { key: string; kind: 'owner'; text: string; files: SentFile[]; failure: SendFailure | null }
  | { key: string; kind: 'lead' | 'activity'; text: string }
  | { key: string; kind: 'board'; action: LeadChatBoardActionDto }
  | { key: string; kind: 'proposal' | 'start' | 'workflow'; id: string }
  | { key: string; kind: 'error'; text: string }
  | { key: string; kind: 'ended'; text: string };

/** What the stream's connection is doing: `reconnecting` while the browser retries. */
export type Connection = 'live' | 'reconnecting';

interface ChatState {
  session: LeadChatSessionDto | null;
  items: ChatItem[];
  proposals: Record<string, LeadChatProposalDto>;
  cards: Record<string, LeadChatStartCardDto>;
  workflows: Record<string, WorkflowProposalDto>;
  /** The newest activity line while the lead works: the "Working: …" label. */
  now: string | null;
  connection: Connection;
  /** What the screen reader's status line says next (a card appeared or changed; work began). */
  announcement: string;
}

type Action =
  | { type: 'session'; session: LeadChatSessionDto | null }
  | { type: 'mode'; mode: LeadChatMode }
  | { type: 'append'; item: ChatItem }
  | { type: 'proposal'; proposal: LeadChatProposalDto }
  | { type: 'card'; card: LeadChatStartCardDto }
  | { type: 'workflow'; proposal: WorkflowProposalDto }
  | { type: 'owner'; key: string; failure: SendFailure | null }
  | { type: 'ended'; key: string; text: string }
  | { type: 'connection'; connection: Connection }
  | { type: 'reset' };

const EMPTY: ChatState = {
  session: null,
  items: [],
  proposals: {},
  cards: {},
  workflows: {},
  now: null,
  connection: 'live',
  announcement: '',
};

const PROPOSAL_COPY = C.proposal;

/** The status line's sentence for a card: new and waiting, or its new state; empty when unchanged. */
function announce(what: string, before: string | undefined, after: string, label: string): string {
  if (before === after) return '';
  return before === undefined && after === 'pending'
    ? C.announce.proposed(what)
    : C.announce.changed(what, label);
}

function reducer(state: ChatState, action: Action): ChatState {
  switch (action.type) {
    case 'session': {
      const stillWorking = action.session?.status === 'working';
      const began = stillWorking && state.session?.status !== 'working';
      return {
        ...state,
        session: action.session,
        now: stillWorking ? state.now : null,
        announcement: began ? C.announce.working : state.announcement,
      };
    }
    case 'mode':
      return state.session ? { ...state, session: { ...state.session, mode: action.mode } } : state;
    case 'append': {
      const { item } = action;
      // The newest activity line names what the lead is doing; a reply or an end clears it.
      const now = item.kind === 'activity' ? item.text : item.kind === 'lead' ? null : state.now;
      return { ...state, items: [...state.items, item], now };
    }
    case 'proposal': {
      const { proposal } = action;
      const known = proposal.id in state.proposals;
      const what = `${PROPOSAL_COPY.kinds[proposal.kind]} ${proposal.slug}`;
      return {
        ...state,
        announcement: announce(
          what,
          known ? state.proposals[proposal.id]?.state : undefined,
          proposal.state,
          PROPOSAL_COPY.states[proposal.state],
        ),
        proposals: { ...state.proposals, [proposal.id]: proposal },
        // A changed proposal updates its card in place; a new one adds a card.
        items: known
          ? state.items
          : [...state.items, { key: `proposal:${proposal.id}`, kind: 'proposal', id: proposal.id }],
      };
    }
    case 'card': {
      const { card } = action;
      const known = card.id in state.cards;
      const what = `${C.startCard.kind} ${card.ticketKey}`;
      return {
        ...state,
        announcement: announce(
          what,
          known ? state.cards[card.id]?.state : undefined,
          card.state,
          C.startCard.states[card.state],
        ),
        cards: { ...state.cards, [card.id]: card },
        items: known
          ? state.items
          : [...state.items, { key: `start:${card.id}`, kind: 'start', id: card.id }],
      };
    }
    case 'workflow': {
      const { proposal } = action;
      const known = proposal.id in state.workflows;
      const what = `${C.workflow.kind} ${proposal.playbookName}`;
      return {
        ...state,
        announcement: announce(
          what,
          known ? state.workflows[proposal.id]?.state : undefined,
          proposal.state,
          C.workflow.states[proposal.state],
        ),
        workflows: { ...state.workflows, [proposal.id]: proposal },
        items: known
          ? state.items
          : [...state.items, { key: `workflow:${proposal.id}`, kind: 'workflow', id: proposal.id }],
      };
    }
    case 'owner':
      return {
        ...state,
        items: state.items.map((i) =>
          i.kind === 'owner' && i.key === action.key ? { ...i, failure: action.failure } : i,
        ),
      };
    case 'ended': {
      const session =
        state.session && live(state.session)
          ? { ...state.session, status: 'ended' as const }
          : state.session;
      // One "ended" line per chat: the server's reason replaces the panel's own words.
      const at = state.items.findIndex((i) => i.kind === 'ended');
      const item: ChatItem = { key: action.key, kind: 'ended', text: action.text };
      const items =
        at === -1 ? [...state.items, item] : state.items.map((i, n) => (n === at ? item : i));
      return { ...state, session, items, now: null };
    }
    case 'connection':
      return state.connection === action.connection
        ? state
        : { ...state, connection: action.connection };
    case 'reset':
      return EMPTY;
  }
}

/** A session that can still take messages. */
export function live(session: LeadChatSessionDto | null): session is LeadChatSessionDto {
  return session !== null && session.status !== 'ended' && session.status !== 'failed';
}

/** What waits for the owner's decision in the chat: the floating button's badge. */
export function pendingDecisions(
  state: Pick<ChatState, 'proposals' | 'cards' | 'workflows'>,
): number {
  return (
    Object.values(state.proposals).filter((p) => p.state === 'pending').length +
    Object.values(state.cards).filter((c) => c.state === 'pending').length +
    Object.values(state.workflows).filter((w) => w.state === 'pending').length
  );
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

let keySeq = 0;
const nextKey = (prefix: string) => `${prefix}:local:${++keySeq}`;

/** Wait before the app opens the stream again itself, once the browser has given up on it. */
const REOPEN_MS = [2_000, 5_000, 15_000] as const;

/**
 * The project lead's chat (ADR-0047, the assistant of ADR-0035 under the lead): the session, the
 * messages, board lines and cards of this page's life (never stored: a reload starts empty, and the
 * stream then sends the status and every pending proposal and card), and the stream, open while a
 * session exists. `open` (a chat surface, the floating panel or the Lead page's Chat tab, is
 * showing) makes the first look for a chat that outlived a reload.
 *
 * Stream ids: a fresh connection sends the status and every pending proposal or card under one id,
 * so only the events that append to the chat (text, activity, board, error, ended) are skipped
 * when their id was seen; a status, proposal or card replaces what the panel shows, so a repeat
 * changes nothing.
 */
export function useLeadChat({
  projectId,
  open,
  eventSource,
}: {
  projectId: string;
  open: boolean;
  eventSource: EventSourceFactory | null;
}) {
  const store = useQueryStore();
  const client = store.client;
  const [state, dispatch] = useReducer(reducer, EMPTY);
  const [pickers, setPickers] = useState<ChatPickers>(DEFAULT_PICKERS);
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState(false);
  // True from opening the chat until the project's current chat (if any) was looked up.
  const [looking, setLooking] = useState(false);
  // The first lookup got no answer (the app is down or restarting).
  const [lookupFailed, setLookupFailed] = useState(false);
  // The message being written, kept per project (sessionStorage) so closing the panel or moving
  // between tabs does not lose it, and the files picked for it.
  const [draft, setDraftState] = useState(() => readDraft(projectId));
  const [uploads, setUploads] = useState<ChatUpload[]>([]);
  const uploadsRef = useRef<ChatUpload[]>([]);
  // One start for files picked together before any chat exists.
  const starting = useRef<Promise<LeadChatSessionDto> | null>(null);

  const sessionRef = useRef<LeadChatSessionDto | null>(null);
  const sourceRef = useRef<EventSourceLike | null>(null);
  const seen = useRef(new Set<string>());
  // Sessions the owner left (New chat, a restart): their late events are not this chat's.
  const abandoned = useRef(new Set<string>());
  const reopenTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reopenCount = useRef(0);
  const lookedUp = useRef(false);

  const setSession = useCallback((session: LeadChatSessionDto | null) => {
    sessionRef.current = session;
    dispatch({ type: 'session', session });
  }, []);

  const failure = useCallback((e: unknown, provider: ManagedProviderId): SendFailure => {
    const unavailable =
      e instanceof ApiError &&
      e.kind === 'http' &&
      e.status === 409 &&
      e.code === 'provider_unavailable';
    const unreachable = e instanceof ApiError && e.kind === 'unreachable';
    let text = message(e);
    if (unavailable) text = C.unavailable(e.message);
    else if (unreachable) text = C.offline.unreachable;
    return { text, hint: unavailable && provider === 'codex' ? C.codexHint : null, unreachable };
  }, []);

  /** What a board tool changed shows on the board and the Lead page at once. */
  const refreshAfter = useCallback(
    (action: LeadChatBoardActionDto) => {
      const lead = isProjectLeadPath(projectId);
      const touchesLead = action.kind !== 'moved' && action.kind !== 'created';
      store.invalidate((key) => isBoardPath(key) || (touchesLead && lead(key)));
    },
    [store, projectId],
  );

  const onEvent = useCallback(
    (event: LeadChatStreamEvent, id: string) => {
      if (event.type === 'status') {
        const s = event.session;
        if (s === null) {
          if (sessionRef.current !== null && live(sessionRef.current)) setSession(null);
          return;
        }
        if (abandoned.current.has(s.id)) return;
        setSession(s);
        return;
      }
      // Nothing is this chat's before it has a session (e.g. late events of an abandoned one).
      if (sessionRef.current === null) return;
      if (event.type === 'proposal') {
        dispatch({ type: 'proposal', proposal: event.proposal });
        return;
      }
      if (event.type === 'start-card') {
        dispatch({ type: 'card', card: event.card });
        return;
      }
      if (event.type === 'workflow-proposal') {
        dispatch({ type: 'workflow', proposal: event.proposal });
        return;
      }
      const key = `${event.type}:${id}`;
      if (id !== '') {
        if (seen.current.has(key)) return;
        seen.current.add(key);
      }
      const itemKey = id === '' ? nextKey(event.type) : key;
      switch (event.type) {
        case 'text':
          dispatch({ type: 'append', item: { key: itemKey, kind: 'lead', text: event.full } });
          return;
        case 'activity':
          dispatch({
            type: 'append',
            item: { key: itemKey, kind: 'activity', text: event.summary },
          });
          return;
        case 'board':
          dispatch({ type: 'append', item: { key: itemKey, kind: 'board', action: event.action } });
          refreshAfter(event.action);
          return;
        case 'error':
          dispatch({ type: 'append', item: { key: itemKey, kind: 'error', text: event.message } });
          return;
        case 'ended': {
          const s = sessionRef.current;
          if (live(s)) sessionRef.current = { ...s, status: 'ended' };
          dispatch({ type: 'ended', key: itemKey, text: event.message });
          return;
        }
      }
    },
    [setSession, refreshAfter],
  );

  const detach = useCallback(() => {
    if (reopenTimer.current !== null) clearTimeout(reopenTimer.current);
    reopenTimer.current = null;
    sourceRef.current?.close();
    sourceRef.current = null;
  }, []);

  // The reopen timer calls the newest `attach`, which cannot name itself inside its own body.
  const attachRef = useRef<() => void>(() => undefined);

  const attach = useCallback(() => {
    if (eventSource === null || sourceRef.current !== null) return;
    const es = eventSource(leadChatPaths.stream(projectId));
    sourceRef.current = es;
    es.onopen = () => {
      reopenCount.current = 0;
      dispatch({ type: 'connection', connection: 'live' });
    };
    es.onmessage = (ev: MessageEvent) => {
      dispatch({ type: 'connection', connection: 'live' });
      let raw: unknown;
      try {
        raw = JSON.parse(String(ev.data));
      } catch {
        raw = undefined;
      }
      const parsed = LeadChatStreamEventSchema.safeParse(raw);
      if (!parsed.success) {
        dispatch({
          type: 'append',
          item: { key: nextKey('bad'), kind: 'error', text: C.badEvent },
        });
        return;
      }
      onEvent(parsed.data, ev.lastEventId ?? '');
    };
    // The browser retries a dropped stream itself (the server sends `retry:`). When it gives up
    // (readyState CLOSED, e.g. a proxy answered 502) the app opens a new one after a pause.
    es.onerror = () => {
      dispatch({ type: 'connection', connection: 'reconnecting' });
      if (es.readyState !== 2 || sourceRef.current !== es) return;
      sourceRef.current = null;
      const wait = REOPEN_MS[Math.min(reopenCount.current, REOPEN_MS.length - 1)] ?? 15_000;
      reopenCount.current += 1;
      reopenTimer.current = setTimeout(() => {
        reopenTimer.current = null;
        if (sessionRef.current !== null) attachRef.current();
      }, wait);
    };
  }, [eventSource, projectId, onEvent]);

  useEffect(() => {
    attachRef.current = attach;
  }, [attach]);

  const hasSession = state.session !== null;

  // Another project is another chat: the shell keeps one hook across project pages, so drop the
  // old project's session, thread and stream here. Declared first so it runs before the effects
  // below see the new project.
  const lastProject = useRef(projectId);
  useEffect(() => {
    if (lastProject.current === projectId) return;
    lastProject.current = projectId;
    detach();
    sessionRef.current = null;
    seen.current.clear();
    abandoned.current.clear();
    reopenCount.current = 0;
    lookedUp.current = false;
    starting.current = null;
    uploadsRef.current = [];
    setUploads([]);
    setLookupFailed(false);
    setDraftState(readDraft(projectId));
    dispatch({ type: 'reset' });
  }, [projectId, detach]);

  // Opening the chat finds one that outlived a reload (or another tab started). A lookup that
  // fails is said, not hidden: the panel offers to try again.
  const look = useCallback(() => {
    lookedUp.current = true;
    setLooking(true);
    setLookupFailed(false);
    let cancelled = false;
    getLeadChatSession(client, projectId).then(
      (s) => {
        if (cancelled) return;
        setLooking(false);
        if (s === null || sessionRef.current !== null) return;
        setSession(s);
        setPickers({ provider: s.provider, model: s.model ?? '', effort: s.effort, mode: s.mode });
      },
      () => {
        if (cancelled) return;
        setLooking(false);
        setLookupFailed(true);
      },
    );
    return () => {
      cancelled = true;
      // A lookup cut short (the surface closed) is made again on the next open.
      lookedUp.current = false;
      setLooking(false);
    };
  }, [client, projectId, setSession]);

  useEffect(() => {
    if (!open || sessionRef.current !== null || lookedUp.current) return;
    return look();
  }, [open, look]);

  /** The Try again button: looks once more for the project's chat. */
  const retryLookup = useCallback(() => {
    if (sessionRef.current === null) look();
  }, [look]);

  // The stream stays open while a chat exists, shown or not: a Start card or a question that
  // arrives while the panel is closed still reaches the button's badge.
  useEffect(() => {
    if (hasSession) attach();
    else detach();
  }, [hasSession, attach, detach]);

  useEffect(() => detach, [detach]);

  const start = useCallback(
    async (p: ChatPickers) => {
      const s = await startLeadChat(client, projectId, {
        provider: p.provider,
        model: p.model.trim() === '' ? null : p.model.trim(),
        effort: p.effort,
        mode: p.mode,
      });
      setSession(s);
      attach();
      return s;
    },
    [client, projectId, setSession, attach],
  );

  /** The chat to talk to: the live one, or a new one with the pickers' choices (one start at a time). */
  const ensureSession = useCallback(async () => {
    const current = sessionRef.current;
    if (live(current)) return current;
    starting.current ??= start(pickers).finally(() => {
      starting.current = null;
    });
    return starting.current;
  }, [start, pickers]);

  /** Sends `text` (already on screen as `key`) with `files`: the first message starts the chat. */
  const deliver = useCallback(
    async (key: string, text: string, files: readonly SentFile[]) => {
      setSending(true);
      dispatch({ type: 'owner', key, failure: null });
      try {
        await ensureSession();
        const after = await sendLeadChatMessage(
          client,
          projectId,
          text,
          files.map((f) => f.id),
        );
        // With the stream attached its status is newer than this answer; without it, use this.
        if (sourceRef.current === null) setSession(after);
        return true;
      } catch (e) {
        dispatch({ type: 'owner', key, failure: failure(e, pickers.provider) });
        return false;
      } finally {
        setSending(false);
      }
    },
    [ensureSession, pickers.provider, client, projectId, setSession, failure],
  );

  const changeUploads = useCallback((fn: (list: ChatUpload[]) => ChatUpload[]) => {
    uploadsRef.current = fn(uploadsRef.current);
    setUploads(uploadsRef.current);
  }, []);

  /** Writes the box's text; the draft is kept for this project. */
  const setDraft = useCallback(
    (text: string) => {
      setDraftState(text);
      writeDraft(projectId, text);
    },
    [projectId],
  );

  /**
   * Sends `text` and, with `withFiles`, the files picked for it (those uploaded; the box clears
   * them like it clears the text). The message is on screen at once; a refusal marks it.
   */
  const send = useCallback(
    async (text: string, withFiles = false) => {
      const t = text.trim();
      if (t === '' || sending) return false;
      const files: SentFile[] = withFiles
        ? uploadsRef.current.flatMap((u) =>
            u.status === 'done' && u.chatId !== null ? [{ id: u.chatId, name: u.name }] : [],
          )
        : [];
      if (withFiles) changeUploads(() => []);
      const key = nextKey('owner');
      dispatch({ type: 'append', item: { key, kind: 'owner', text: t, files, failure: null } });
      return deliver(key, t, files);
    },
    [sending, deliver, changeUploads],
  );

  /** Sends a message that did not go once more, in its place in the thread. */
  const retry = useCallback(
    async (key: string) => {
      if (sending) return false;
      const item = state.items.find((i) => i.key === key);
      if (item?.kind !== 'owner') return false;
      return deliver(key, item.text, item.files);
    },
    [sending, state.items, deliver],
  );

  /**
   * Picks files for the next message (the board's checks, then an upload to the chat each; a chat
   * is started first when there is none, so the files have somewhere to go).
   */
  const addFiles = useCallback(
    (files: readonly File[]) => {
      for (const file of files) {
        const key = nextKey('upload');
        const live = uploadsRef.current.filter((u) => u.status !== 'failed');
        const check = checkFile(file, { onTicket: 0, onComment: live.length });
        const row = { key, name: file.name, sizeBytes: file.size, attachment: null, chatId: null };
        if (!check.ok) {
          changeUploads((l) => [
            ...l,
            { ...row, status: 'failed', error: refusalText(file.name, check.why) },
          ]);
          continue;
        }
        changeUploads((l) => [...l, { ...row, status: 'uploading', error: null }]);
        void (async () => {
          try {
            await ensureSession();
            const stored = await uploadLeadChatAttachment(client, projectId, {
              data: file,
              name: file.name,
              mimeType: check.mimeType,
            });
            changeUploads((l) =>
              l.map((u) => (u.key === key ? { ...u, status: 'done', chatId: stored.id } : u)),
            );
          } catch (e) {
            const why =
              e instanceof ApiError && e.kind === 'http' && e.message !== ''
                ? `${ATTACHMENT_COPY.uploadFailed} ${e.message}`
                : ATTACHMENT_COPY.uploadFailed;
            changeUploads((l) =>
              l.map((u) => (u.key === key ? { ...u, status: 'failed', error: why } : u)),
            );
          }
        })();
      }
    },
    [changeUploads, ensureSession, client, projectId],
  );

  /** Takes a file off the next message (the chat's copy goes with the chat). */
  const removeUpload = useCallback(
    (key: string) => changeUploads((l) => l.filter((u) => u.key !== key)),
    [changeUploads],
  );

  /** Leaves the current chat: its late events are ignored, the panel starts empty. */
  const leave = useCallback(async () => {
    const s = sessionRef.current;
    if (s !== null) abandoned.current.add(s.id);
    detach();
    setSession(null);
    dispatch({ type: 'reset' });
    seen.current.clear();
    // The files belong to the chat that is left.
    changeUploads(() => []);
    if (live(s)) await endLeadChat(client, projectId);
  }, [client, projectId, setSession, detach, changeUploads]);

  const run = useCallback(
    async (work: () => Promise<unknown>, provider: ManagedProviderId) => {
      setBusy(true);
      try {
        await work();
      } catch (e) {
        const f = failure(e, provider);
        dispatch({
          type: 'append',
          item: {
            key: nextKey('error'),
            kind: 'error',
            text: [f.text, f.hint].filter(Boolean).join(' '),
          },
        });
      } finally {
        setBusy(false);
      }
    },
    [failure],
  );

  /** Provider, model or effort changed: a new chat with the new choices (ADR-0035 §2). */
  const restart = useCallback(
    (next: ChatPickers) =>
      run(async () => {
        setPickers(next);
        await leave();
        await start(next);
      }, next.provider),
    [run, leave, start],
  );

  const newChat = useCallback(() => run(leave, pickers.provider), [run, leave, pickers.provider]);

  const end = useCallback(
    () =>
      run(async () => {
        await endLeadChat(client, projectId);
        const s = sessionRef.current;
        if (live(s)) sessionRef.current = { ...s, status: 'ended' };
        dispatch({ type: 'ended', key: nextKey('ended'), text: C.ended });
      }, pickers.provider),
    [run, client, projectId, pickers.provider],
  );

  /** Mode switches without a restart: the server's chat keeps going. */
  const changeMode = useCallback(
    (mode: LeadChatMode) => {
      setPickers((p) => ({ ...p, mode }));
      if (!live(sessionRef.current)) return Promise.resolve();
      return run(async () => {
        const s = await setLeadChatMode(client, projectId, mode);
        dispatch({ type: 'mode', mode: s.mode });
      }, pickers.provider);
    },
    [run, client, projectId, pickers.provider],
  );

  /** Apply or discard a skill or agent file. */
  const decide = useCallback(
    async (proposalId: string, decision: 'apply' | 'discard') => {
      const call = decision === 'apply' ? applyLeadChatProposal : discardLeadChatProposal;
      dispatch({ type: 'proposal', proposal: await call(client, projectId, proposalId) });
    },
    [client, projectId],
  );

  /** Approve or discard a Start card. Approve starts (or queues) the ticket: refresh the board. */
  const decideCard = useCallback(
    async (cardId: string, decision: 'approve' | 'discard') => {
      const call = decision === 'approve' ? approveLeadChatCard : discardLeadChatCard;
      const card = await call(client, projectId, cardId);
      dispatch({ type: 'card', card });
      if (decision === 'approve') {
        const lead = isProjectLeadPath(projectId);
        store.invalidate((key) => isBoardPath(key) || lead(key));
      }
    },
    [client, projectId, store],
  );

  /** Approve (with the second confirmation when the diff weakens the floor) or discard. */
  const decideWorkflow = useCallback(
    async (proposalId: string, decision: 'approve' | 'discard', confirmWeakening = false) => {
      const proposal =
        decision === 'approve'
          ? await applyWorkflowProposal(client, projectId, proposalId, confirmWeakening)
          : await discardWorkflowProposal(client, projectId, proposalId);
      dispatch({ type: 'workflow', proposal });
      // A saved playbook changes what the Workflow page and the Lead page's flow notes show.
      if (proposal.state === 'applied') store.invalidate(() => true);
    },
    [client, projectId, store],
  );

  const decisions = useMemo(() => pendingDecisions(state), [state]);

  return {
    session: state.session,
    items: state.items,
    proposals: state.proposals,
    cards: state.cards,
    workflows: state.workflows,
    now: state.now,
    connection: state.connection,
    announcement: state.announcement,
    looking,
    lookupFailed,
    retryLookup,
    decisions,
    draft,
    setDraft,
    uploads,
    addFiles,
    removeUpload,
    pickers,
    setPickers,
    sending,
    busy,
    send,
    retry,
    restart,
    newChat,
    end,
    changeMode,
    decide,
    decideCard,
    decideWorkflow,
  };
}

export type LeadChat = ReturnType<typeof useLeadChat>;
