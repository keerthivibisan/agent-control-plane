/**
 * The message the owner is writing, kept per project in `sessionStorage`: closing the panel,
 * switching tabs or reloading the page keeps it, and the browser tab's end drops it. Storage that
 * is missing or refuses (private modes, a full quota) is the same as no draft: nothing here may
 * stop the chat from working. Only the owner's own unsent words, never anything the lead said.
 */

const key = (projectId: string) => `acp.lead-chat.draft.${projectId}`;

export function readDraft(projectId: string): string {
  if (projectId === '') return '';
  try {
    return window.sessionStorage.getItem(key(projectId)) ?? '';
  } catch {
    return '';
  }
}

export function writeDraft(projectId: string, text: string): void {
  if (projectId === '') return;
  try {
    if (text === '') window.sessionStorage.removeItem(key(projectId));
    else window.sessionStorage.setItem(key(projectId), text);
  } catch {
    // Not kept; the box still works.
  }
}
