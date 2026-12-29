import type { ProjectLeadDto } from '@acp/core/api';
import { Card } from '../../components/Card';
import { DataTable, type Column } from '../../components/DataTable';
import { EmptyState } from '../../components/EmptyState';
import { Pill, type PillTone } from '../../components/Pill';
import { RelativeTime } from '../../components/RelativeTime';
import { hintClass } from '../../components/Input';
import { LEAD_COPY } from '../../lib/copy';
import { formatCount } from '../../lib/format';

const C = LEAD_COPY.turns;

type Turn = ProjectLeadDto['turns'][number];

const TONE: Record<Turn['state'], PillTone> = {
  ready: 'accent',
  running: 'accent',
  yielding: 'accent',
  yielded: 'success',
  interrupted: 'warning',
};

/** The tokens of a turn's session. Unknown is said so; it is never shown as zero. */
function Tokens({ usage }: { usage: Turn['usage'] }) {
  if (usage === null) return <span className="text-dim">{C.unavailable}</span>;
  const rows = [
    [C.categories.input, usage.tokens.input],
    [C.categories.output, usage.tokens.output],
    [C.categories.cacheCreation, usage.tokens.cacheCreation],
    [C.categories.cacheRead, usage.tokens.cacheRead],
  ] as const;
  return (
    <span className="tabular-nums" data-testid="lead-turn-tokens">
      {rows.map(([label, n], i) => (
        <span key={label}>
          {i > 0 ? ' · ' : ''}
          {label} {n === null ? C.notReported : formatCount(n)}
        </span>
      ))}
    </span>
  );
}

const COLUMNS: readonly Column<Turn>[] = [
  { key: 'turn', label: C.turn, cell: (t) => <span className="tabular-nums">{t.generation}</span> },
  {
    key: 'state',
    label: C.state,
    cell: (t) => <Pill tone={TONE[t.state]}>{C.words[t.state]}</Pill>,
  },
  { key: 'started', label: C.started, cell: (t) => <RelativeTime iso={t.startedAt} /> },
  { key: 'tokens', label: C.tokens, cell: (t) => <Tokens usage={t.usage} /> },
  {
    key: 'reason',
    label: C.reason,
    cell: (t) =>
      t.interruptReason === null ? (
        <span className="text-dim">–</span>
      ) : (
        (C.reasons[t.interruptReason] ?? t.interruptReason)
      ),
  },
];

/** The lead's recent turns: a state, a generation and the tokens each one used. */
export function LeadTurns({ turns }: { turns: readonly Turn[] }) {
  return (
    <Card title={C.title} description={C.description} padded={false} testId="lead-turns">
      <DataTable
        columns={COLUMNS}
        rows={turns}
        rowKey={(t) => t.id}
        label={C.label}
        rowAttributes={(t) => ({ 'data-turn-id': t.id, 'data-state': t.state })}
        empty={<EmptyState title={C.empty} compact />}
      />
      {turns.length > 0 ? <p className={`${hintClass} px-5 py-3`}>{C.usageNote}</p> : null}
    </Card>
  );
}
