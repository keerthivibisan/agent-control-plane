import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { DemoBanner } from '../components/DemoBanner';
import { ErrorNotice } from '../components/ErrorNotice';
import { NewTicketDialog } from '../features/board/NewTicketDialog';
import { LeadChatProvider } from '../features/lead-chat/LeadChatContext';
import { LeadChatDock } from '../features/lead-chat/LeadChatDock';
import { CommandPalette } from '../features/palette/CommandPalette';
import { paths, schemas } from '../lib/api';
import { useApiQuery } from '../lib/query';
import { href, navigate, routeProjectId, type Route } from '../lib/router';
import type { EventSourceFactory, StreamState } from '../lib/useEventStream';
import { readLastProject, rememberLastProject, validLastProject } from './last-project';
import { fullWidth, pageKey } from './nav';
import { PageTransition } from './PageTransition';
import { QueuedNoticeBar } from '../components/QueuedNoticeBar';
import { ShellTooltipProvider } from './ShellTooltip';
import { Sidebar } from './Sidebar';
import { useSidebar } from './sidebar-state';
import { TopBar } from './TopBar';

/** ⌘K on macOS, Ctrl+K elsewhere: opens (or closes) the command palette from anywhere. */
function usePaletteShortcut(toggle: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle]);
}

/**
 * App frame (DESIGN.md, "Layout"): a dark top bar (the brand and "ACP" on the left, the ⌘K search
 * in the centre, the project / page trail with the project switcher and the theme menu on the
 * right), the side navigation (Project: the project's pages; Workspace: All projects and Data
 * health; the full list or an icon rail, toggled with the chevron on the sidebar or ⌘B/Ctrl+B and
 * remembered per browser, the rail by default at 1280px and below; the connection and server
 * status at the bottom), the demo banner and the page.
 *
 * The bar is 56px, the `--spacing-topbar` token (index.css), which the sticky sidebar, the demo
 * banner and the pages' sticky parts read.
 */
export function Shell({
  route,
  stream,
  chatEventSource = null,
  children,
}: {
  route: Route;
  stream: StreamState;
  /** Opens the project lead chat's stream (ADR-0047); null: no live chat updates (tests). */
  chatEventSource?: EventSourceFactory | null;
  children: ReactNode;
}) {
  const health = useApiQuery(paths.health(), schemas.health);
  const capabilities = useApiQuery(paths.capabilities(), schemas.capabilities);
  const projects = useApiQuery(paths.projects(), schemas.projects);
  const mode = capabilities.data?.mode ?? health.data?.mode;
  const unreachable = health.data === undefined && health.error?.kind === 'unreachable';
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [newTicketFor, setNewTicketFor] = useState<string | null>(null);
  const sidebar = useSidebar();

  const inRoute = routeProjectId(route);
  const known = inRoute !== null && projects.data?.some((p) => p.id === inRoute) === true;
  useEffect(() => {
    if (inRoute !== null && known) rememberLastProject(inRoute);
  }, [inRoute, known]);
  // The project in view; on global pages the last one (so its pages stay one click away).
  const contextId =
    inRoute ?? (projects.data ? validLastProject(projects.data, readLastProject()) : null);
  const contextProject = projects.data?.find((p) => p.id === contextId) ?? null;

  const togglePalette = useCallback(() => setPaletteOpen((o) => !o), []);
  usePaletteShortcut(togglePalette);
  // "New ticket" opens its dialog as the palette closes; the shared Dialog leaves focus in the new
  // one, which gives it back to the palette's opener when it closes.
  const openNewTicket = useCallback((projectId: string) => setNewTicketFor(projectId), []);

  return (
    <ShellTooltipProvider>
      <LeadChatProvider
        projectId={inRoute}
        // The id is not a name: until the list has the project, the chat names it by nothing.
        projectName={projects.data?.find((p) => p.id === inRoute)?.name ?? ''}
        eventSource={chatEventSource}
      >
        <div className="flex min-h-full flex-col">
          <TopBar
            route={route}
            projects={projects.data}
            currentId={contextId}
            onOpenPalette={() => setPaletteOpen(true)}
          />
          <div className="flex min-h-0 flex-1">
            <Sidebar
              route={route}
              projectId={contextId}
              stream={stream}
              collapsed={sidebar.collapsed}
              onToggle={sidebar.toggle}
            />
            <div className="flex min-w-0 flex-1 flex-col">
              <DemoBanner mode={mode} />
              <main
                className={`mx-auto w-full min-w-0 flex-1 px-4 py-6 sm:px-6 sm:py-8 ${
                  // Project pages keep their last lines clear of the chat's floating button.
                  inRoute !== null ? 'pb-24 sm:pb-24' : ''
                } ${
                  // C-D: Files changed uses the whole width, like GitHub's.
                  fullWidth(route, window.location.hash) ? 'wide:px-8' : 'max-w-content wide:px-10'
                }`}
              >
                <PageTransition pageKey={pageKey(route)}>
                  {unreachable && health.error ? <ErrorNotice error={health.error} /> : children}
                </PageTransition>
              </main>
            </div>
          </div>
          <LeadChatDock />
          {paletteOpen ? (
            <CommandPalette
              projects={projects.data ?? []}
              current={contextProject ? { id: contextProject.id, name: contextProject.name } : null}
              onClose={() => setPaletteOpen(false)}
              onNewTicket={openNewTicket}
            />
          ) : null}
          {newTicketFor !== null ? (
            <NewTicketDialog
              projectId={newTicketFor}
              onClose={() => setNewTicketFor(null)}
              onCreated={(t) => {
                setNewTicketFor(null);
                navigate(href.ticket(t));
              }}
            />
          ) : null}
        </div>
        <QueuedNoticeBar />
      </LeadChatProvider>
    </ShellTooltipProvider>
  );
}
