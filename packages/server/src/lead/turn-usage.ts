import { ProviderIdSchema } from '@acp/core';
import type { UsageTotalsDto } from '@acp/core/api';
import type { Queries, Repositories } from '@acp/db';
import { toUsageTotalsDto } from '../services/mappers.js';

/**
 * ADR-0044 §8 step 6: what a lead turn's own provider session used, from the usage pipeline's
 * records. A session the app does not know, or one with no usage records yet, is `null`: the
 * usage is unavailable, never 0 (ADR-0006). A category the provider did not report stays `null`
 * inside the totals.
 */
export function createTurnUsage(deps: {
  sessions: Pick<Repositories['sessions'], 'listByProviderSession'>;
  queries: Pick<Queries, 'directUsageBySession'>;
}): (provider: string, providerSessionId: string) => UsageTotalsDto | null {
  return (provider, providerSessionId) => {
    const id = ProviderIdSchema.safeParse(provider);
    if (!id.success) return null;
    // One provider session id is one session row; take the first if a store ever held more.
    const found = deps.sessions.listByProviderSession(id.data, providerSessionId).at(0);
    if (found === undefined) return null;
    const totals = deps.queries.directUsageBySession([found.id]).get(found.id);
    return totals === undefined || totals.recordCount === 0 ? null : toUsageTotalsDto(totals);
  };
}
