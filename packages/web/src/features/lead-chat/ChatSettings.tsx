import { AGENT_EFFORTS, MANAGED_PROVIDERS, type ManagedProviderId } from '@acp/core';
import type { LeadChatMode } from '@acp/core/api';
import { useId, useState } from 'react';
import { Button } from '../../components/Button';
import { fieldClass } from '../../components/Input';
import { LEAD_CHAT_COPY, PROVIDER_COPY } from '../../lib/copy';
import { formatCount } from '../../lib/format';
import { MODEL_SUGGESTIONS } from '../../lib/providers';
import { Confirm } from './Confirm';
import { defaultModel, live, type ChatPickers, type LeadChat } from './use-lead-chat';

const C = LEAD_CHAT_COPY;
const MODES: readonly LeadChatMode[] = ['approve', 'auto'];

const pickerClass = `${fieldClass} h-8 min-h-8 w-full px-2 py-0 text-caption`;

/** The meter's colour: calm, then warning from 70 %, then danger from 90 %. */
function meterTone(pct: number): string {
  if (pct >= 90) return 'bg-danger';
  return pct >= 70 ? 'bg-warning' : 'bg-accent';
}

/** Budget tokens used of the session's soft cap, as a thin bar with the numbers beside it. */
function BudgetMeter({ used, limit }: { used: number; limit: number }) {
  const pct = limit === 0 ? 0 : Math.min(100, Math.round((used / limit) * 100));
  const text = C.budget(formatCount(used, 'compact'), formatCount(limit, 'compact'));
  return (
    <div className="flex min-w-0 items-center gap-1.5" data-testid="chat-budget">
      <div
        role="meter"
        aria-label={C.budgetLabel}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={used}
        aria-valuetext={text}
        className="h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-hover"
      >
        <div className={`h-full rounded-full ${meterTone(pct)}`} style={{ width: `${pct}%` }} />
      </div>
      <span className="truncate text-micro text-dim tabular-nums">{text}</span>
    </div>
  );
}

/**
 * The chat's choices: provider, model, effort and mode, the budget, and New chat and End chat.
 * Provider, model and effort start a new chat (ADR-0035 §2), so while a chat runs a change asks
 * first; the mode switches in place. Kept behind the options button so the conversation is the
 * panel's first thing.
 */
export function ChatSettings({ chat }: { chat: LeadChat }) {
  const id = useId();
  const { session, pickers } = chat;
  const [pendingChange, setPendingChange] = useState<ChatPickers | null>(null);
  const [modelDraft, setModelDraft] = useState(pickers.model);
  const [seenModel, setSeenModel] = useState(pickers.model);
  if (pickers.model !== seenModel) {
    setSeenModel(pickers.model);
    setModelDraft(pickers.model);
  }
  const running = live(session);
  const mode = session?.mode ?? pickers.mode;

  /** Provider, model or effort: confirm first while a chat runs, since it starts a new one. */
  const change = (next: ChatPickers) => {
    if (running) setPendingChange(next);
    else chat.setPickers(next);
  };
  const commitModel = () => {
    const model = modelDraft.trim();
    if (model === pickers.model) return;
    change({ ...pickers, model });
  };
  const cancelChange = () => {
    setPendingChange(null);
    setModelDraft(pickers.model);
  };

  return (
    <div className="flex flex-col gap-2.5" data-testid="chat-settings">
      <div className="grid grid-cols-2 gap-x-2 gap-y-1.5">
        <label className="flex min-w-0 flex-col gap-0.5">
          <span className="text-micro text-dim">{C.provider}</span>
          <select
            className={pickerClass}
            value={pickers.provider}
            disabled={chat.busy}
            onChange={(e) => {
              const provider = e.target.value as ManagedProviderId;
              change({ ...pickers, provider, model: defaultModel(provider) });
            }}
          >
            {MANAGED_PROVIDERS.map((p) => (
              <option key={p} value={p}>
                {PROVIDER_COPY.name[p]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-0.5">
          <span className="text-micro text-dim">{C.model}</span>
          <input
            className={`${pickerClass} font-mono`}
            value={modelDraft}
            placeholder={C.modelDefault}
            list={`${id}-models`}
            maxLength={100}
            disabled={chat.busy}
            onChange={(e) => setModelDraft(e.target.value)}
            onBlur={commitModel}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                commitModel();
              }
            }}
          />
          <datalist
            id={`${id}-models`}
            aria-label={PROVIDER_COPY.suggestions(PROVIDER_COPY.name[pickers.provider])}
          >
            {MODEL_SUGGESTIONS[pickers.provider].map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </label>
        <label className="flex min-w-0 flex-col gap-0.5">
          <span className="text-micro text-dim">{C.effort}</span>
          <select
            className={pickerClass}
            value={pickers.effort}
            disabled={chat.busy}
            onChange={(e) =>
              change({ ...pickers, effort: e.target.value as ChatPickers['effort'] })
            }
          >
            {AGENT_EFFORTS.map((x) => (
              <option key={x} value={x}>
                {C.efforts[x]}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 flex-col gap-0.5">
          <span className="text-micro text-dim">{C.modeLabel}</span>
          <select
            className={pickerClass}
            value={mode}
            disabled={chat.busy}
            title={C.modeTips[mode]}
            onChange={(e) => void chat.changeMode(e.target.value as LeadChatMode)}
          >
            {MODES.map((m) => (
              <option key={m} value={m}>
                {C.modes[m]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="text-micro text-dim">{C.modeTips[mode]}</p>
      <div className="flex flex-wrap items-center gap-2">
        {session !== null ? (
          <BudgetMeter used={session.budget.used} limit={session.budget.limit} />
        ) : null}
        <div className="ml-auto flex gap-1">
          <Button
            variant="quiet"
            size="sm"
            disabled={chat.busy || (session === null && chat.items.length === 0)}
            onClick={() => void chat.newChat()}
          >
            {C.newChat}
          </Button>
          <Button
            variant="quiet"
            size="sm"
            disabled={chat.busy || !running}
            onClick={() => void chat.end()}
          >
            {C.end}
          </Button>
        </div>
      </div>
      {pendingChange !== null ? (
        <Confirm
          label={C.restart.question}
          testId="chat-restart"
          className="flex flex-col gap-2 rounded-control border border-warning/50 bg-warning-soft p-2"
          onCancel={cancelChange}
        >
          <p className="text-caption">
            <span className="font-semibold">{C.restart.question}</span> {C.restart.text}
          </p>
          <div className="flex gap-2">
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                const next = pendingChange;
                setPendingChange(null);
                void chat.restart(next);
              }}
            >
              {C.restart.confirm}
            </Button>
            <Button size="sm" onClick={cancelChange}>
              {C.restart.cancel}
            </Button>
          </div>
        </Confirm>
      ) : null}
    </div>
  );
}
