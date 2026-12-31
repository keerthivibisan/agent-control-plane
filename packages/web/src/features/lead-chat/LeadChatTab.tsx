import { useChatPageSurface, useLeadChatContext } from './LeadChatContext';
import { LeadChatView } from './LeadChatView';

/**
 * The Lead page's Chat tab (ADR-0047 §1): the same conversation as the floating panel, filling the
 * page. While it shows, the floating button and panel step aside.
 */
export function LeadChatTab() {
  const ctx = useLeadChatContext();
  useChatPageSurface(true);
  // A page rendered without the shell (a test) has no chat to show.
  if (ctx === null) return null;
  return (
    <LeadChatView
      chat={ctx.chat}
      projectId={ctx.projectId}
      projectName={ctx.projectName}
      variant="page"
    />
  );
}
