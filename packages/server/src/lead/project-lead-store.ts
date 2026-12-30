import {
  PROJECT_LEAD_MAX_NOTES_BYTES,
  leadStateOf,
  projectLeadFlowIssues,
  projectLeadFlowRefusal,
  workflowTemplateV3,
  type WorkflowGraphV3,
} from '@acp/core';
import {
  PROJECT_LEAD_VIEW_TURNS,
  type ProjectLeadDto,
  type ProjectLeadTurnDto,
  type UsageTotalsDto,
} from '@acp/core/api';
import {
  DbError,
  type ProjectLeadRecord,
  type ProjectLeadRepositories,
  type ProjectLeadTurnRecord,
  type ProjectVmRepository,
} from '@acp/db';
import { HttpError, notFound } from '../errors.js';
import { errorFields, type Logger } from '../logger.js';

/**
 * ADR-0044 (proposed): the standing project lead's stored state, for the owner to see and edit.
 * This store reads and writes rows. It starts nothing itself: the wake loop starts turns, and only
 * where dispatch is on (`dispatch: 'enabled'` in the view). Where it is off, switching the lead
 * on stores a setting and has no effect on a run.
 */
export interface ProjectLeadStore {
  /** The lead as the owner sees it. Reading makes no row. `404` for an unknown project. */
  view(projectId: string): Promise<ProjectLeadDto>;
  /**
   * Turns the lead on or off. Turning it on is refused with a `409` and a plain sentence when the
   * project has no VM, or its workflow has a shape the lead cannot serve (no lead block, a block
   * without a single role). Turning it off is always allowed.
   */
  setEnabled(projectId: string, enabled: boolean): Promise<ProjectLeadDto>;
  /** The owner rewrites a note; it becomes theirs. `404` for an unknown note, `409` over the cap. */
  editNote(projectId: string, noteId: string, text: string): Promise<ProjectLeadDto>;
  /** The owner deletes a note. `404` for an unknown note. */
  removeNote(projectId: string, noteId: string): Promise<ProjectLeadDto>;
  /** The owner deletes a stored question. `404` for an unknown question. */
  removeQuestion(projectId: string, questionId: string): Promise<ProjectLeadDto>;
  /**
   * ADR-0044 §5, step 5: the owner answers an open question. The answer is stored with the
   * question; with dispatch on and the lead on, an `owner_reply` event is recorded (key
   * `question:<id>:answered`) and the lead wakes. `404` for an unknown question, `409` when it is
   * no longer open.
   */
  answerQuestion(projectId: string, questionId: string, answer: string): Promise<ProjectLeadDto>;
  /**
   * ADR-0044 §6, step 6: the owner's Continue. After a restart the lead waits for it; its blocked
   * events (three tries each) go back to the queue with their tries reset. `404` for a project
   * with no lead record, `409` while the lead is off.
   */
  continueLead(projectId: string): Promise<ProjectLeadDto>;
  /**
   * ADR-0046 step B: the owner's "Use a lead-ready template". Replaces the project's workflow
   * graph with the supported template (Today's setup with a separate planner). `409 project_busy`
   * while a run of the project has not ended; `409 lead_workflow_supported` when the workflow
   * already has no issue (nothing to replace); `404` for an unknown project.
   */
  useLeadTemplate(projectId: string): Promise<ProjectLeadDto>;
}

export interface ProjectLeadStoreDeps {
  repos: ProjectLeadRepositories;
  /** A project that has a record here has a VM. */
  vm: Pick<ProjectVmRepository, 'get'>;
  projects: { getById(projectId: string): unknown };
  /** The project's effective workflow graph (`WorkflowService.effective`). */
  workflowOf(projectId: string): Promise<{ graph: WorkflowGraphV3 }>;
  /** Stores a workflow graph for the project (`WorkflowService.putGraph`); validates it first. */
  applyGraph?(projectId: string, graph: WorkflowGraphV3): Promise<unknown>;
  /** True while a run of the project has not ended (`controlService.activeRuns`). */
  hasOpenRun?(projectId: string): boolean;
  /** Called after the lead was switched on or off (the session scheduler's reserved slot). */
  onSwitch?: () => void;
  /** The server-internal dispatch flag: an answer records an event and wakes only when it is on. */
  dispatch?: () => boolean;
  /**
   * Called after the owner switched the lead off (the switch is already stored): the turns that
   * are running for the project stop at once (ADR-0044 step 6 fix).
   */
  onSwitchedOff?: (projectId: string) => void;
  /** Called after an event was recorded for the lead, or the owner continued it (wakes the loop). */
  onRecorded?: () => void;
  /**
   * What a provider session used, from the usage pipeline: `null` when the session is not known
   * (unavailable, never 0). Omitted, every turn's usage is `null`.
   */
  usageOf?: (provider: string, providerSessionId: string) => UsageTotalsDto | null;
  /** The ticket whose open run the standing lead serves in this project, if any. */
  workingTicketOf?: (projectId: string) => string | null;
  logger: Logger;
}

