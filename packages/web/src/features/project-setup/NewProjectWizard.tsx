import { DEFAULT_APPROVAL_MODE, type ApprovalMode, type ManagedProviderId } from '@acp/core';
import type { ProjectDto } from '@acp/core/api';
import { useMemo, useState, type ReactNode } from 'react';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Details } from '../../components/Details';
import { CheckIcon } from '../../components/icons';
import { PageHeader } from '../../components/PageHeader';
import { QueryView } from '../../components/QueryView';
import {
  type ApiError,
  isProjectSetupPath,
  paths,
  projectSetupPaths,
  projectSetupSchemas,
  schemas,
  updateProjectSetup,
} from '../../lib/api';
import {
  BRANCHING_COPY,
  PROJECT_SETUP_COPY,
  REVIEW_LOOP_COPY,
  SETUP_COPY,
  SETUP_WIZARD_COPY,
} from '../../lib/copy';
import { effectiveProvider } from '../../lib/providers';
import { useApiQuery } from '../../lib/query';
import { href, navigate } from '../../lib/router';
import { BranchingFields } from '../branching/BranchingFields';
import {
  draftFromStrategy,
  draftToStrategy,
  hasBranchingErrors,
  sameBranching,
  validateBranching,
  type BranchingDraft,
} from '../branching/strategy-form';
import { ActionError } from '../control/bits';
import { ApprovalModeChoice, ModeWarning } from '../review-loop/ApprovalsEditor';
import { useSetupAction } from './actions';
import { HarnessCheckList, HarnessStatusView, HarnessTicketAction } from './HarnessPanel';
import { ProjectVmCard } from './ProjectVmCard';
import { ProviderSelect } from './ProviderSelect';
import { AgentFields, ContextPicker } from './SetupSections';
import {
  draftFromSetup,
  draftToRequest,
  initialContextFiles,
  validateAgentFields,
  type SetupDraft,
  type SetupErrors,
} from './setup-form';
import { SourceDone, SourceStep, useSourceStep, type SourceMode } from './SourceStep';
import { toApiError, useLeadStep } from './wizard/LeadStep';
import { NEW_PROJECT_LEAD_MODES, useLeadModes } from './wizard/lead-modes';
import { usePlaybooksStep } from './wizard/PlaybooksStep';
import { TeamRoles } from './wizard/TeamRoles';
import { emptyTeam, type RoleChoice, type Team, type TeamRole } from './wizard/team';

const W = PROJECT_SETUP_COPY.wizard;
const V = SETUP_WIZARD_COPY;

/** The steps of ADR-0046 §13, in the order the owner meets them. */
const STEPS = [
  'source',
  'runs',
  'harness',
  'agents',
  'allowlist',
  'context',
  'playbooks',
  'lead',
] as const;
type StepKey = (typeof STEPS)[number];

const STEP_TEXT: Record<StepKey, { title: string; description: string }> = {
  source: PROJECT_SETUP_COPY.source,
  runs: V.runs,
  harness: V.harness,
  agents: V.team,
  // ADR-0021: this step chooses the approval mode (the step keeps its key and test hook).
  allowlist: REVIEW_LOOP_COPY.wizard,
  context: PROJECT_SETUP_COPY.context,
  playbooks: V.playbooks,
  lead: V.lead,
};

