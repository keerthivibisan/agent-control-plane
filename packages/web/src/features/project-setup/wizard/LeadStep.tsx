import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ErrorNotice } from '../../../components/ErrorNotice';
import { hintClass, labelClass } from '../../../components/Input';
import {
  ApiError,
  isLeadUnavailable,
  isProjectLeadPath,
  projectLeadPaths,
  projectLeadSchemas,
  setProjectLeadEnabled,
} from '../../../lib/api';
import { LEAD_COPY, SETUP_WIZARD_COPY } from '../../../lib/copy';
import { useApiQuery, useQueryStore } from '../../../lib/query';
import { alertClass } from '../../control/bits';
import { leadRefusal } from '../../lead/lead-actions';
import { CheckboxField, ChoiceCards, FormSection } from '../fields';
import {
  LEAD_AUTONOMIES,
  NEW_PROJECT_LEAD_MODES,
  REQUIRABLE_ROLES,
  useLeadModes,
  type LeadAutonomy,
  type LeadModesSettings,
  type RequirableRole,
} from './lead-modes';

const C = SETUP_WIZARD_COPY.lead;

export function toApiError(e: unknown): ApiError {
  if (e instanceof ApiError) return e;
  return new ApiError({
    kind: 'parse',
    path: '',
    message: e instanceof Error ? e.message : 'unknown client error',
  });
}

/**
 * The lead step (ADR-0046 §13). The switch calls the lead's own settings route, with the same
 * refusals (no VM, a workflow it cannot follow); the autonomy and required blocks go through the
 * `LeadModesClient`, which says "coming with the lead modes" until step D provides one. A new
 * project is saved at `guided` with the change reviewer required when it is made (the wizard does
 * that, so skipping this step keeps it); this step's edits overwrite that, and it saves the
 * defaults itself only when the save at creation failed. A reopened wizard loads what the project
 * has.
 */
export function useLeadStep({
  projectId,
  isNew,
  needsDefaults,
  defaultsError,
}: {
  projectId: string | null;
  isNew: boolean;
  /** A new project whose lead modes were not saved at creation: this step saves them. */
  needsDefaults: boolean;
  /** Why the save at creation was refused, until a later save works: shown with the step. */
  defaultsError: ApiError | null;
}): {
  view: ReactNode;
  run: () => Promise<boolean>;
  pending: boolean;
} {
  const store = useQueryStore();
  const modes = useLeadModes();
  const lead = useApiQuery(
    projectId === null ? null : projectLeadPaths.lead(projectId),
    projectLeadSchemas.lead,
  );
  const [wantOn, setWantOn] = useState<boolean | null>(null);
  const [settings, setSettings] = useState<LeadModesSettings>(NEW_PROJECT_LEAD_MODES);
  const [touched, setTouched] = useState(false);
  const [stepError, setError] = useState<{ message: string; error: ApiError } | null>(null);
  const [pending, setPending] = useState(false);

  // A reopened wizard shows what the project has; a new project starts at the wizard's defaults.
  useEffect(() => {
    if (!modes.available || projectId === null || isNew) return;
    let live = true;
    modes
      .load(projectId)
      .then((loaded) => {
        if (live) setSettings(loaded);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [modes, projectId, isNew]);

  const error =
    stepError ?? (defaultsError === null ? null : { message: C.failed, error: defaultsError });
  const enabled = lead.data?.enabled ?? false;
  const on = wantOn ?? enabled;
  const unavailable = lead.data === undefined && isLeadUnavailable(lead.error);
  const leadDto = lead.data;
  const cannotWork = leadDto !== undefined && (!leadDto.hasVm || leadDto.flowIssues.length > 0);

  const run = useCallback(async (): Promise<boolean> => {
    if (projectId === null) return false;
    setPending(true);
    setError(null);
    try {
      if (wantOn !== null && wantOn !== enabled) {
        try {
          await setProjectLeadEnabled(store.client, projectId, wantOn);
        } catch (e) {
          const err = toApiError(e);
          setError({ message: leadRefusal(err, LEAD_COPY.optIn.failed), error: err });
          return false;
        }
      }
      if (modes.available && (touched || needsDefaults)) {
        try {
          await modes.save(projectId, settings);
        } catch (e) {
          setError({ message: C.failed, error: toApiError(e) });
          return false;
        }
      }
      return true;
    } finally {
      setPending(false);
      store.invalidate(isProjectLeadPath(projectId));
    }
  }, [projectId, wantOn, enabled, store, modes, touched, needsDefaults, settings]);

  const toggleRole = (role: RequirableRole, checked: boolean) => {
    setTouched(true);
    setSettings((s) => ({
      ...s,
      required: checked
        ? REQUIRABLE_ROLES.filter((r) => r === role || s.required.includes(r))
        : s.required.filter((r) => r !== role),
    }));
  };

  const view = (
    <div className="flex flex-col gap-5" data-testid="wizard-lead">
      <FormSection title={C.title} description={C.description}>
        {unavailable ? (
          <p className={hintClass} data-testid="wizard-lead-unavailable">
            {LEAD_COPY.unavailable}
          </p>
        ) : (
          <>
            <CheckboxField
              label={C.switchLabel}
              hint={C.switchHint}
              checked={on}
              disabled={pending || (!enabled && cannotWork)}
              onChange={setWantOn}
              testId="wizard-lead-switch"
            />
            {leadDto !== undefined && cannotWork && !enabled ? (
              <div className="flex flex-col gap-1" data-testid="wizard-lead-blocked">
                {!leadDto.hasVm ? <p>{C.needsVm}</p> : null}
                {leadDto.flowIssues.length > 0 ? (
                  <div>
                    <p>{C.flowIssues}</p>
                    <ul className="list-disc pl-5 text-dim">
                      {leadDto.flowIssues.map((issue) => (
                        <li key={issue}>{issue}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </FormSection>
      {modes.available ? (
        <div className="flex flex-col gap-5" data-testid="wizard-lead-modes">
          <ChoiceCards<LeadAutonomy>
            legend={C.autonomyLegend}
            name="wizard-lead-autonomy"
            value={settings.autonomy}
            columns={3}
            options={LEAD_AUTONOMIES.map((a) => ({
              value: a,
              label: C.autonomy[a].name,
              hint: C.autonomy[a].hint,
            }))}
            onChange={(autonomy) => {
              setTouched(true);
              setSettings((s) => ({ ...s, autonomy }));
            }}
          />
          <fieldset className="flex flex-col gap-2">
            <legend className={labelClass}>{C.requiredLegend}</legend>
            <p className={hintClass}>{C.requiredHint}</p>
            {REQUIRABLE_ROLES.map((role) => (
              <CheckboxField
                key={role}
                label={C.required[role]}
                hint={null}
                checked={settings.required.includes(role)}
                onChange={(checked) => toggleRole(role, checked)}
              />
            ))}
          </fieldset>
        </div>
      ) : (
        <div data-testid="wizard-lead-coming" className="flex flex-col gap-1">
          <p className="font-medium">{C.comingTitle}</p>
          <p className="text-dim">{C.coming}</p>
        </div>
      )}
      {error !== null ? (
        <div className="flex flex-col gap-1.5" data-testid="wizard-lead-error">
          <p role="alert" className={alertClass}>
            {error.message}
          </p>
          <ErrorNotice error={error.error} />
        </div>
      ) : null}
    </div>
  );
  return { view, run, pending };
}
