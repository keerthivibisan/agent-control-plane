import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { EventSourceFactory } from '../../lib/useEventStream';
import { useLeadChat, type LeadChat } from './use-lead-chat';

/**
 * One chat per project (ADR-0047 §1), shared by its two surfaces: the floating panel on every
 * project page and the Lead page's Chat tab. The shell holds this above the pages, so the
 * conversation, its session and its stream survive moving between pages and opening or closing
 * either surface. The stream is open while a surface shows.
 */
interface LeadChatContextValue {
  projectId: string;
  projectName: string;
  chat: LeadChat;
  panelOpen: boolean;
  setPanelOpen: (open: boolean) => void;
  /** How many Chat tabs show right now (0 or 1): the floating panel steps aside for them. */
  pageShowing: boolean;
  /** The Chat tab calls this while it shows; the result undoes it. */
  registerPage: () => () => void;
}

const Context = createContext<LeadChatContextValue | null>(null);

export function LeadChatProvider({
  projectId,
  projectName,
  eventSource,
  children,
}: {
  /** The project in view; null on pages that are not a project's (no chat then). */
  projectId: string | null;
  projectName: string;
  eventSource: EventSourceFactory | null;
  children: ReactNode;
}) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [pages, setPages] = useState(0);
  const [seenProject, setSeenProject] = useState(projectId);
  // Another project starts with the panel closed (the chat itself resets in the hook).
  if (projectId !== seenProject) {
    setSeenProject(projectId);
    setPanelOpen(false);
  }
  const pageShowing = pages > 0;
  const chat = useLeadChat({
    projectId: projectId ?? '',
    open: projectId !== null && (panelOpen || pageShowing),
    eventSource,
  });
  const registerPage = useCallback(() => {
    setPages((n) => n + 1);
    return () => setPages((n) => Math.max(0, n - 1));
  }, []);

  const value = useMemo<LeadChatContextValue | null>(
    () =>
      projectId === null
        ? null
        : { projectId, projectName, chat, panelOpen, setPanelOpen, pageShowing, registerPage },
    [projectId, projectName, chat, panelOpen, pageShowing, registerPage],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** The project's chat, or null outside a project page (or a shell without the provider). */
export function useLeadChatContext(): LeadChatContextValue | null {
  return useContext(Context);
}

/** Marks the calling Chat tab as showing, so the stream stays open and the panel steps aside. */
export function useChatPageSurface(active: boolean) {
  const ctx = useContext(Context);
  const register = ctx?.registerPage;
  useEffect(() => {
    if (!active || register === undefined) return;
    return register();
  }, [active, register]);
}
