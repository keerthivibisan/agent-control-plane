import type { TicketType } from '@acp/core';
import { TicketTypeSchema } from '@acp/core';
import type { TicketDto } from '@acp/core/api';
import { useId, useState } from 'react';
import { Button } from '../../components/Button';
import { Select, hintClass, labelClass } from '../../components/Input';
import { confirmTicketType, updateTicket } from '../../lib/api';
import { LEAD_AUTONOMY_COPY, TICKET_TYPE_COPY } from '../../lib/copy';
import { ActionError } from '../control/bits';
import { useTicketAction } from './actions';

const C = LEAD_AUTONOMY_COPY.typeProposal;

/**
 * ADR-0046 §6.4: "Type proposed by the lead", its reason, Keep and Change. Only for a ticket whose
 * type source is `lead`; Keep and Change both make the type the owner's. The reason is the lead's
 * own text, shown as plain text.
 */
export function TypeProposal({
  ticket,
}: {
  ticket: Pick<TicketDto, 'id' | 'type' | 'typeSource' | 'typeReason'>;
}) {
  const keep = useTicketAction(confirmTicketType);
  const change = useTicketAction(updateTicket);
  const id = useId();
  const [draft, setDraft] = useState<TicketType | null>(null);
  if (ticket.typeSource !== 'lead') return null;
  return (
    <div
      role="status"
      data-testid="type-proposal"
      className="flex flex-col gap-2 rounded-control border border-accent/30 bg-sunken px-4 py-3 text-caption"
    >
      <p className="font-medium text-ink">
        {C.title}:{' '}
        <span data-testid="type-proposal-type">{TICKET_TYPE_COPY[ticket.type].word}</span>
      </p>
      {ticket.typeReason !== undefined && ticket.typeReason !== null && ticket.typeReason !== '' ? (
        <p className="text-dim" data-testid="type-proposal-reason">
          <span className="font-medium">{C.reasonLabel}:</span> {ticket.typeReason}
        </p>
      ) : null}
      {draft === null ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            disabled={keep.pending}
            onClick={() => void keep.run(ticket.id)}
            data-testid="type-proposal-keep"
          >
            {keep.pending ? C.keeping : C.keep}
          </Button>
          <Button
            size="sm"
            onClick={() => {
              change.reset();
              setDraft(ticket.type);
            }}
            data-testid="type-proposal-change"
          >
            {C.change}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <label htmlFor={id} className={labelClass}>
              {C.changeLabel}
            </label>
            <Select
              id={id}
              value={draft}
              onChange={(e) => setDraft(TicketTypeSchema.parse(e.target.value))}
              data-testid="type-proposal-select"
            >
              {TicketTypeSchema.options.map((t) => (
                <option key={t} value={t}>
                  {TICKET_TYPE_COPY[t].word}
                </option>
              ))}
            </Select>
          </div>
          <Button
            variant="primary"
            size="sm"
            disabled={change.pending || keep.pending}
            onClick={() => {
              // The same type is a Keep: an edit that leaves the type as it is does not make it the
              // owner's (the server counts only a changed type as the owner's own edit).
              const saved =
                draft === ticket.type
                  ? keep.run(ticket.id)
                  : change.run(ticket.id, { type: draft });
              void saved.then((done) => {
                if (done !== null) setDraft(null);
              });
            }}
            data-testid="type-proposal-save"
          >
            {change.pending ? C.saving : C.save}
          </Button>
          <Button size="sm" disabled={change.pending} onClick={() => setDraft(null)}>
            {C.cancel}
          </Button>
        </div>
      )}
      <p className={hintClass}>{C.nextRun}</p>
      <ActionError error={keep.error ?? change.error} message={C.failed} />
    </div>
  );
}
