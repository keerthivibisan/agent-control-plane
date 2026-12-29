import type { TicketType, WorkflowTemplateId } from '@acp/core';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { ApprovalMode } from '@acp/core';
import { ErrorNotice } from '../../../components/ErrorNotice';
import { Select, hintClass, labelClass } from '../../../components/Input';
import {
  ApiError,
  createPlaybook,
  isWorkflowOrPlaybookPath,
  playbookPaths,
  playbookSchemas,
} from '../../../lib/api';
import { SETUP_WIZARD_COPY, WORKFLOW_GRAPH_COPY } from '../../../lib/copy';
import { useApiQuery, useQueryStore } from '../../../lib/query';
import { alertClass } from '../../control/bits';
import { templateOptions } from '../../workflow/editor/TemplatePicker';
import { CheckboxField, FormSection } from '../fields';
import {
  WIZARD_TICKET_TYPES,
  defaultChoices,
  planPlaybooks,
  playbookGraph,
  type PlaybookChoices,
  type TemplateChoice,
} from './playbook-plan';
import type { Team } from './team';

const C = SETUP_WIZARD_COPY.playbooks;

function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  return new ApiError({
    kind: 'parse',
    path: '',
    message: e instanceof Error ? e.message : 'unknown client error',
  });
}

/**
 * The workflows step (ADR-0046 §13): one template per ticket type, made as playbooks with the
 * team's choices and the change reviewer required. Everything the owner chose lives here, so a
 * refused make keeps it; a type whose playbook was made is not made again on the next press.
 */
export function usePlaybooksStep({
  projectId,
  projectMode,
  team,
}: {
  projectId: string | null;
  projectMode: ApprovalMode;
  team: Team;
}): { view: ReactNode; run: () => Promise<boolean>; pending: boolean } {
  const store = useQueryStore();
  const list = useApiQuery(
    projectId === null ? null : playbookPaths.list(projectId),
    playbookSchemas.list,
  );
  const [choices, setChoices] = useState<PlaybookChoices>(defaultChoices);
  const [planner, setPlanner] = useState(false);
  const [made, setMade] = useState<readonly { type: TicketType; name: string }[]>([]);
  const [error, setError] = useState<ApiError | null>(null);
  const [pending, setPending] = useState(false);

  const served = useMemo(() => {
    const map = new Map<TicketType, string>();
    for (const p of list.data?.playbooks ?? []) for (const t of p.ticketTypes) map.set(t, p.name);
    for (const m of made) map.set(m.type, m.name);
    return map;
  }, [list.data, made]);
  const mapped = useMemo(() => new Set(served.keys()), [served]);
  // Names in use: the project's playbooks and the ones this step made (the list may be stale).
  const taken = useMemo(
    () => [...(list.data?.playbooks ?? []).map((p) => p.name), ...made.map((m) => m.name)],
    [list.data, made],
  );
  const plan = planPlaybooks(choices, mapped, taken);

  const run = useCallback(async (): Promise<boolean> => {
    if (projectId === null) return false;
    setPending(true);
    setError(null);
    try {
      for (const item of plan) {
        try {
          await createPlaybook(store.client, projectId, {
            name: item.name,
            description: `Made by the setup guide for ${item.type} tickets.`,
            graph: playbookGraph(item.template, { planner, projectMode, team }),
            ticketTypes: [item.type],
          });
        } catch (e) {
          setError(toApiError(e));
          return false;
        }
        setMade((m) => [...m, { type: item.type, name: item.name }]);
      }
      return true;
    } finally {
      setPending(false);
      store.invalidate(isWorkflowOrPlaybookPath(projectId));
    }
  }, [projectId, plan, planner, projectMode, team, store]);

  const options = templateOptions();
  const limitReached = list.data !== undefined && list.data.playbooks.length >= list.data.max;
  const view = (
    <div className="flex flex-col gap-5" data-testid="wizard-playbooks">
      <FormSection title={C.title} description={C.description}>
        <div className="flex flex-col gap-4">
          {WIZARD_TICKET_TYPES.map((type) => {
            const existing = served.get(type);
            const id = `wizard-template-${type}`;
            return (
              <div key={type} className="flex min-w-0 flex-col gap-1.5" data-testid={id}>
                <label htmlFor={id} className={labelClass}>
                  {C.templateLabel(C.type[type])}
                </label>
                <Select
                  id={id}
                  value={choices[type]}
                  disabled={existing !== undefined || pending}
                  onChange={(e) => {
                    const next: TemplateChoice | undefined = [
                      'default',
                      ...options.map((o) => o.value),
                    ].find((v): v is TemplateChoice => v === e.target.value);
                    if (next !== undefined) setChoices((c) => ({ ...c, [type]: next }));
                  }}
                  className="max-w-md"
                >
                  <option value="default">{C.keep}</option>
                  {options.map((o) => (
                    <option key={o.value} value={o.value}>
                      {templateName(o.value, o.label)}
                    </option>
                  ))}
                </Select>
                <span className={hintClass}>
                  {existing !== undefined ? C.usesAlready(existing) : hintFor(choices[type])}
                </span>
              </div>
            );
          })}
        </div>
        <CheckboxField
          label={C.planner}
          hint={C.plannerHint}
          checked={planner}
          onChange={setPlanner}
        />
      </FormSection>
      <p className={hintClass} data-testid="wizard-playbooks-plan" role="status">
        {C.willMake(plan.length)}
      </p>
      {made.length > 0 ? (
        <ul className="text-success" data-testid="wizard-playbooks-made">
          {made.map((m) => (
            <li key={m.type}>{C.made(m.name)}</li>
          ))}
        </ul>
      ) : null}
      {limitReached && plan.length > 0 ? (
        <p role="alert" className={alertClass}>
          {C.limit}
        </p>
      ) : null}
      {error !== null ? (
        <div className="flex flex-col gap-1.5" data-testid="wizard-playbooks-error">
          <p role="alert" className={alertClass}>
            {C.failed} {error.kind === 'http' ? error.message : ''}
          </p>
          <ErrorNotice error={error} />
        </div>
      ) : null}
    </div>
  );
  return { view, run, pending };
}

function templateName(id: WorkflowTemplateId, label: string): string {
  return id === 'lead-only' ? `${label} (simple)` : label;
}

function hintFor(choice: TemplateChoice): string {
  return choice === 'default' ? '' : WORKFLOW_GRAPH_COPY.templates.styles[choice];
}
