import { approvalsOf, type WorkflowGraphV3 } from '@acp/core';
import type { WorkflowGraphDto } from '@acp/core/api';
import { useCallback, useEffect, useMemo, useReducer, useState, type ReactNode } from 'react';
import { Button } from '../../components/Button';
import { Details } from '../../components/Details';
import { ErrorNotice } from '../../components/ErrorNotice';
import { AlertIcon, CheckIcon } from '../../components/icons';
import { InfoTip } from '../../components/InfoTip';
import { PageHeader } from '../../components/PageHeader';
import { QueryView } from '../../components/QueryView';
import {
  isWorkflowOrPlaybookPath,
  playbookPaths,
  playbookSchemas,
  projectSetupPaths,
  projectSetupSchemas,
  workflowGraphPaths,
  workflowGraphSchemas,
  workflowPaths,
  workflowSchemas,
  type ApiError,
} from '../../lib/api';
import { PLAYBOOKS_COPY, WORKFLOW_COPY, WORKFLOW_GRAPH_COPY } from '../../lib/copy';
import { useApiQuery, useQueryStore } from '../../lib/query';
import { harnessForValidation } from './check-blocks';
import { refusalMessage } from './draft';
import { finishIssues, finishView, isHiddenByFinish } from './finish';
import { EDITOR_COPY } from './editor/copy';
import { EdgePanel } from './editor/EdgePanel';
import { Playbook, type StepFocus } from './editor/Playbook';
import type { BlockContext } from './editor/flow';
import { GraphEditor, type FocusRequest } from './editor/GraphEditor';
import { editorIssues, hasErrors } from './editor/issues';
import { IssueCounter, IssuesList, type EditorIssue } from './editor/IssuesList';
import { NodePanel, type NodePanelContext } from './editor/NodePanel';
import { saveWorkflowGraph } from './editor/save';
import { historyReducer, initialHistoryState } from './editor/history';
import { sameGraph, type Selection } from './editor/state';
import { TemplatePicker } from './editor/TemplatePicker';
import { useUnsavedGuard } from './editor/useUnsavedGuard';
import { PlaybookList } from './PlaybookList';
import { ProjectDefaults } from './ProjectDefaults';

const G = WORKFLOW_GRAPH_COPY;
const S = WORKFLOW_GRAPH_COPY.save;
const H = EDITOR_COPY.header;

/** The last save the server refused: its error, and its issues for the graph that was sent. */
interface Refused {
  error: ApiError;
  graph: WorkflowGraphV3;
  issues: EditorIssue[] | null;
}

/**
 * How far below the top bar a sticky header sits: under the demo banner too, when there is one
 * (the shell's banner is sticky under the top bar; real projects have none). Measured, because the
 * banner's height follows its text; re-measured on scroll and resize, which is cheap and enough.
 */
function useBannerOffset(): number {
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    const measure = () => {
      const banner = document.querySelector('[data-testid="demo-banner"]');
      setOffset(banner === null ? 0 : Math.round(banner.getBoundingClientRect().height));
    };
    measure();
    window.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, []);
  return offset;
}

/**
 * The page's header, GitHub-like and sticky under the top bar: the title, its one line and ⓘ, and
 * on the right the problems count, Templates and Save / Discard, so saving is always in reach.
 */
function EditorHeader({
  actions,
  status,
  heading,
}: {
  actions: ReactNode;
  status: ReactNode;
  /** With playbooks the page's own title is above the list; this is the playbook being edited. */
  heading?: string | undefined;
}) {
  const offset = useBannerOffset();
  const Heading = heading === undefined ? 'h1' : 'h2';
  return (
    <header
      className="sticky z-10 -mt-2 flex flex-col gap-3 border-b border-line bg-canvas pt-2 pb-4 sm:flex-row sm:flex-wrap sm:items-end sm:gap-x-6"
      style={{ top: `calc(var(--spacing-topbar) + ${offset}px)` }}
      data-testid="workflow-header"
    >
      <div className="min-w-0 sm:flex-[1_1_18rem]">
        <Heading
          className={`flex items-center gap-2 font-semibold break-words ${
            heading === undefined ? 'text-page' : 'text-title'
          }`}
        >
          <span className="min-w-0">{heading ?? WORKFLOW_COPY.title}</span>
          <InfoTip tip={G.tip} label={heading ?? WORKFLOW_COPY.title} />
        </Heading>
        <p className="mt-1 max-w-3xl text-dim">{G.description}</p>
      </div>
      <div className="flex flex-col items-start gap-1.5 sm:items-end">
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
        {status}
      </div>
    </header>
  );
}

