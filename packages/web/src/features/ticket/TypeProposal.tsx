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
 * ADR-0046 §6.4: "Type proposed by the lead", its reason, Keep and Change, for a ticket whose type
 * source is `lead`; Keep and Change both make the type the owner's. The reason is the lead's own
 * text, shown as plain text. A ticket whose source is `default` (the owner left the type open and
 * the lead never proposed one) reads "Type left open" with the same picker: Save sets the type as
 * the owner's, also when it is the same one.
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
  if (ticket.typeSource === 'owner') return null;
  const open = ticket.typeSource === 'default';
  return (
    <div
      role="status"
      data-testid="type-proposal"
      className="flex flex-col gap-2 rounded-control border border-accent/30 bg-sunken px-4 py-3 text-caption"
    >
      <p className="font-medium text-ink">
        {open ? C.openTitle : C.title}:{' '}
        <span data-testid="type-proposal-type">{TICKET_TYPE_COPY[ticket.type].word}</span>
      </p>
      {!open &&
      ticket.typeReason !== undefined &&
      ticket.typeReason !== null &&
      ticket.typeReason !== '' ? (
        <p className="text-dim" data-testid="type-proposal-reason">
          <span className="font-medium">{C.reasonLabel}:</span> {ticket.typeReason}
        </p>
      ) : null}
      {draft === null ? (
        <div className="flex flex-wrap items-center gap-2">
          {open ? null : (
            <Button
              variant="primary"
              size="sm"
              disabled={keep.pending}
              onClick={() => void keep.run(ticket.id)}
              data-testid="type-proposal-keep"
            >
              {keep.pending ? C.keeping : C.keep}
            </Button>
          )}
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
              // The same type as the lead proposed is a Keep: an edit that leaves the type as it is
              // does not make a proposal the owner's. A type left open is set by any save.
              const saved =
                !open && draft === ticket.type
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
      <p className={hintClass}>{open ? C.openHint : C.nextRun}</p>
      <ActionError error={keep.error ?? change.error} message={C.failed} />
    </div>
  );
}
