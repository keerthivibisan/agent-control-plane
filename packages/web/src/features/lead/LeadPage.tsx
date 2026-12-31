import type { ProjectLeadDto } from '@acp/core/api';
import { useEffect } from 'react';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { LeadIcon } from '../../components/icons';
import { hintClass } from '../../components/Input';
import { PageHeader } from '../../components/PageHeader';
import { Tab, TabList, TabPanel, Tabs } from '../../components/Tabs';
import { Pill, type PillTone } from '../../components/Pill';
import { QueryView } from '../../components/QueryView';
import {
  continueProjectLead,
  isLeadUnavailable,
  projectLeadPaths,
  projectLeadSchemas,
  projectSetupPaths,
  projectSetupSchemas,
  setProjectLeadEnabled,
  applyLeadTemplate,
} from '../../lib/api';
import { LEAD_AUTONOMY_COPY, LEAD_CHAT_COPY, LEAD_COPY } from '../../lib/copy';
import { href, navigate } from '../../lib/router';
import { useApiQuery, useQueryStore } from '../../lib/query';
import { ConfirmAction } from '../control/bits';
import { LeadChatTab } from '../lead-chat/LeadChatTab';
import { LeadError } from './LeadError';
import { LeadNotes } from './LeadNotes';
import { LeadQuestions } from './LeadQuestions';
import { LeadTurns } from './LeadTurns';
import { useLeadActions } from './lead-actions';

const C = LEAD_COPY;
const CHAT = LEAD_CHAT_COPY;

/** How often the lead is read again while its page is open and the lead is on. */
export const LEAD_POLL_MS = 5_000;

type Lead = ProjectLeadDto;
type Actions = ReturnType<typeof useLeadActions>;

const STATE_TONE: Record<Lead['state'], PillTone> = {
  idle: 'neutral',
  ready: 'accent',
  running: 'accent',
  yielding: 'accent',
  interrupted: 'warning',
};