/**
 * The editor (v0.3.0 D-C): a sticky header with Save; the canvas box (Add block, the legend, How
 * this works, zoom) and beside it the selected block's or link's settings, or the problems list
 * when nothing is selected; the project defaults below. The graph being edited is a reducer over
 * the saved graph, and the problems are checked live with core's validator. Like the settings
 * page, the editor starts from the saved graph, and after a save the refetched graph equals it,
 * so "Unsaved changes" clears without resetting the canvas.
 */
function WorkflowEditor({
  projectId,
  dto,
  playbook,
  onDirtyChange,
  firstSave,
  onFirstSave,
  heading,
}: {
  projectId: string;
  dto: WorkflowGraphDto;
  /** The playbook being edited (ADR-0046); absent: the project's workflow as before playbooks. */
  playbook?: { id: string; name: string };
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * The graph was just saved as the project's first playbook: this editor replaced the one that
   * saved it, so it starts with "Saved" showing, as the saving editor would have.
   */
  firstSave?: boolean;
  /** The project's first playbook was made by this save (an editor with no playbook). */
  onFirstSave?: () => void;
  /**
   * The header's heading when there is no playbook yet but the page has its own title above (the
   * playbook list): the editor's heading is then a second-level one, never a second page title.
   */
  heading?: string;
}) {
  const store = useQueryStore();
  // The editor and the server both work on version 3 (ADR-0037).
  const saved = dto.graph;
  const [state, dispatch] = useReducer(historyReducer, saved, initialHistoryState);
  const [templates, setTemplates] = useState(false);
  const [focus, setFocus] = useState<FocusRequest | null>(null);
  const [pending, setPending] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  /** The graph the last save stored, until the refetch brings it back as `dto.graph`. */
  const [stored, setStored] = useState<WorkflowGraphV3 | null>(firstSave === true ? saved : null);
  const agentFiles = useApiQuery(workflowPaths.agents(projectId), workflowSchemas.agents).data;
  // The harness's checks, for the Checks blocks' picks (ADR-0027); unknown while it loads.
  const harness = useApiQuery(
    projectSetupPaths.harness(projectId),
    projectSetupSchemas.harness,
  ).data;
  const harnessFile = useMemo(() => harnessForValidation(harness), [harness]);

  const graph = state.graph;
  // Undo and redo (v0.3.1 P-C): the toolbar's buttons follow the stacks.
  const history = useMemo(
    () => ({ canUndo: state.past.length > 0, canRedo: state.future.length > 0 }),
    [state.past.length, state.future.length],
  );
  const projectMode = approvalsOf(dto.setup).mode;
  const projectProvider = dto.setup.provider ?? null;
  const helperLimit = dto.setup.maxConcurrentHelpers;
  // CX-4: the agent files whose tools list narrows the agent, so a Codex block using one is flagged
  // (`codex-agent-tools`) before the save, as the server does; unknown while the list loads.
  const toolNarrowingAgents = useMemo(
    () => agentFiles?.filter((f) => f.tools !== null).map((f) => f.name),
    [agentFiles],
  );
  const issues = useMemo(
    () =>
      editorIssues(graph, {
        skills: dto.skills,
        agents: dto.agents,
        maxConcurrentHelpers: helperLimit,
        projectMode,
        ...(projectProvider !== null ? { projectProvider } : {}),
        ...(toolNarrowingAgents !== undefined ? { toolNarrowingAgents } : {}),
        ...(harnessFile !== undefined ? { harness: harnessFile } : {}),
      }),
    [
      graph,
      dto.skills,
      dto.agents,
      helperLimit,
      projectMode,
      projectProvider,
      toolNarrowingAgents,
      harnessFile,
    ],
  );
  // As drawn: the Finish block stands for the end steps, and owns their problems (ADR-0028 §3).
  const view = useMemo(() => finishView(graph), [graph]);
  const shownIssues = useMemo(() => finishIssues(issues, graph, view), [issues, graph, view]);
  const blocked = hasErrors(issues);
  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.length - errorCount;
  const dirty = !sameGraph(graph, saved) && !(stored !== null && sameGraph(graph, stored));
  useUnsavedGuard(dirty, S.leave);
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const agentModels = useMemo(
    () =>
      agentFiles === undefined ? undefined : new Map(agentFiles.map((f) => [f.name, f.model])),
    [agentFiles],
  );
  const context: BlockContext & NodePanelContext = useMemo(
    () => ({
      projectId,
      skills: dto.skills,
      agents: dto.agents,
      agentModels,
      projectModel: dto.setup.model,
      projectProvider,
      projectMode,
      helperLimit,
      harness,
      target: dto.setup.branching?.defaultTargetBranch ?? null,
    }),
    [
      projectId,
      dto.skills,
      dto.agents,
      agentModels,
      dto.setup.model,
      projectProvider,
      projectMode,
      helperLimit,
      harness,
      dto.setup.branching?.defaultTargetBranch,
    ],
  );

  // ADR-0040: the blocks and links a selected playbook step lights on the canvas.
  const [stepFocus, setStepFocus] = useState<StepFocus | null>(null);
  const focusOn = useCallback((selection: NonNullable<Selection>) => {
    dispatch({ type: 'select', selection });
    setFocus((f) => ({ selection, nonce: (f?.nonce ?? 0) + 1 }));
  }, []);

  const save = async () => {
    if (blocked || pending) return;
    setPending(true);
    setRefused(null);
    const sent = graph;
    const result = await saveWorkflowGraph(store.client, projectId, sent, playbook?.id);
    setPending(false);
    if (result.ok) {
      setStored(sent);
      if (playbook === undefined) onFirstSave?.();
    } else {
      setRefused({ error: result.error, graph: sent, issues: result.issues });
      // The server's own issues are in the problems list: show it.
      if (result.issues !== null && result.issues.length > 0) {
        dispatch({ type: 'select', selection: null });
      }
    }
    // The default playbook answers the workflow-graph route too: both are stale after a save.
    store.invalidate(isWorkflowOrPlaybookPath(projectId));
  };

  const selection = state.selection;
  // A hidden end step's settings are the Finish block's; a link is shown as drawn.
  const nodeId =
    selection?.kind === 'node' &&
    view.finish !== null &&
    isHiddenByFinish(view.finish, selection.id)
      ? view.finish.ownerMerge
      : selection?.kind === 'node'
        ? selection.id
        : undefined;
  const node = nodeId === undefined ? undefined : graph.nodes.find((n) => n.id === nodeId);
  const edge =
    selection?.kind === 'edge' ? view.graph.edges.find((e) => e.id === selection.id) : undefined;
  const close = () => dispatch({ type: 'select', selection: null });
  // A refusal is about the graph that was sent; any change after it may have fixed it.
  const serverIssues = refused !== null && refused.graph === graph ? refused.issues : null;
  const justSaved = !dirty && stored !== null && sameGraph(graph, stored);

  const showProblems = () => {
    close();
    // Below 1200px the list sits under the canvas: bring it into view.
    requestAnimationFrame(() =>
      document
        .querySelector('[data-testid="issues"]')
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
    );
  };

  const status = blocked ? (
    <span
      id="workflow-save-blocked"
      className="text-caption text-danger"
      data-testid="save-blocked"
    >
      {S.blocked}
    </span>
  ) : dirty ? (
    <span className="inline-flex items-center gap-1.5 text-caption text-dim" data-testid="unsaved">
      <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
      {S.unsaved}
    </span>
  ) : justSaved ? (
    <span
      role="status"
      data-testid="saved"
      className="inline-flex items-center gap-1.5 text-caption font-medium text-success"
    >
      <CheckIcon size={15} />
      {S.saved}
    </span>
  ) : null;

  return (
    <div className="flex flex-col gap-4">
      <EditorHeader
        heading={playbook === undefined ? heading : PLAYBOOKS_COPY.editing(playbook.name)}
        status={
          // "Unsaved changes" stays readable next to the blocked note.
          blocked && dirty ? (
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span
                className="inline-flex items-center gap-1.5 text-caption text-dim"
                data-testid="unsaved"
              >
                <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
                {S.unsaved}
              </span>
              {status}
            </span>
          ) : (
            status
          )
        }
        actions={
          <>
            <Button
              onClick={showProblems}
              aria-label={H.problemsLabel(errorCount, warningCount)}
              data-testid="problems-button"
              data-errors={errorCount}
              data-warnings={warningCount}
            >
              {H.problems}
              <IssueCounter errors={errorCount} warnings={warningCount} />
            </Button>
            <Button onClick={() => setTemplates(true)} data-testid="open-templates">
              {G.templates.button}
            </Button>
            {dirty ? (
              <Button
                onClick={() => {
                  setRefused(null);
                  dispatch({ type: 'replace', graph: saved });
                }}
                disabled={pending}
                data-testid="discard-workflow"
              >
                {S.discard}
              </Button>
            ) : null}
            <Button
              variant="primary"
              onClick={() => void save()}
              disabled={!dirty || blocked || pending}
              aria-describedby={blocked ? 'workflow-save-blocked' : undefined}
              data-testid="save-workflow"
            >
              {pending ? S.saving : S.save}
            </Button>
          </>
        }
      />
      {refused !== null ? (
        <div className="flex flex-col gap-1.5" data-testid="save-refusal">
          <p
            role="alert"
            className="flex items-start gap-2 rounded-card border border-danger/30 bg-danger-soft px-4 py-3 text-danger"
          >
            <AlertIcon size={15} className="mt-0.5 shrink-0" />
            <span className="min-w-0">
              {S.refused}{' '}
              {refused.issues === null || refused.issues.length === 0
                ? refusalMessage(refused.error)
                : null}
            </span>
          </p>
          <Details>
            <ErrorNotice error={refused.error} />
          </Details>
        </div>
      ) : null}
      <div className="grid grid-cols-1 items-start gap-4 min-[1200px]:grid-cols-[minmax(0,1fr)_21rem]">
        <GraphEditor
          graph={graph}
          selection={selection}
          issues={shownIssues}
          context={context}
          refusal={state.refusal}
          dispatch={dispatch}
          focus={focus}
          history={history}
          stepFocus={stepFocus}
        />
        <div className="flex min-w-0 flex-col gap-4">
          {node !== undefined || edge !== undefined ? (
            <aside
              aria-label={G.panel.label}
              data-testid="block-panel"
              className="min-w-0 rounded-card border border-line bg-panel shadow-card"
            >
              {node !== undefined ? (
                <div key={node.id} className="animate-fade-in">
                  <NodePanel
                    node={node}
                    graph={graph}
                    ctx={context}
                    issues={shownIssues.filter(
                      (i) => i.nodeId === node.id && i.edgeId === undefined,
                    )}
                    dispatch={dispatch}
                    onClose={close}
                  />
                </div>
              ) : edge !== undefined ? (
                <div key={edge.id} className="animate-fade-in">
                  <EdgePanel
                    edge={edge}
                    graph={graph}
                    issues={shownIssues.filter((i) => i.edgeId === edge.id)}
                    dispatch={dispatch}
                    onClose={close}
                  />
                </div>
              ) : null}
            </aside>
          ) : (
            <IssuesList
              issues={shownIssues}
              serverIssues={serverIssues === null ? null : finishIssues(serverIssues, graph, view)}
              onFocus={focusOn}
            />
          )}
        </div>
      </div>
      <Playbook
        graph={graph}
        projectProvider={projectProvider}
        focus={stepFocus}
        onFocus={setStepFocus}
      />
      <ProjectDefaults projectId={projectId} setup={dto.setup} />
      {templates ? (
        <TemplatePicker
          graph={graph}
          dirty={dirty}
          projectMode={projectMode}
          onClose={() => setTemplates(false)}
          onApply={(next) => {
            setTemplates(false);
            setRefused(null);
            dispatch({ type: 'replace', graph: next });
          }}
        />
      ) : null}
    </div>
  );
}

