import { useCallback } from 'react';
import { boardPaths, boardSchemas } from '../../lib/api';
import { useApiQuery } from '../../lib/query';
import { href } from '../../lib/router';

export interface TicketRef {
  /** The ticket's page when the board knows it, else the board. */
  href: string;
  title: string | null;
  known: boolean;
}

/**
 * The chat names tickets by key (`WEB-14`); the app's pages are addressed by id. The board read is
 * the lookup: a ticket the lead just made is on the board once the board read has refreshed, and
 * until then its link goes to the board.
 */
export function useTicketLinks(projectId: string): (key: string) => TicketRef {
  const board = useApiQuery(boardPaths.board(projectId), boardSchemas.board).data;
  return useCallback(
    (key: string) => {
      const found = board?.columns.flatMap((c) => c.tickets).find((t) => t.key === key);
      return found === undefined
        ? { href: href.board(projectId), title: null, known: false }
        : { href: href.ticket({ id: found.id, projectId }), title: found.title, known: true };
    },
    [board, projectId],
  );
}
