import {
  PROJECT_LEAD_MAX_OPEN_QUESTIONS,
  StandingAskOwnerInputSchema,
  YieldLeadInputSchema,
  isStandingLeadTicketTool,
  type StandingLeadToolHandler,
  type StandingLeadTicketToolName,
} from '@acp/core';
import { DbError, type ProjectLeadRepositories } from '@acp/db';
import type { Logger } from '../logger.js';
import { StartRefusal } from './start-queue.js';

/**
 * ADR-0044 §5, §8 step 5: the host side of a standing lead's tools. Every call of a turn passes
 * through here before any handler runs:
 *
 * 1. the turn is the lead's active one and the call carries its generation (a stale call changes
 *    nothing),
 * 2. the project still has this lead, switched on,
 * 3. the call names a run (`runId`) and it is the run this turn serves,
 * 4. the run exists in this project and has a lead.
 *
 * A ticket tool then goes to the existing lead tool handler for that run's lead, so every role,
 * budget, approval, review and round-limit check of today still applies; naming another run never
 * changes authority. `ask_owner` stores a durable question; `yield_lead` applies in one
 * transaction (`turns.completeYield`) and ends the turn.
 *
 * Logs and counters carry ids, tool names, codes and counts only, never a question, a note or any
 * tool input (ADR-0009, docs/security.md §2.5).
 */

/** The facts of the run the host needs; the control service answers them. */
export interface LeadToolRun {
  projectId: string;
  ticketId: string | null;
  /** The engine agent id of the run's lead, the identity a ticket tool is called for. */
  leadAgentRunId: string;
}

export interface LeadToolBridgeDeps {
  repos: Pick<ProjectLeadRepositories, 'leads' | 'turns' | 'questions'>;
  projectExists(projectId: string): boolean;
  /** Undefined for a run that is gone, or that has no lead. */
  runOf(runId: string): LeadToolRun | undefined;
  /** Calls the existing lead tool handler of the run's lead; the input has no `runId`. */
  callTicketTool(
    runId: string,
    leadAgentRunId: string,
    name: StandingLeadTicketToolName,
    input: unknown,
  ): Promise<string>;
  /**
   * ADR-0048 §3: the start queue's `start_ticket` for the project (`StartQueue.startTicketTool`).
   * It validates the input, the slots, the hold and the request itself; absent, the tool is
   * refused.
   */
  startTicket?: (projectId: string, input: unknown) => Promise<string>;
  /** An accepted yield ended the turn; the session should stop and the loop look again. */
  onYielded(turnId: string, generation: number): void;
  /** Names only (a refusal code, a skipped note change); no text. */
  count(name: string, by?: number): void;
  logger: Logger;
}

/** The turn a handler serves, as the wake loop started it. */
export interface LeadToolTurn {
  projectId: string;
  runId: string;
  turnId: string;
  generation: number;
}

export interface LeadToolBridge {
  handlerFor(turn: LeadToolTurn): StandingLeadToolHandler;
}

/** A refusal the model reads: a plain sentence of the app's own, with a short code for the logs. */
class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const TURN_OVER = 'This turn is over, so the call changed nothing.';