/** The opt-in: refused in the UI where the server would refuse too (no VM, unsupported workflow). */
function OptIn({ lead, actions }: { lead: Lead; actions: Actions }) {
  const O = C.optIn;
  // What stops the lead working: the same two reasons the server checks before it serves a run.
  const cannotWork = !lead.hasVm || lead.flowIssues.length > 0;
  const blocked = !lead.enabled && cannotWork;
  // On, but unable to work: new runs get their own lead, and the owner is told why.
  const notWorking = lead.enabled && cannotWork;
  const switching = actions.pending === 'switch';
  const failed = actions.failed?.key === 'switch' ? actions.failed : null;
  const templateFailed = actions.failed?.key === 'template' ? actions.failed : null;
  return (
    <Card title={O.title} description={O.description} testId="lead-opt-in">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <Pill tone={lead.enabled ? 'success' : 'neutral'} testId="lead-enabled">
            {lead.enabled ? O.on : O.off}
          </Pill>
          <Button
            variant={lead.enabled ? 'secondary' : 'primary'}
            disabled={actions.pending !== null || blocked}
            aria-describedby={cannotWork ? 'lead-opt-in-blocked' : undefined}
            onClick={() =>
              void actions.run('switch', (client) =>
                setProjectLeadEnabled(client, lead.projectId, !lead.enabled),
              )
            }
          >
            {switching ? O.switching : lead.enabled ? O.switchOff : O.switchOn}
          </Button>
        </div>
        <p className="text-dim">{O.whatChanges}</p>
        {cannotWork ? (
          <div
            id="lead-opt-in-blocked"
            className="flex flex-col gap-1"
            data-testid={notWorking ? 'lead-not-working' : 'lead-blocked'}
          >
            {notWorking ? <p className="text-warning">{O.notWorking}</p> : null}
            {!lead.hasVm ? (
              <p>
                {O.needsVm}{' '}
                <a className="text-accent underline" href={href.projectSettings(lead.projectId)}>
                  {O.settings}
                </a>
                .
              </p>
            ) : null}
            {lead.flowIssues.length > 0 ? (
              <div>
                <p>{O.workflow}</p>
                <ul className="list-disc pl-5 text-dim">
                  {lead.flowIssues.map((issue) => (
                    <li key={issue}>{issue}</li>
                  ))}
                </ul>
                <div className="mt-2">
                  <ConfirmAction
                    label={O.template.button}
                    question={O.template.question}
                    confirmLabel={O.template.confirm}
                    cancelLabel={O.template.keep}
                    pendingLabel={O.template.working}
                    pending={actions.pending === 'template'}
                    danger={false}
                    disabled={actions.pending !== null}
                    onConfirm={() =>
                      actions.run('template', (client) => applyLeadTemplate(client, lead.projectId))
                    }
                  />
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        {lead.dispatch === 'disabled' ? (
          <p className={hintClass} data-testid="lead-dispatch-off">
            {C.dispatchOff}
          </p>
        ) : null}
        {failed !== null ? <LeadError error={failed.error} fallback={O.failed} /> : null}
        {templateFailed !== null ? (
          <LeadError error={templateFailed.error} fallback={O.template.failed} />
        ) : null}
      </div>
    </Card>
  );
}

/** What the lead is doing, and the Continue the owner needs after a restart or blocked updates. */
function Status({ lead, actions }: { lead: Lead; actions: Actions }) {
  const S = C.state;
  const K = C.continue;
  const blocked = lead.queue.blockedEvents;
  const waiting = lead.needsContinue || blocked > 0;
  const failed = actions.failed?.key === 'continue' ? actions.failed : null;
  return (
    <Card title={S.label} testId="lead-status">
      <div className="flex flex-col gap-3">
        <dl className="flex flex-wrap items-end gap-x-8 gap-y-3">
          <div className="flex min-w-0 flex-col gap-1">
            <dt className="text-caption text-dim">{S.label}</dt>
            <dd>
              <Pill tone={STATE_TONE[lead.state]} testId="lead-state">
                {S.words[lead.state]}
              </Pill>
            </dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <dt className="text-caption text-dim">{S.working}</dt>
            <dd data-testid="lead-working-ticket">
              {lead.queue.admittedTicketId === null ? (
                <span className="text-dim">{S.noTicket}</span>
              ) : (
                <a
                  className="text-accent underline"
                  href={href.ticket({ id: lead.queue.admittedTicketId, projectId: lead.projectId })}
                >
                  {C.questions.ticket}
                </a>
              )}
            </dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <dt className="text-caption text-dim">{S.queued(lead.queue.queuedEvents)}</dt>
          </div>
        </dl>
        {waiting ? (
          <div
            className="flex flex-col gap-2 rounded-control border border-warning/40 bg-warning-soft px-3 py-2.5"
            data-testid="lead-continue"
          >
            {lead.needsContinue ? <p>{K.restart}</p> : null}
            {blocked > 0 ? <p>{K.blocked(blocked)}</p> : null}
            <Button
              variant="primary"
              className="w-fit"
              disabled={actions.pending !== null || !lead.enabled}
              onClick={() =>
                void actions.run('continue', (client) =>
                  continueProjectLead(client, lead.projectId),
                )
              }
            >
              {actions.pending === 'continue' ? K.working : lead.needsContinue ? K.button : K.retry}
            </Button>
            {!lead.enabled ? <p className={hintClass}>{K.off}</p> : null}
          </div>
        ) : null}
        {failed !== null ? <LeadError error={failed.error} fallback={K.failed} /> : null}
      </div>
    </Card>
  );
}

/**
 * ADR-0046 §3: how much the lead may decide in this project, read from the project's setup, with
 * a link to the one place that changes it. A server from before it answers without the field,
 * which reads as strict.
 */
function AutonomyCard({ projectId }: { projectId: string }) {
  const setup = useApiQuery(projectSetupPaths.setup(projectId), projectSetupSchemas.setup).data;
  if (setup === undefined) return null;
  const mode = setup.leadAutonomy ?? 'strict';
  const A = LEAD_AUTONOMY_COPY;
  return (
    <Card title={A.card.title} description={A.card.tip} testId="lead-autonomy">
      <div className="flex flex-wrap items-center gap-3">
        <Pill tone={mode === 'strict' ? 'neutral' : 'accent'} testId="lead-autonomy-mode">
          {A.word[mode]}
        </Pill>
        <span className={hintClass}>{A.options.find((o) => o.value === mode)?.hint}</span>
        <a className="text-accent underline" href={href.projectSettings(projectId)}>
          {A.card.change}
        </a>
      </div>
    </Card>
  );
}

function LeadBody({ lead, actions }: { lead: Lead; actions: Actions }) {
  const hasHistory =
    lead.notes.length > 0 || lead.turns.length > 0 || lead.openQuestions.length > 0;
  return (
    <div className="flex flex-col gap-4">
      <OptIn lead={lead} actions={actions} />
      {lead.enabled ? <AutonomyCard projectId={lead.projectId} /> : null}
      {lead.enabled || hasHistory ? (
        <>
          <Status lead={lead} actions={actions} />
          <LeadQuestions
            projectId={lead.projectId}
            questions={lead.openQuestions}
            actions={actions}
          />
          <LeadNotes
            projectId={lead.projectId}
            notes={lead.notes}
            bytes={lead.notesBytes}
            maxBytes={lead.notesMaxBytes}
            actions={actions}
          />
          <LeadTurns turns={lead.turns} />
        </>
      ) : null}
    </div>
  );
}

/**
 * ADR-0044 (proposed), step 6: the project's lead. The owner's opt-in (VM projects only), the
 * questions the lead asks with an answer box, what it remembers, and its turns with their usage.
 * While the lead is on the page reads it again every `pollMs`: the lead works without the owner.
 */
export type LeadTabId = 'overview' | 'chat';

export function LeadPage({
  projectId,
  pollMs = LEAD_POLL_MS,
  tab = 'overview',
}: {
  projectId: string;
  pollMs?: number;
  /** `…/lead?tab=chat` opens the chat (ADR-0047 §1); anything else is the overview. */
  tab?: LeadTabId;
}) {
  const store = useQueryStore();
  const path = projectLeadPaths.lead(projectId);
  const query = useApiQuery(path, projectLeadSchemas.lead);
  const actions = useLeadActions(projectId);
  const polling = query.data?.enabled === true;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => store.invalidate((key) => key === path), pollMs);
    return () => clearInterval(timer);
  }, [polling, pollMs, store, path]);

  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-2">
            <LeadIcon size={22} />
            {C.title}
          </span>
        }
        description={C.description}
        tip={C.tip}
      />
      <Tabs
        value={tab}
        onValueChange={(id) =>
          navigate(href.projectPage(projectId, 'lead', id === 'chat' ? { tab: 'chat' } : {}))
        }
      >
        <TabList label={CHAT.tabs.label} className="mb-5">
          <Tab value="overview" testId="lead-tab-overview">
            {CHAT.tabs.overview}
          </Tab>
          <Tab value="chat" testId="lead-tab-chat">
            {CHAT.tabs.chat}
          </Tab>
        </TabList>
        <TabPanel value="overview">
          {query.data === undefined && isLeadUnavailable(query.error) ? (
            <p className={hintClass} data-testid="lead-unavailable">
              {C.unavailable}
            </p>
          ) : (
            <QueryView query={query}>
              {(lead) => <LeadBody lead={lead} actions={actions} />}
            </QueryView>
          )}
        </TabPanel>
        <TabPanel value="chat">
          <LeadChatTab />
        </TabPanel>
      </Tabs>
    </>
  );
}