/** Today's single editor: the project's workflow graph (ADR-0023), for a server without playbooks. */
function LegacyWorkflow({
  projectId,
  onDirtyChange,
  onFirstSave,
}: {
  projectId: string;
  onDirtyChange?: (dirty: boolean) => void;
  onFirstSave?: () => void;
}) {
  const q = useApiQuery(workflowGraphPaths.graph(projectId), workflowGraphSchemas.graph);
  return (
    <>
      {q.data === undefined && onDirtyChange === undefined ? (
        <PageHeader title={WORKFLOW_COPY.title} tip={G.tip} description={G.description} />
      ) : null}
      <QueryView query={q} loading={G.loading}>
        {(dto) => (
          <WorkflowEditor
            projectId={projectId}
            dto={dto}
            {...(onDirtyChange !== undefined && {
              onDirtyChange,
              heading: PLAYBOOKS_COPY.editing(PLAYBOOKS_COPY.unsaved.name),
            })}
            {...(onFirstSave !== undefined && { onFirstSave })}
          />
        )}
      </QueryView>
    </>
  );
}

/** One playbook's graph in the editor. */
function PlaybookEditor({
  projectId,
  playbook,
  onDirtyChange,
  firstSave,
}: {
  projectId: string;
  playbook: { id: string; name: string };
  onDirtyChange: (dirty: boolean) => void;
  firstSave: boolean;
}) {
  const q = useApiQuery(playbookPaths.graph(projectId, playbook.id), playbookSchemas.graph);
  return (
    <QueryView query={q} loading={G.loading}>
      {(dto) => (
        <WorkflowEditor
          key={playbook.id}
          projectId={projectId}
          dto={dto}
          playbook={playbook}
          onDirtyChange={onDirtyChange}
          firstSave={firstSave}
        />
      )}
    </QueryView>
  );
}