export function createLeadToolBridge(deps: LeadToolBridgeDeps): LeadToolBridge {
  const { repos } = deps;

  /** Steps 1 and 2: the turn is the lead's active one, and the project still has this lead on. */
  function checkTurn(turn: LeadToolTurn) {
    // 1. The active turn and its generation.
    const stored = repos.turns.get(turn.turnId);
    if (
      stored === undefined ||
      stored.generation !== turn.generation ||
      (stored.state !== 'running' && stored.state !== 'yielding')
    ) {
      throw new Refusal('stale-turn', TURN_OVER);
    }
    // 2. The project, and its lead.
    const lead = repos.leads.getById(stored.leadId);
    if (
      lead === undefined ||
      lead.projectId !== turn.projectId ||
      !lead.enabled ||
      !deps.projectExists(turn.projectId)
    ) {
      throw new Refusal('lead-off', "This project's lead is not available.");
    }
    return { stored, lead };
  }

  function check(turn: LeadToolTurn, raw: unknown) {
    const { stored, lead } = checkTurn(turn);
    // 3. The run: named, and the one this turn serves.
    const named =
      typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? (raw as { runId?: unknown }).runId
        : undefined;
    if (typeof named !== 'string' || named === '') {
      throw new Refusal('no-run-id', 'Name the run: pass runId, from your brief.');
    }
    if (named !== turn.runId || stored.runId !== turn.runId) {
      throw new Refusal(
        'foreign-run',
        'This turn serves another run. Use the runId from your brief; naming another run gives you no authority over it.',
      );
    }
    // 4. The run exists in this project and has a lead.
    const run = deps.runOf(turn.runId);
    if (run === undefined || run.projectId !== turn.projectId) {
      throw new Refusal('run-gone', 'The run is no longer available.');
    }
    return { stored, lead, run };
  }

  function validate<T>(
    schema: {
      safeParse(v: unknown): { success: true; data: T } | { success: false; error: unknown };
    },
    raw: unknown,
    what: string,
  ): T {
    const parsed = schema.safeParse(raw);
    if (parsed.success) return parsed.data;
    // The paths and codes of the problems, never the values: nothing the model wrote comes back.
    const issues = (parsed.error as { issues?: { path: PropertyKey[]; code: string }[] }).issues;
    const where = (issues ?? [])
      .slice(0, 5)
      .map((i) => `${i.path.map(String).join('.') || 'input'} (${i.code})`)
      .join(', ');
    throw new Refusal(
      'invalid-input',
      `${what} is not valid: ${where || 'wrong shape'}. Nothing changed.`,
    );
  }

  return {
    handlerFor(turn) {
      return async (name, raw) => {
        try {
          if (name === 'start_ticket') {
            // ADR-0048 §3: project-scoped, so it names no run; the turn and the lead are checked,
            // and the start queue decides everything else (it never trusts the adapter's schema).
            checkTurn(turn);
            if (deps.startTicket === undefined) {
              throw new Refusal('unknown-tool', 'That tool is not available to the standing lead.');
            }
            try {
              const reply = await deps.startTicket(turn.projectId, raw);
              deps.logger.log('info', 'lead started a ticket', { turnId: turn.turnId });
              return reply;
            } catch (error) {
              if (error instanceof StartRefusal) throw new Refusal(error.code, error.message);
              throw error;
            }
          }
          const { lead, run } = check(turn, raw);
          if (isStandingLeadTicketTool(name)) {
            // Only the engine's part goes on: the handler validates it again and decides.
            const { runId: _runId, ...rest } = raw as Record<string, unknown>;
            const reply = await deps.callTicketTool(turn.runId, run.leadAgentRunId, name, rest);
            return reply;
          }
          if (name === 'ask_owner') {
            const input = validate(StandingAskOwnerInputSchema, raw, 'ask_owner');
            const open = repos.questions.list(lead.id, { state: 'open' }).length;
            if (open >= PROJECT_LEAD_MAX_OPEN_QUESTIONS) {
              throw new Refusal(
                'questions-full',
                `${PROJECT_LEAD_MAX_OPEN_QUESTIONS} questions are already open. Decide without asking, or wait for the owner to answer.`,
              );
            }
            const stored = repos.questions.add(lead.id, {
              ticketId: run.ticketId,
              runId: turn.runId,
              askedByAgentRunId: run.leadAgentRunId,
              recipient: 'owner',
              question: input.question,
            });
            deps.logger.log('info', 'lead question stored', {
              turnId: turn.turnId,
              questionId: stored.id,
            });
            return 'The question is stored for the owner. Their answer comes back to you as an event in a later turn.';
          }
          if (name === 'yield_lead') {
            const input = validate(YieldLeadInputSchema, raw, 'yield_lead');
            const yielded = repos.turns.completeYield(turn.turnId, input);
            deps.logger.log('info', 'lead turn yielded', {
              turnId: turn.turnId,
              generation: turn.generation,
              handled: yielded.handled,
              released: yielded.released,
              skippedNoteUpdates: yielded.skippedNoteUpdates,
              notes: yielded.notes.length,
            });
            if (yielded.skippedNoteUpdates > 0) {
              deps.count('lead-note-update-skipped', yielded.skippedNoteUpdates);
            }
            deps.onYielded(turn.turnId, turn.generation);
            const parts = [
              `Turn ended: ${yielded.handled} event${yielded.handled === 1 ? '' : 's'} handled`,
              `${yielded.released} returned to the queue`,
            ];
            if (yielded.skippedNoteUpdates > 0) {
              parts.push(
                `${yielded.skippedNoteUpdates} note change${yielded.skippedNoteUpdates === 1 ? '' : 's'} skipped because the owner had deleted that note`,
              );
            }
            return `${parts.join(', ')}.`;
          }
          throw new Refusal('unknown-tool', 'That tool is not available to the standing lead.');
        } catch (error) {
          if (error instanceof Refusal) {
            deps.count(`lead-tool-refused-${error.code}`);
            deps.logger.log('info', 'lead tool refused', {
              turnId: turn.turnId,
              tool: name,
              code: error.code,
            });
            throw error;
          }
          if (name === 'yield_lead' && error instanceof DbError) {
            // The repository refused the whole yield (another run, an event this turn did not
            // claim, a note over a cap): nothing changed and the turn stays as it was.
            const code = error.code === 'conflict' ? 'stale-turn' : 'yield-refused';
            deps.count(`lead-tool-refused-${code}`);
            deps.logger.log('info', 'lead tool refused', {
              turnId: turn.turnId,
              tool: name,
              code,
            });
            throw new Error(
              error.code === 'conflict'
                ? TURN_OVER
                : 'The yield was refused: it names an event this turn did not claim, or a note change goes over a limit. Nothing changed; correct it and call yield_lead again.',
              { cause: error },
            );
          }
          if (name === 'ask_owner' && error instanceof DbError) {
            deps.count('lead-tool-refused-question-refused');
            throw new Error(
              `The question was refused (${error.code}). At most ${PROJECT_LEAD_MAX_OPEN_QUESTIONS} questions are open at once. Nothing was stored.`,
              { cause: error },
            );
          }
          throw error;
        }
      };
    },
  };
}