/** Every step has a name and a mark: done steps get a check, the current one is marked. */
function Progress({ keys, current }: { keys: readonly StepKey[]; current: number }) {
  return (
    <nav aria-label={W.progressLabel} className="mb-6">
      <ol className="flex flex-wrap items-center gap-x-2 gap-y-3">
        {keys.map((key, i) => {
          const done = i < current;
          const active = i === current;
          return (
            <li
              key={key}
              aria-current={active ? 'step' : undefined}
              data-step-state={done ? 'done' : active ? 'current' : 'todo'}
              className="flex items-center gap-2"
            >
              <span
                aria-hidden="true"
                className={`flex size-6 shrink-0 items-center justify-center rounded-full text-caption font-semibold tabular-nums transition-colors duration-200 ${
                  done
                    ? 'bg-accent-fill text-accent-fill-ink'
                    : active
                      ? 'border border-accent bg-accent-soft text-accent shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-accent)_18%,transparent)]'
                      : 'border border-line-strong bg-panel text-dim'
                }`}
              >
                {done ? <CheckIcon size={13} strokeWidth={2.5} /> : i + 1}
              </span>
              <span className={active ? 'font-medium text-ink' : done ? 'text-ink' : 'text-dim'}>
                {V.steps[key]}
              </span>
              {i < keys.length - 1 ? (
                <span
                  aria-hidden="true"
                  className={`mx-1 hidden h-px w-4 sm:block xl:w-6 ${done ? 'bg-accent/60' : 'bg-line-strong'}`}
                />
              ) : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** The main button says what it does: add, create, save and continue, or finish. */
function nextLabel(
  key: StepKey,
  last: boolean,
  pending: boolean,
  sourceMode: SourceMode | null,
  reopen: boolean,
): string {
  const S = PROJECT_SETUP_COPY.source;
  if (key === 'source' && sourceMode !== null) {
    if (sourceMode === 'new') return pending ? S.creating : S.create;
    return pending ? SETUP_COPY.addProject.submitting : SETUP_COPY.addProject.submit;
  }
  if (pending) return W.saving;
  if (last) return reopen ? V.doneReopen : W.finish;
  return W.next;
}

/** The fields each saving step sends (the other fields keep what the project has). */
const AGENT_FIELDS = [
  'projectKey',
  'maxConcurrentHelpers',
  'maxDepth',
  'budget',
  'model',
  'editInOwnWorktree',
  'runHarnessChecks',
] as const satisfies readonly (keyof SetupDraft)[];

/** `#/projects/new`: add or create a project, then set it up step by step (ADR-0046 §13). */
export function NewProjectWizard() {
  return <SetupWizard projectId={null} />;
}

/**
 * The setup wizard. With no `projectId` it starts at the folder and creates the project; with one
 * (Settings → Setup guide) it starts at "Where it runs" for that project. Every step but the folder
 * can be skipped, and a skipped step changes nothing. A step that saves does so on its own, with
 * the routes that exist for that setting, so a half-finished wizard leaves a coherent project.
 */
export function SetupWizard({ projectId }: { projectId: string | null }) {
  const reopen = projectId !== null;
  const keys: readonly StepKey[] = reopen ? STEPS.slice(1) : STEPS;
  const [step, setStep] = useState(0);
  const [created, setCreated] = useState<ProjectDto | null>(null);
  const [createdFresh, setCreatedFresh] = useState(false);
  const [edits, setEdits] = useState<Partial<SetupDraft>>({});
  /** The owner's pick; until then the project keeps its mode (a new one starts in Auto edits). */
  const [mode, setMode] = useState<ApprovalMode | null>(null);
  const [provider, setProvider] = useState<ManagedProviderId | null>(null);
  const [team, setTeam] = useState<Team>(emptyTeam);
  /**
   * What the owner saved with Next (ADR-0046 §13: a skipped step keeps today's defaults). The
   * workflows are made from these and never from a pick that was only typed or chosen.
   */
  const [savedMode, setSavedMode] = useState<ApprovalMode | null>(null);
  const [savedTeam, setSavedTeam] = useState<Team>(emptyTeam);
  /** A new project's lead modes were saved at creation; else the Lead step saves them. */
  const [leadDefaultsSaved, setLeadDefaultsSaved] = useState(false);
  /** Why the save at creation was refused (kept, never dropped); the Lead step shows it. */
  const [leadDefaultsError, setLeadDefaultsError] = useState<ApiError | null>(null);
  /** The Skip on the Lead step already tried the save again. */
  const [leadSkipTried, setLeadSkipTried] = useState(false);
  const [leadDefaultsPending, setLeadDefaultsPending] = useState(false);
  const [errors, setErrors] = useState<SetupErrors>({});
  /** ADR-0025: the owner's branching strategy, if they open that section; saved with the team. */
  const [branchingEdit, setBranchingEdit] = useState<BranchingDraft | null>(null);

  const leadModes = useLeadModes();
  const source = useSourceStep((p) => {
    setCreated(p);
    setCreatedFresh(source.draft.mode === 'new');
    setStep(1);
    // ADR-0046 §13: a project the wizard makes gets the guided defaults when it is made, not when
    // the owner reaches the Lead step, so skipping that step (or leaving) keeps them. A refusal is
    // kept in `leadDefaultsError`: the Lead step shows it, and its Next and Skip save them again.
    void saveLeadDefaults(p.id);
  });

  /** Saves a new project's lead modes; a refusal is kept in state. True once they are saved. */
  async function saveLeadDefaults(projectId: string): Promise<boolean> {
    if (!leadModes.available) return true;
    setLeadDefaultsPending(true);
    try {
      await leadModes.save(projectId, NEW_PROJECT_LEAD_MODES);
      setLeadDefaultsSaved(true);
      setLeadDefaultsError(null);
      return true;
    } catch (e) {
      setLeadDefaultsError(toApiError(e));
      return false;
    } finally {
      setLeadDefaultsPending(false);
    }
  }

  const id = projectId ?? created?.id ?? null;
  const project = useApiQuery(reopen ? paths.project(projectId) : null, schemas.project);
  const setup = useApiQuery(id && projectSetupPaths.setup(id), projectSetupSchemas.setup);
  const harness = useApiQuery(id && projectSetupPaths.harness(id), projectSetupSchemas.harness);
  const candidates = useApiQuery(
    id && projectSetupPaths.contextCandidates(id),
    projectSetupSchemas.contextCandidates,
  );
  const invalidate = useMemo(() => isProjectSetupPath(id ?? ''), [id]);
  const save = useSetupAction(updateProjectSetup, invalidate);

  const saved: SetupDraft | null = setup.data === undefined ? null : draftFromSetup(setup.data);
  // Until the owner picks files, CLAUDE.md and other suggested files are pre-selected.
  const draft: SetupDraft | null =
    saved === null
      ? null
      : {
          ...saved,
          ...(candidates.data === undefined
            ? {}
            : { contextFiles: initialContextFiles(saved.contextFiles, candidates.data) }),
          ...edits,
        };

  const change = (patch: Partial<SetupDraft>) => {
    setEdits((e) => ({ ...e, ...patch }));
  };
  const changeRole = (role: TeamRole, next: RoleChoice) => {
    setTeam((t) => ({ ...t, [role]: next }));
  };

  const savedApprovalMode = setup.data?.approvals?.mode ?? DEFAULT_APPROVAL_MODE;
  const approvalMode = mode ?? savedApprovalMode;
  const savedProvider = effectiveProvider(undefined, setup.data?.provider);
  const defaultProvider = provider ?? savedProvider;
  const savedBranching = draftFromStrategy(setup.data?.branching);
  const branching = branchingEdit ?? savedBranching;
  const branchErrors = validateBranching(branching);

  const playbooks = usePlaybooksStep({
    projectId: id,
    projectMode: savedMode ?? savedApprovalMode,
    team: savedTeam,
  });
  const lead = useLeadStep({
    projectId: id,
    isNew: !reopen,
    needsDefaults: !reopen && !leadDefaultsSaved,
    defaultsError: leadDefaultsError,
  });

  const key = keys[step] ?? 'source';
  const last = step === keys.length - 1;
  const pending =
    source.pending || save.pending || playbooks.pending || lead.pending || leadDefaultsPending;

  /** One step's setup change: the saved values, this step's edits, and what only it sends. */
  const saveStep = async (
    fields: readonly (keyof SetupDraft)[],
    extra: Record<string, unknown>,
  ): Promise<boolean> => {
    if (saved === null || draft === null || id === null) return false;
    const overlay: Partial<SetupDraft> = {};
    for (const f of fields) Object.assign(overlay, { [f]: draft[f] });
    // The file limits are the context step's to check; the other steps send the saved files as
    // they are, which the server accepted.
    const r = draftToRequest(
      { ...saved, ...overlay },
      fields.includes('contextFiles') ? candidates.data : undefined,
    );
    if (!r.ok) {
      setErrors(r.errors);
      return false;
    }
    setErrors({});
    // Without the legacy allowlist (the server keeps that in step with the mode).
    const { allowlist: _legacy, ...request } = r.request;
    return (await save.run(id, { ...request, ...extra })) !== null;
  };

  const finish = () => {
    if (id === null) return;
    navigate(reopen ? href.projectPage(id, 'settings') : href.board(id));
  };
  const advance = () => {
    if (last) finish();
    else setStep(step + 1);
  };
  /** Skip: nothing is saved, and what was typed on this step is dropped (back to what is saved). */
  const skipStep = () => {
    switch (key) {
      case 'lead':
        // A new project that is still strict because the save at creation was refused: try once
        // more. If that fails the owner sees why; a second Skip then leaves knowingly.
        if (leadModes.available && !reopen && id !== null && !leadDefaultsSaved && !leadSkipTried) {
          setLeadSkipTried(true);
          void saveLeadDefaults(id).then((ok) => {
            if (ok) advance();
          });
          return;
        }
        break;
      case 'agents':
        setTeam(savedTeam);
        setProvider(null);
        setBranchingEdit(null);
        setEdits((e) => {
          const rest: Partial<SetupDraft> = { ...e };
          for (const f of AGENT_FIELDS) delete rest[f];
          return rest;
        });
        setErrors({});
        break;
      case 'allowlist':
        setMode(savedMode);
        break;
      case 'context':
        setEdits((e) => {
          const { contextFiles: _dropped, ...rest } = e;
          return rest;
        });
        setErrors({});
        break;
      default:
        break;
    }
    advance();
  };

  const next = async () => {
    if (key === 'source') {
      if (created !== null) setStep(1);
      else await source.submit();
      return;
    }
    if (id === null) return;
    switch (key) {
      case 'runs':
      case 'harness':
        // Nothing to save here: the VM card and the harness ticket act on their own.
        advance();
        return;
      case 'agents': {
        const e = draft === null ? {} : validateAgentFields(draft);
        setErrors(e);
        if (Object.keys(e).length > 0 || hasBranchingErrors(branchErrors)) return;
        // Sent only when the owner changed it: absent keeps what the project has.
        const b = draftToStrategy(branching);
        const branchingChange =
          b.ok && !sameBranching(branching, savedBranching) ? { branching: b.branching } : {};
        const providerChange =
          provider !== null && provider !== savedProvider
            ? { provider: provider === 'claude-code' ? null : provider }
            : {};
        if (await saveStep(AGENT_FIELDS, { ...branchingChange, ...providerChange })) {
          setSavedTeam(team);
          advance();
        }
        return;
      }
      case 'allowlist':
        if (
          await saveStep([], {
            approvals: {
              mode: approvalMode,
              commands: [...(setup.data?.approvals?.commands ?? [])],
            },
          })
        ) {
          setSavedMode(approvalMode);
          advance();
        }
        return;
      case 'context':
        if (await saveStep(['contextFiles'], {})) advance();
        return;
      case 'playbooks':
        if (await playbooks.run()) advance();
        return;
      case 'lead':
        if (await lead.run()) advance();
        return;
    }
  };

  let body: ReactNode;
  if (key === 'source') {
    body =
      created === null ? (
        <SourceStep state={source} />
      ) : (
        <SourceDone project={created} created={createdFresh} />
      );
  } else if (id === null) {
    body = null;
  } else if (key === 'runs') {
    body = <ProjectVmCard projectId={id} />;
  } else if (key === 'harness') {
    body = (
      <QueryView query={harness}>
        {(h) => (
          <div className="flex flex-col gap-5">
            <HarnessStatusView harness={h} />
            <HarnessCheckList harness={h} />
            {h.state !== 'ready' ? (
              <HarnessTicketAction projectId={id} prominent={h.state === 'none'} />
            ) : null}
          </div>
        )}
      </QueryView>
    );
  } else if (key === 'playbooks') {
    body = playbooks.view;
  } else if (key === 'lead') {
    body = lead.view;
  } else if (draft === null) {
    body = <QueryView query={setup}>{() => null}</QueryView>;
  } else if (key === 'agents') {
    body = (
      <div className="flex flex-col gap-8">
        <AgentFields draft={draft} errors={errors} onChange={change} />
        <ProviderSelect value={defaultProvider} onChange={setProvider} />
        <TeamRoles team={team} defaultProvider={defaultProvider} onChange={changeRole} />
        <Details
          summary={BRANCHING_COPY.wizardSummary}
          testId="wizard-branching"
          defaultOpen={branching.choice !== 'none'}
        >
          <BranchingFields
            draft={branching}
            errors={branchErrors}
            onChange={setBranchingEdit}
            projectKey={draft.projectKey}
          />
        </Details>
      </div>
    );
  } else if (key === 'allowlist') {
    body = (
      <div className="flex flex-col gap-4" data-testid="wizard-approvals">
        <ApprovalModeChoice value={approvalMode} onChange={setMode} columns={2} />
        <ModeWarning mode={approvalMode} />
        {approvalMode === 'auto' ? (
          <p className="text-caption text-dim">{REVIEW_LOOP_COPY.wizard.autoCommands}</p>
        ) : null}
      </div>
    );
  } else {
    body = (
      <ContextPicker draft={draft} errors={errors} onChange={change} candidates={candidates} />
    );
  }

  const text = STEP_TEXT[key];
  const skipNote =
    key === 'runs'
      ? V.runs.skipNote
      : key === 'playbooks'
        ? V.playbooks.skipNote
        : key === 'lead'
          ? V.lead.skipNote
          : V.skipNote;
  const title = reopen ? V.reopenTitle : W.title;
  const name = reopen ? project.data?.name : undefined;
  return (
    <div className="max-w-4xl">
      <PageHeader
        eyebrow={
          reopen ? (
            <a href={href.projectPage(projectId, 'settings')}>← {V.toSettings}</a>
          ) : (
            <a href={href.projects()}>← {W.toProjects}</a>
          )
        }
        title={name === undefined ? title : `${title}: ${name}`}
        description={reopen ? V.reopenDescription : W.description}
      />
      <Progress keys={keys} current={step} />
      <form
        noValidate
        aria-label={title}
        onSubmit={(e) => {
          e.preventDefault();
          void next();
        }}
      >
        <Card
          title={text.title}
          description={text.description}
          actions={
            <span className="text-caption text-dim tabular-nums">
              {W.stepOf(step + 1, keys.length)}
            </span>
          }
          testId={`wizard-step-${key}`}
        >
          <div className="flex flex-col gap-6">
            {body}
            <ActionError error={save.error} message={W.saveFailed} />
            <div className="-mx-5 -mb-5 flex flex-wrap items-center gap-2 rounded-b-card border-t border-line bg-sunken/40 px-5 py-3">
              {step > 0 ? (
                <Button onClick={() => setStep(step - 1)} disabled={pending}>
                  {W.back}
                </Button>
              ) : null}
              {key !== 'source' ? (
                <span className="ml-auto flex items-center gap-3">
                  <span className="hidden text-caption text-dim sm:inline">{skipNote}</span>
                  <Button variant="quiet" onClick={skipStep} disabled={pending}>
                    {V.skip}
                  </Button>
                </span>
              ) : null}
              <Button
                type="submit"
                variant="primary"
                className={key === 'source' ? 'ml-auto' : ''}
                disabled={
                  pending ||
                  (key !== 'source' &&
                    (key === 'agents' || key === 'allowlist' || key === 'context') &&
                    draft === null)
                }
              >
                {nextLabel(key, last, pending, created === null ? source.draft.mode : null, reopen)}
              </Button>
            </div>
          </div>
        </Card>
      </form>
    </div>
  );
}
