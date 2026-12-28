import { useCallback, useRef, useState } from 'react';
import { ApiError, isProjectLeadPath, type ApiClient } from '../../lib/api';
import { LEAD_COPY } from '../../lib/copy';
import { useQueryStore } from '../../lib/query';

/** What the owner's last change to the lead did: the one in flight, and the last refusal. */
export interface LeadActionState {
  /** The key of the action whose request has not answered yet, or null. */
  pending: string | null;
  /** The last refused or failed action and why; cleared when the next one starts. */
  failed: { key: string; error: ApiError } | null;
}

function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  return new ApiError({
    kind: 'parse',
    path: '',
    message: e instanceof Error ? e.message : 'unknown client error',
  });
}

/**
 * The owner's changes to a project's lead (switch, answer, note, continue). Each is one short
 * request, so the state lives with the page. One at a time: a second `run` while one is in flight
 * does nothing, so two clicks never send two answers. Afterwards, whatever the outcome, the lead is
 * read again, because a refusal often means the lead moved on (a question answered elsewhere).
 */
export function useLeadActions(projectId: string) {
  const store = useQueryStore();
  const inFlight = useRef(false);
  const [state, setState] = useState<LeadActionState>({ pending: null, failed: null });

  const run = useCallback(
    async (key: string, send: (client: ApiClient) => Promise<unknown>): Promise<boolean> => {
      if (inFlight.current) return false;
      inFlight.current = true;
      setState({ pending: key, failed: null });
      let ok = false;
      let failed: LeadActionState['failed'] = null;
      try {
        await send(store.client);
        ok = true;
      } catch (e) {
        failed = { key, error: toApiError(e) };
      }
      inFlight.current = false;
      setState({ pending: null, failed });
      store.invalidate(isProjectLeadPath(projectId));
      return ok;
    },
    [store, projectId],
  );
  return { ...state, run };
}

/** The sentence for a refused change: a known 409 in plain words, else the server's own. */
export function leadRefusal(error: ApiError, fallback: string): string {
  if (error.kind === 'http' && error.code !== null) {
    const known = LEAD_COPY.conflicts[error.code];
    if (known !== undefined) return known;
  }
  return error.kind === 'http' ? `${fallback} ${error.message}` : fallback;
}