export const LEAD_NEEDS_VM = "The project lead works inside the project's VM. Create the VM first.";

function conflict(code: string, message: string): HttpError {
  return new HttpError(409, code, message);
}

export function createProjectLeadStore(deps: ProjectLeadStoreDeps): ProjectLeadStore {
  const { repos } = deps;

  function requireProject(projectId: string): void {
    if (deps.projects.getById(projectId) === undefined) {
      throw notFound(`Project ${projectId} not found`);
    }
  }

  async function flowIssues(projectId: string): Promise<readonly string[]> {
    return projectLeadFlowIssues((await deps.workflowOf(projectId)).graph);
  }

  function turnDto(turn: ProjectLeadTurnRecord): ProjectLeadTurnDto {
    return {
      id: turn.id,
      state: turn.state,
      generation: turn.generation,
      runId: turn.runId,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      interruptReason: turn.interruptReason,
      usage:
        turn.provider === null || turn.providerSessionId === null
          ? null
          : (deps.usageOf?.(turn.provider, turn.providerSessionId) ?? null),
    };
  }

  async function build(projectId: string, lead: ProjectLeadRecord | undefined) {
    const issues = await flowIssues(projectId);
    const view: ProjectLeadDto = {
      projectId,
      enabled: lead?.enabled ?? false,
      dispatch: deps.dispatch?.() === true ? 'enabled' : 'disabled',
      state: 'idle',
      needsContinue: false,
      flowIssues: [...issues],
      hasVm: deps.vm.get(projectId) !== undefined,
      notes: [],
      notesBytes: 0,
      notesMaxBytes: PROJECT_LEAD_MAX_NOTES_BYTES,
      openQuestions: [],
      queue: {
        queuedEvents: 0,
        claimedEvents: 0,
        blockedEvents: 0,
        queuedTickets: 0,
        admittedTicketId: null,
      },
      latestTurn: null,
      turns: [],
    };
    if (lead === undefined) return view;
    const turns = repos.turns.recent(lead.id, PROJECT_LEAD_VIEW_TURNS).map(turnDto);
    const turn = repos.turns.latest(lead.id);
    const counts = repos.events.counts(lead.id);
    return {
      ...view,
      state: leadStateOf(turn?.state ?? null),
      needsContinue: lead.needsContinue,
      notes: repos.notes.list(lead.id),
      notesBytes: repos.notes.usage(lead.id).bytes,
      openQuestions: repos.questions.list(lead.id, { state: 'open' }),
      queue: {
        queuedEvents: counts.queued,
        claimedEvents: counts.claimed,
        blockedEvents: counts.blocked,
        // ADR-0048 §1: the tickets waiting in the start queue, counted from its records.
        queuedTickets: repos.startRequests.list(lead.id, { states: ['queued'] }).length,
        // A ticket the lead works (the oldest open one); the start queue lists them all.
        admittedTicketId: deps.workingTicketOf?.(projectId) ?? null,
      },
      latestTurn: turns[0] ?? null,
      turns,
    } satisfies ProjectLeadDto;
  }

  /** A note edit over the 8 KiB cap is a conflict with what is stored, said in plain words. */
  function mapDbError(error: unknown): never {
    if (error instanceof DbError && error.code === 'invalid_input') {
      deps.logger.log('info', 'project lead write refused', errorFields(error));
      throw conflict(
        'lead_notes_full',
        'The notes would be over their size limit. Shorten them first.',
      );
    }
    throw error;
  }

  return {
    async view(projectId) {
      requireProject(projectId);
      return build(projectId, repos.leads.get(projectId));
    },
    async setEnabled(projectId, enabled) {
      requireProject(projectId);
      if (enabled) {
        if (deps.vm.get(projectId) === undefined) throw conflict('lead_needs_vm', LEAD_NEEDS_VM);
        const issues = await flowIssues(projectId);
        if (issues.length > 0) {
          throw conflict('lead_workflow_unsupported', projectLeadFlowRefusal(issues));
        }
      }
      const lead = repos.leads.setEnabled(projectId, enabled);
      // Ids and a flag only: no text of the lead's goes to the log.
      deps.logger.log('info', 'project lead switched', { projectId, enabled });
      // Stored first: from here `yield_lead` and the other tools see the lead as off.
      if (!enabled) deps.onSwitchedOff?.(projectId);
      deps.onSwitch?.();
      return build(projectId, lead);
    },
    async editNote(projectId, noteId, text) {
      requireProject(projectId);
      const lead = repos.leads.get(projectId);
      let edited;
      try {
        edited = lead === undefined ? undefined : repos.notes.edit(lead.id, noteId, text, 'owner');
      } catch (error) {
        mapDbError(error);
      }
      if (edited === undefined) throw notFound('Note not found');
      return build(projectId, repos.leads.get(projectId));
    },
    async removeNote(projectId, noteId) {
      requireProject(projectId);
      const lead = repos.leads.get(projectId);
      if (lead === undefined || !repos.notes.remove(lead.id, noteId)) {
        throw notFound('Note not found');
      }
      return build(projectId, lead);
    },
    async answerQuestion(projectId, questionId, answer) {
      requireProject(projectId);
      const lead = repos.leads.get(projectId);
      const question = lead === undefined ? undefined : repos.questions.get(lead.id, questionId);
      if (lead === undefined || question === undefined) throw notFound('Question not found');
      let answered;
      try {
        answered = repos.questions.answer(lead.id, questionId, answer);
      } catch (error) {
        if (error instanceof DbError && error.code === 'conflict') {
          throw conflict('question_closed', 'This question was already answered or cancelled.');
        }
        throw error;
      }
      if (answered === undefined) throw notFound('Question not found');
      // The answer is stored either way; the lead hears of it only when it can act (flag and lead
      // on) and the question still names its run and ticket (they go with a deleted run).
      if (
        deps.dispatch?.() === true &&
        lead.enabled &&
        question.runId !== null &&
        question.ticketId !== null
      ) {
        try {
          repos.events.record(lead.id, {
            runId: question.runId,
            ticketId: question.ticketId,
            kind: 'owner_reply',
            sourceKey: `question:${question.id}:answered`,
          });
          deps.onRecorded?.();
        } catch (error) {
          // Ids only; the answer stays stored and the owner can see it.
          deps.logger.log('warn', 'lead answer event not recorded', {
            projectId,
            questionId,
            ...errorFields(error),
          });
        }
      }
      deps.logger.log('info', 'project lead question answered', { projectId, questionId });
      return build(projectId, lead);
    },
    async continueLead(projectId) {
      requireProject(projectId);
      const lead = repos.leads.get(projectId);
      if (lead === undefined) throw notFound('This project has no lead yet');
      if (!lead.enabled) {
        throw conflict('lead_off', 'The project lead is off. Switch it on first.');
      }
      const { requeued } = repos.turns.continueLead(lead.id);
      deps.logger.log('info', 'project lead continued', { projectId, requeued });
      deps.onRecorded?.();
      return build(projectId, repos.leads.get(projectId));
    },
    async useLeadTemplate(projectId) {
      requireProject(projectId);
      if (deps.applyGraph === undefined) {
        throw conflict('lead_template_unavailable', 'This server cannot change the workflow.');
      }
      if (deps.hasOpenRun?.(projectId) === true) {
        throw conflict(
          'project_busy',
          'This project has a run that has not ended. Wait for it, or stop it, before changing the workflow.',
        );
      }
      if ((await flowIssues(projectId)).length === 0) {
        throw conflict(
          'lead_workflow_supported',
          'The workflow already works with the project lead. Nothing was changed.',
        );
      }
      await deps.applyGraph(projectId, workflowTemplateV3('todays-setup', { planner: true }));
      deps.logger.log('info', 'project lead template applied', { projectId });
      return build(projectId, repos.leads.get(projectId));
    },
    async removeQuestion(projectId, questionId) {
      requireProject(projectId);
      const lead = repos.leads.get(projectId);
      if (lead === undefined || !repos.questions.remove(lead.id, questionId)) {
        throw notFound('Question not found');
      }
      return build(projectId, lead);
    },
  };
}