/**
 * `#/p/:projectId/workflow`: the project's playbooks (ADR-0046 step C) with the editor of the
 * selected one below (today's editor, ADR-0023). A project with no playbook saved yet shows its
 * computed workflow in the editor, and saving it makes the first playbook. A server from before
 * playbooks answers the list with an error: the page is then today's single editor.
 */
export function WorkflowPage({ projectId }: { projectId: string }) {
  const list = useApiQuery(playbookPaths.list(projectId), playbookSchemas.list);
  const [picked, setPicked] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  // The first save of a project with no playbook makes one, and the editor is replaced by that
  // playbook's: the owner still sees "Saved" until they pick another playbook or change it.
  const [firstSave, setFirstSave] = useState(false);
  const onFirstSave = useCallback(() => setFirstSave(true), []);
  const onDirtyChange = useCallback((value: boolean) => setDirty(value), []);

  const dto = list.data;
  if (dto === undefined) {
    return list.error === null ? (
      <div className="flex flex-col">
        <PageHeader title={WORKFLOW_COPY.title} tip={G.tip} description={G.description} />
        <QueryView query={list} loading={PLAYBOOKS_COPY.loading}>
          {() => null}
        </QueryView>
      </div>
    ) : (
      <div className="flex flex-col">
        <LegacyWorkflow projectId={projectId} />
      </div>
    );
  }

  const defaultId = dto.playbooks.find((p) => p.isDefault)?.id ?? dto.playbooks[0]?.id ?? null;
  const selectedId =
    picked !== null && dto.playbooks.some((p) => p.id === picked) ? picked : defaultId;
  const selected = dto.playbooks.find((p) => p.id === selectedId);
  const select = (id: string) => {
    if (id === selectedId) return;
    if (dirty && !window.confirm(PLAYBOOKS_COPY.leave)) return;
    setFirstSave(false);
    setPicked(id);
  };

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={WORKFLOW_COPY.title} tip={G.tip} description={G.description} />
      <PlaybookList projectId={projectId} list={dto} selectedId={selectedId} onSelect={select} />
      {selected === undefined ? (
        <LegacyWorkflow
          projectId={projectId}
          onDirtyChange={onDirtyChange}
          onFirstSave={onFirstSave}
        />
      ) : (
        <PlaybookEditor
          key={selected.id}
          projectId={projectId}
          playbook={{ id: selected.id, name: selected.name }}
          onDirtyChange={onDirtyChange}
          firstSave={firstSave}
        />
      )}
    </div>
  );
}
