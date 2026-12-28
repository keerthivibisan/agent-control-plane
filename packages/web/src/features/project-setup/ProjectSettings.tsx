import {
  MANAGED_PROVIDERS,
  approvalsOf,
  type LeadAutonomy,
  type ManagedProviderId,
} from '@acp/core';
import type { ContextCandidateDto, ProjectAgentSetupDto, ProjectDto } from '@acp/core/api';
import { useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { Button, ButtonLink } from '../../components/Button';
import { Card } from '../../components/Card';
import { AutomationCard } from './AutomationCard';
import { ProjectVmCard } from './ProjectVmCard';
import { AlertIcon, CheckIcon, HarnessIcon, WorkflowIcon } from '../../components/icons';
import { ApprovalsIcon } from '../review-loop/icons';
import { BranchesCard } from '../branching/Branches';
import { BranchingFields } from '../branching/BranchingFields';
import { CodeHostCard, useCodeHost } from '../branching/CodeHostCard';
import {
  draftFromStrategy,
  draftToStrategy,
  hasBranchingErrors,
  sameBranching,
  validateBranching,
} from '../branching/strategy-form';
import { Select, hintClass, labelClass } from '../../components/Input';
import { PageHeader } from '../../components/PageHeader';
import { QueryView } from '../../components/QueryView';
import { ThemeChoice } from '../../components/ThemeSwitch';
import {
  isProjectSetupPath,
  paths,
  projectSetupPaths,
  projectSetupSchemas,
  isProjectQueryPath,
  schemas,
  updateProject,
  updateProjectSetup,
} from '../../lib/api';
import {
  BRANCHING_COPY,
  LEAD_AUTONOMY_COPY,
  PROJECT_SETUP_COPY,
  PROVIDER_COPY,
  REVIEW_LOOP_COPY,
  SHELL_COPY,
  WORKFLOW_GRAPH_COPY,
} from '../../lib/copy';
import { MODEL_SUGGESTIONS, effectiveProvider } from '../../lib/providers';
import { useApiQuery } from '../../lib/query';
import type { QueryState } from '../../lib/query-store';
import { href } from '../../lib/router';
import { ActionError } from '../control/bits';
import { useSetupAction } from './actions';
import { ChoiceCards, TextField } from './fields';
import { isMissingFolder, MissingFolderNotice } from './MissingFolderNotice';
import { ContextPicker } from './SetupSections';
import { RemoveProjectButton } from './RemoveProject';
import { draftFromSetup, draftToRequest, type SetupDraft, type SetupErrors } from './setup-form';

const C = PROJECT_SETUP_COPY;
const S = PROJECT_SETUP_COPY.settings;

/**
 * What Settings edits (docs/history/redesign/README.md §4.7): the board key, the project's default
 * model and the context files. Agent limits and the allowlist moved to the Workflow page.
 */
type SettingsDraft = Pick<SetupDraft, 'projectKey' | 'model' | 'contextFiles'>;

function pickDraft(setup: ProjectAgentSetupDto): SettingsDraft {
  const { projectKey, model, contextFiles } = draftFromSetup(setup);
  return { projectKey, model, contextFiles };
}

function sameSettings(a: SettingsDraft, b: SettingsDraft): boolean {
  return (
    a.projectKey === b.projectKey &&
    a.model === b.model &&
    a.contextFiles.length === b.contextFiles.length &&
    a.contextFiles.every((f, i) => f === b.contextFiles[i])
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className={labelClass}>{label}</dt>
      <dd className="min-w-0 break-words text-dim">{children}</dd>
    </div>
  );
}

/** The project's default provider (ADR-0031): Claude Code or Codex. */
function ProviderSelect({
  value,
  onChange,
}: {
  value: ManagedProviderId;
  onChange: (next: ManagedProviderId) => void;
}) {
  const id = useId();
  const V = PROVIDER_COPY;
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="settings-provider">
      <label htmlFor={id} className={labelClass}>
        {V.settings.label}
      </label>
      <Select
        id={id}
        value={value}
        onChange={(e) => {
          const next = MANAGED_PROVIDERS.find((x) => x === e.target.value);
          if (next !== undefined) onChange(next);
        }}
        aria-describedby={`${id}-hint`}
        className="max-w-xs"
      >
        {MANAGED_PROVIDERS.map((x) => (
          <option key={x} value={x}>
            {V.name[x]}
          </option>
        ))}
      </Select>
      <span id={`${id}-hint`} className={hintClass}>
        {V.settings.hint}
      </span>
    </div>
  );
}

/**
 * The Folder fact, editable: a new absolute path and Save (PATCH /api/projects/:id). It is not a
 * form of its own because it sits inside the settings form, so its Save is a plain button.
 */
function FolderEditor({ project }: { project: ProjectDto }) {
  const [value, setValue] = useState(project.rootPath);
  const [problem, setProblem] = useState<string | undefined>();
  const [justSaved, setJustSaved] = useState(false);
  const save = useSetupAction(updateProject, isProjectQueryPath);
  const trimmed = value.trim();
  const changed = trimmed !== project.rootPath;

  const submit = async () => {
    if (trimmed === '') return setProblem(S.project.folderPathMissing);
    if (!trimmed.startsWith('/')) return setProblem(S.project.folderNotAbsolute);
    setProblem(undefined);
    if ((await save.run(project.id, { rootPath: trimmed })) !== null) {
      // Show the path as stored (trimmed). The editor is not re-keyed on the saved path: that
      // would remount it as the project refetches and wipe "Folder updated." a moment later.
      setValue(trimmed);
      setJustSaved(true);
    }
  };

  const refusal = save.error;
  const message =
    problem ??
    (refusal !== null && refusal.kind === 'http' && refusal.code !== null
      ? S.project.folderErrors[refusal.code]
      : undefined);

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="settings-folder">
      <TextField
        label={S.project.folder}
        hint={S.project.folderHint}
        error={message}
        value={value}
        onChange={(v) => {
          setJustSaved(false);
          setValue(v);
        }}
        placeholder={S.project.folderPlaceholder}
        mono
        action={
          <Button
            type="button"
            className="shrink-0"
            disabled={!changed || save.pending}
            onClick={() => void submit()}
          >
            {save.pending ? S.project.folderSaving : S.project.folderSave}
          </Button>
        }
      />
      {message === undefined ? (
        <ActionError error={save.error} message={S.project.folderFailed} />
      ) : null}
      {justSaved && !changed ? (
        <span role="status" className="inline-flex items-center gap-1.5 text-success">
          <CheckIcon size={16} />
          {S.project.folderSaved}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The project and context cards in one form. The PUT body is the setup as saved now with only
 * these fields changed, so a limit saved on the Workflow page meanwhile is never overwritten.
 */
function SettingsForm({
  project,
  setup,
  candidates,
}: {
  project: ProjectDto;
  setup: ProjectAgentSetupDto;
  candidates: QueryState<ContextCandidateDto[]>;
}) {
  const saved = useMemo(() => pickDraft(setup), [setup]);
  const [draft, setDraft] = useState<SettingsDraft>(saved);
  const [errors, setErrors] = useState<SetupErrors>({});
  const [justSaved, setJustSaved] = useState(false);
  const invalidate = useMemo(() => isProjectSetupPath(project.id), [project.id]);
  const save = useSetupAction(updateProjectSetup, invalidate);
  // ADR-0025: the branching strategy, saved with the rest; GitHub's default branch (when the code
  // host could tell) is where the presets start.
  const host = useCodeHost(project.id);
  const savedBranching = useMemo(() => draftFromStrategy(setup.branching), [setup]);
  const [branching, setBranching] = useState(savedBranching);
  const branchErrors = validateBranching(branching);
  const branchingChanged = !sameBranching(branching, savedBranching);
  // ADR-0031: Claude Code when the setup names none. Choosing Claude Code again saves null, which
  // clears the stored choice (the same as none).
  const savedProvider = effectiveProvider(undefined, setup.provider);
  const [provider, setProvider] = useState<ManagedProviderId>(savedProvider);
  const providerChanged = provider !== savedProvider;
  // ADR-0046 §3: strict when the setup names none. Choosing strict again saves null.
  const savedAutonomy: LeadAutonomy = setup.leadAutonomy ?? 'strict';
  const [autonomy, setAutonomy] = useState<LeadAutonomy>(savedAutonomy);
  const autonomyChanged = autonomy !== savedAutonomy;
  const dirty =
    !sameSettings(draft, saved) || branchingChanged || providerChanged || autonomyChanged;

  const change = (patch: Partial<SetupDraft>) => {
    setJustSaved(false);
    setDraft((d) => ({ ...d, ...patch }));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const r = draftToRequest({ ...draftFromSetup(setup), ...draft }, candidates.data);
    const b = draftToStrategy(branching);
    if (!r.ok) {
      setErrors(r.errors);
      return;
    }
    setErrors({});
    if (!b.ok) return;
    // Absent keeps the stored strategy; `null` removes it (None).
    const withBranching = branchingChanged ? { ...r.request, branching: b.branching } : r.request;
    // Absent keeps the stored provider; `null` removes it (Claude Code).
    const withProvider = providerChanged
      ? { ...withBranching, provider: provider === 'claude-code' ? null : provider }
      : withBranching;
    // Absent keeps the stored mode; `null` sets it back to strict.
    const request = autonomyChanged
      ? { ...withProvider, leadAutonomy: autonomy === 'strict' ? null : autonomy }
      : withProvider;
    if ((await save.run(project.id, request)) !== null) setJustSaved(true);
  };

  return (
    <form
      noValidate
      aria-label={S.formLabel}
      onSubmit={(e) => void submit(e)}
      className="flex flex-col gap-6"
    >
      <Card title={S.project.title} description={S.project.description} testId="settings-project">
        <div className="flex flex-col gap-6">
          <dl className="grid gap-6">
            <Fact label={S.project.name}>{project.name}</Fact>
          </dl>
          <FolderEditor project={project} />
          <div className="grid gap-6 sm:grid-cols-2">
            <TextField
              label={S.project.boardKey}
              hint={S.project.boardKeyHint}
              error={errors.projectKey}
              value={draft.projectKey}
              onChange={(v) => change({ projectKey: v.toUpperCase() })}
              placeholder="WEB"
              mono
              inputClassName="max-w-32 uppercase"
            />
            <TextField
              label={S.project.model}
              hint={S.project.modelHint}
              error={errors.model}
              value={draft.model}
              onChange={(v) => change({ model: v })}
              placeholder={
                provider === 'claude-code'
                  ? C.agents.modelPlaceholder
                  : WORKFLOW_GRAPH_COPY.panel.modelDefaultOf(PROVIDER_COPY.name[provider])
              }
              mono
              suggestions={{
                label: PROVIDER_COPY.suggestions(PROVIDER_COPY.name[provider]),
                values: MODEL_SUGGESTIONS[provider],
              }}
            />
            <ProviderSelect
              value={provider}
              onChange={(next) => {
                setJustSaved(false);
                setProvider(next);
              }}
            />
          </div>
        </div>
      </Card>
      <Card title={C.context.title} description={C.context.description} testId="settings-context">
        <ContextPicker
          draft={{ ...draftFromSetup(setup), ...draft }}
          errors={errors}
          onChange={change}
          candidates={candidates}
        />
      </Card>
      <Card
        title={LEAD_AUTONOMY_COPY.card.title}
        tip={LEAD_AUTONOMY_COPY.card.tip}
        description={LEAD_AUTONOMY_COPY.card.description}
        testId="settings-autonomy"
      >
        <ChoiceCards
          legend={LEAD_AUTONOMY_COPY.legend}
          name="lead-autonomy"
          value={autonomy}
          options={LEAD_AUTONOMY_COPY.options}
          columns={3}
          hint={LEAD_AUTONOMY_COPY.needsLead}
          onChange={(next) => {
            setJustSaved(false);
            setAutonomy(next);
          }}
        />
      </Card>
      <Card
        title={BRANCHING_COPY.card.title}
        tip={BRANCHING_COPY.card.tip}
        description={BRANCHING_COPY.card.description}
        testId="settings-branching"
      >
        <BranchingFields
          draft={branching}
          errors={branchErrors}
          onChange={(next) => {
            setJustSaved(false);
            setBranching(next);
          }}
          projectKey={draft.projectKey}
          defaultBranch={host.data?.defaultBranch ?? undefined}
          projectId={project.id}
        />
      </Card>
      <ActionError error={save.error} message={S.saveFailed} />
      <div className="flex flex-wrap items-center gap-3" data-testid="settings-save">
        <Button
          type="submit"
          variant="primary"
          disabled={!dirty || save.pending || hasBranchingErrors(branchErrors)}
        >
          {save.pending ? S.saving : S.save}
        </Button>
        {dirty ? (
          <>
            <Button
              variant="quiet"
              onClick={() => {
                setDraft(saved);
                setBranching(savedBranching);
                setProvider(savedProvider);
                setAutonomy(savedAutonomy);
                setErrors({});
              }}
              disabled={save.pending}
            >
              {S.reset}
            </Button>
            <span className="text-caption text-dim">{S.unsaved}</span>
          </>
        ) : justSaved ? (
          <span role="status" className="inline-flex items-center gap-1.5 text-success">
            <CheckIcon size={16} />
            {S.saved}
          </span>
        ) : null}
      </div>
    </form>
  );
}

/** One line that says where a setting lives now, with a link there. */
function MovedRow({
  icon,
  text,
  link,
  to,
  testId,
}: {
  icon: ReactNode;
  text: string;
  link: string;
  to: string;
  testId: string;
}) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3" data-testid={testId}>
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-control border border-line bg-sunken text-dim"
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">{text}</span>
      <ButtonLink href={to} size="sm">
        {link}
      </ButtonLink>
    </li>
  );
}

/**
 * The project's approvals in one line (ADR-0021), read-only: they are edited on the Workflow page,
 * with the helper limits.
 */
function approvalsSummary(setup: ProjectAgentSetupDto): string {
  const A = REVIEW_LOOP_COPY.approvals;
  const { mode, commands } = approvalsOf(setup);
  const text = A.summary(REVIEW_LOOP_COPY.modes.word[mode]);
  return mode === 'auto' ? `${text} ${A.summaryCommands(commands.length)}` : text;
}

function SettingsBody({ project }: { project: ProjectDto }) {
  const id = project.id;
  const setup = useApiQuery(projectSetupPaths.setup(id), projectSetupSchemas.setup);
  const candidates = useApiQuery(
    projectSetupPaths.contextCandidates(id),
    projectSetupSchemas.contextCandidates,
  );
  const missing = isMissingFolder(setup.error);
  return (
    <div className="max-w-4xl">
      <PageHeader title={S.title} tip={S.tip} description={S.description} />
      <div className="flex flex-col gap-6">
        {missing ? (
          // Without a folder the setup can't be read; keep the folder editable so it can be fixed.
          <>
            <MissingFolderNotice error={setup.error ?? candidates.error} />
            <Card
              title={S.project.title}
              description={S.project.description}
              testId="settings-project"
            >
              <FolderEditor project={project} />
            </Card>
          </>
        ) : (
          <QueryView query={setup}>
            {(s) => (
              <>
                <MissingFolderNotice error={candidates.error} />
                <SettingsForm project={project} setup={s} candidates={candidates} />
              </>
            )}
          </QueryView>
        )}
        {setup.data !== undefined ? <AutomationCard projectId={id} setup={setup.data} /> : null}
        <ProjectVmCard projectId={id} />
        <CodeHostCard projectId={id} />
        <BranchesCard projectId={id} />
        <Card title={S.elsewhere.title} testId="settings-elsewhere">
          <ul className="-my-3 flex flex-col divide-y divide-line">
            <MovedRow
              icon={<WorkflowIcon size={16} />}
              text={S.elsewhere.workflow}
              link={S.elsewhere.workflowLink}
              to={href.projectPage(id, 'workflow')}
              testId="settings-workflow-link"
            />
            {setup.data !== undefined ? (
              <MovedRow
                icon={<ApprovalsIcon size={16} />}
                text={approvalsSummary(setup.data)}
                link={REVIEW_LOOP_COPY.approvals.summaryLink}
                to={href.projectPage(id, 'workflow')}
                testId="settings-approvals"
              />
            ) : null}
            <MovedRow
              icon={<HarnessIcon size={16} />}
              text={S.elsewhere.harness}
              link={S.elsewhere.harnessLink}
              to={href.projectPage(id, 'harness')}
              testId="settings-harness-link"
            />
          </ul>
        </Card>
        <Card
          title={SHELL_COPY.theme.settingsTitle}
          description={SHELL_COPY.theme.settingsText}
          testId="settings-appearance"
        >
          <ThemeChoice />
        </Card>
        <Card title={S.danger} testId="settings-danger" className="border-danger/30">
          <p className="flex items-start gap-2.5 rounded-control border border-danger/20 bg-danger-soft/50 px-3 py-2.5 text-dim">
            <AlertIcon size={16} className="mt-0.5 shrink-0 text-danger" />
            <span>{S.dangerText}</span>
          </p>
          <div className="mt-3">
            <RemoveProjectButton project={project} />
          </div>
        </Card>
      </div>
    </div>
  );
}

/**
 * `#/p/:projectId/settings` (docs/history/redesign/README.md §4.7): the project's name and folder,
 * its board key and default model, the context files, links to where limits and checks live now,
 * and the danger zone.
 */
export function ProjectSettings({ id }: { id: string }) {
  const project = useApiQuery(paths.project(id), schemas.project);
  return <QueryView query={project}>{(p) => <SettingsBody project={p} />}</QueryView>;
}
