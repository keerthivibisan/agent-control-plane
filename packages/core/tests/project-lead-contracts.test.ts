import { describe, expect, it } from 'vitest';
import {
  PROJECT_LEAD_VIEW_TURNS,
  ProjectLeadDtoSchema,
  PutProjectLeadNoteRequestSchema,
  PutProjectLeadSettingsRequestSchema,
} from '../src/api/index.js';
import {
  PROJECT_LEAD_ANSWER_MAX_CHARS,
  PROJECT_LEAD_MAX_BATCH_EVENTS,
  PROJECT_LEAD_MAX_NOTE_UPDATES,
  PROJECT_LEAD_NOTE_MAX_CHARS,
  PROJECT_LEAD_QUESTION_MAX_CHARS,
  PROJECT_LEAD_TURN_STATES,
  ProjectLeadNoteSchema,
  ProjectLeadNoteUpdateSchema,
  ProjectLeadQuestionSchema,
  ProjectLeadSourceKeySchema,
  ProjectLeadToolEnvelopeSchema,
  YieldLeadInputSchema,
  isActiveLeadTurn,
  leadStateOf,
  projectLeadFlowIssues,
  projectLeadFlowRefusal,
  utf8ByteLength,
  workflowTemplateV3,
  type WorkflowGraphV3,
} from '../src/index.js';
import { agent, arrow, withArrows, withNodes } from './graph/v3/helpers.js';

/** ADR-0044 (proposed): the standing project lead's stored shapes, caps and tool input. */

const AT = '2026-12-24T10:00:00.000Z';

const note = {
  id: 'n1',
  text: 'The owner prefers small commits.',
  author: 'lead',
  sources: [{ ticketId: 't1', runId: 'r1' }],
  createdAt: AT,
  updatedAt: AT,
};

describe('notes', () => {
  it('accept a short note with source ids', () => {
    expect(ProjectLeadNoteSchema.safeParse(note).success).toBe(true);
  });

  it('refuse a blank note, a note over the cap, and control characters', () => {
    expect(ProjectLeadNoteSchema.safeParse({ ...note, text: '   ' }).success).toBe(false);
    expect(
      ProjectLeadNoteSchema.safeParse({ ...note, text: 'x'.repeat(PROJECT_LEAD_NOTE_MAX_CHARS) })
        .success,
    ).toBe(true);
    expect(
      ProjectLeadNoteSchema.safeParse({
        ...note,
        text: 'x'.repeat(PROJECT_LEAD_NOTE_MAX_CHARS + 1),
      }).success,
    ).toBe(false);
    expect(ProjectLeadNoteSchema.safeParse({ ...note, text: 'a\u001b[31mred' }).success).toBe(
      false,
    );
    // A line break and a tab are fine in a note.
    expect(ProjectLeadNoteSchema.safeParse({ ...note, text: 'a\n\tb' }).success).toBe(true);
  });

  it('refuse a source that carries anything but ids, and too many sources', () => {
    expect(
      ProjectLeadNoteSchema.safeParse({ ...note, sources: [{ ticketId: 't1', path: '/etc' }] })
        .success,
    ).toBe(false);
    expect(
      ProjectLeadNoteSchema.safeParse({
        ...note,
        sources: Array.from({ length: 6 }, () => ({ ticketId: 't1' })),
      }).success,
    ).toBe(false);
  });

  it('refuse a field a transcript would need', () => {
    expect(ProjectLeadNoteSchema.safeParse({ ...note, transcript: 'x' }).success).toBe(false);
  });
});

describe('utf8ByteLength', () => {
  it('counts bytes, not characters', () => {
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('é')).toBe(2);
    expect(utf8ByteLength('€')).toBe(3);
    expect(utf8ByteLength('😀')).toBe(4);
    expect(utf8ByteLength('')).toBe(0);
    expect(utf8ByteLength('café, 日本語')).toBe(5 + 2 + 9);
  });
});

describe('questions', () => {
  const question = {
    id: 'q1',
    ticketId: 't1',
    runId: 'r1',
    askedByAgentRunId: 'a1',
    recipient: 'owner',
    question: 'Which database should the helper use?',
    state: 'open',
    answer: null,
    delivery: 'pending',
    createdAt: AT,
    answeredAt: null,
  };

  it('accept an open question and refuse one over the caps', () => {
    expect(ProjectLeadQuestionSchema.safeParse(question).success).toBe(true);
    expect(
      ProjectLeadQuestionSchema.safeParse({
        ...question,
        question: 'q'.repeat(PROJECT_LEAD_QUESTION_MAX_CHARS + 1),
      }).success,
    ).toBe(false);
    expect(
      ProjectLeadQuestionSchema.safeParse({
        ...question,
        state: 'resolved',
        answer: 'a'.repeat(PROJECT_LEAD_ANSWER_MAX_CHARS),
        delivery: 'delivered',
        answeredAt: AT,
      }).success,
    ).toBe(true);
    expect(
      ProjectLeadQuestionSchema.safeParse({
        ...question,
        answer: 'a'.repeat(PROJECT_LEAD_ANSWER_MAX_CHARS + 1),
      }).success,
    ).toBe(false);
  });

  it('refuse an unknown state or recipient', () => {
    expect(ProjectLeadQuestionSchema.safeParse({ ...question, state: 'maybe' }).success).toBe(
      false,
    );
    expect(ProjectLeadQuestionSchema.safeParse({ ...question, recipient: 'agent' }).success).toBe(
      false,
    );
  });
});

describe('source keys', () => {
  it('are plain keys', () => {
    expect(ProjectLeadSourceKeySchema.safeParse('agent-run:abc-123:finished').success).toBe(true);
    expect(ProjectLeadSourceKeySchema.safeParse('').success).toBe(false);
    expect(ProjectLeadSourceKeySchema.safeParse('has space').success).toBe(false);
    expect(ProjectLeadSourceKeySchema.safeParse('x'.repeat(201)).success).toBe(false);
  });
});

describe('turn states', () => {
  it('count ready, running and yielding as active, and nothing else', () => {
    const active = PROJECT_LEAD_TURN_STATES.filter((s) => isActiveLeadTurn(s));
    expect(active).toEqual(['ready', 'running', 'yielding']);
  });

  it('map to the lead state the owner sees', () => {
    expect(leadStateOf(null)).toBe('idle');
    expect(leadStateOf('yielded')).toBe('idle');
    expect(leadStateOf('ready')).toBe('ready');
    expect(leadStateOf('running')).toBe('running');
    expect(leadStateOf('yielding')).toBe('yielding');
    expect(leadStateOf('interrupted')).toBe('interrupted');
  });
});

describe('the tool envelope', () => {
  it('refuses a call that names no run, or names more than the run', () => {
    expect(ProjectLeadToolEnvelopeSchema.safeParse({ runId: 'r1' }).success).toBe(true);
    expect(ProjectLeadToolEnvelopeSchema.safeParse({}).success).toBe(false);
    expect(ProjectLeadToolEnvelopeSchema.safeParse({ runId: '' }).success).toBe(false);
    expect(ProjectLeadToolEnvelopeSchema.safeParse({ runId: 'r1', extra: 1 }).success).toBe(false);
  });
});

describe('yield_lead', () => {
  const good = {
    runId: 'r1',
    handledEventIds: ['e1', 'e2'],
    noteUpdates: [
      { op: 'add', text: 'Use pnpm.', sources: [{ runId: 'r1' }] },
      { op: 'replace', noteId: 'n1', text: 'Use pnpm 10.' },
      { op: 'remove', noteId: 'n2' },
    ],
  };

  it('accepts a run, handled events and note updates', () => {
    expect(YieldLeadInputSchema.safeParse(good).success).toBe(true);
  });

  it('defaults note updates to none, and sources of an added note to none', () => {
    const parsed = YieldLeadInputSchema.parse({ runId: 'r1', handledEventIds: [] });
    expect(parsed.noteUpdates).toEqual([]);
    const add = ProjectLeadNoteUpdateSchema.parse({ op: 'add', text: 'x' });
    expect(add).toEqual({ op: 'add', text: 'x', sources: [] });
  });

  it('refuses a yield that names no run', () => {
    const { runId: _runId, ...without } = good;
    expect(YieldLeadInputSchema.safeParse(without).success).toBe(false);
  });

  it('refuses a duplicate handled event, and more events than one batch', () => {
    expect(YieldLeadInputSchema.safeParse({ ...good, handledEventIds: ['e1', 'e1'] }).success).toBe(
      false,
    );
    const many = Array.from({ length: PROJECT_LEAD_MAX_BATCH_EVENTS + 1 }, (_, i) => `e${i}`);
    expect(YieldLeadInputSchema.safeParse({ ...good, handledEventIds: many }).success).toBe(false);
  });

  it('refuses too many note updates and an unknown operation', () => {
    const adds = Array.from({ length: PROJECT_LEAD_MAX_NOTE_UPDATES + 1 }, () => ({
      op: 'add',
      text: 'x',
    }));
    expect(YieldLeadInputSchema.safeParse({ ...good, noteUpdates: adds }).success).toBe(false);
    expect(YieldLeadInputSchema.safeParse({ ...good, noteUpdates: [{ op: 'wipe' }] }).success).toBe(
      false,
    );
  });

  it('refuses an extra field, so a transcript or a reasoning text cannot ride along', () => {
    expect(YieldLeadInputSchema.safeParse({ ...good, summary: 'what I did' }).success).toBe(false);
    expect(
      YieldLeadInputSchema.safeParse({
        ...good,
        noteUpdates: [{ op: 'add', text: 'x', reasoning: 'y' }],
      }).success,
    ).toBe(false);
  });

  it('refuses a note update over the note cap', () => {
    expect(
      YieldLeadInputSchema.safeParse({
        ...good,
        noteUpdates: [{ op: 'add', text: 'x'.repeat(PROJECT_LEAD_NOTE_MAX_CHARS + 1) }],
      }).success,
    ).toBe(false);
  });
});

describe('the API', () => {
  it('settings take only the enabled flag', () => {
    expect(PutProjectLeadSettingsRequestSchema.safeParse({ enabled: true }).success).toBe(true);
    expect(PutProjectLeadSettingsRequestSchema.safeParse({ enabled: 'yes' }).success).toBe(false);
    expect(PutProjectLeadSettingsRequestSchema.safeParse({}).success).toBe(false);
    expect(
      PutProjectLeadSettingsRequestSchema.safeParse({ enabled: true, paused: false }).success,
    ).toBe(false);
  });

  it('a note edit takes only text within the cap', () => {
    expect(PutProjectLeadNoteRequestSchema.safeParse({ text: 'ok' }).success).toBe(true);
    expect(PutProjectLeadNoteRequestSchema.safeParse({ text: '' }).success).toBe(false);
    expect(
      PutProjectLeadNoteRequestSchema.safeParse({
        text: 'x'.repeat(PROJECT_LEAD_NOTE_MAX_CHARS + 1),
      }).success,
    ).toBe(false);
    expect(PutProjectLeadNoteRequestSchema.safeParse({ text: 'ok', author: 'lead' }).success).toBe(
      false,
    );
  });

  describe('the lead response (step 6)', () => {
    const dto = {
      projectId: 'p1',
      enabled: false,
      dispatch: 'disabled',
      state: 'idle',
      needsContinue: false,
      flowIssues: [],
      hasVm: true,
      notes: [note],
      notesBytes: 32,
      notesMaxBytes: 8192,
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
    const turn = {
      id: 't1',
      state: 'yielded',
      generation: 1,
      runId: 'r1',
      startedAt: '2026-12-26T09:00:00.000Z',
      endedAt: '2026-12-26T09:01:00.000Z',
      interruptReason: null,
      usage: null,
    };

    it('says whether this server dispatches, as one of two words', () => {
      expect(ProjectLeadDtoSchema.safeParse(dto).success).toBe(true);
      expect(ProjectLeadDtoSchema.safeParse({ ...dto, dispatch: 'enabled' }).success).toBe(true);
      expect(ProjectLeadDtoSchema.safeParse({ ...dto, dispatch: 'on' }).success).toBe(false);
    });

    it('needs the continue flag and the turns list, so an older server fails loudly', () => {
      const { needsContinue: _flag, ...withoutFlag } = dto;
      const { turns: _turns, ...withoutTurns } = dto;
      expect(ProjectLeadDtoSchema.safeParse(withoutFlag).success).toBe(false);
      expect(ProjectLeadDtoSchema.safeParse(withoutTurns).success).toBe(false);
    });

    it('lists turns with a generation and a usage that is null when unknown', () => {
      const withTurn = { ...dto, latestTurn: turn, turns: [turn] };
      expect(ProjectLeadDtoSchema.safeParse(withTurn).success).toBe(true);
      const used = {
        ...turn,
        usage: {
          tokens: { input: 10, output: 2, cacheCreation: null, cacheRead: null },
          recordCount: 1,
          recordsWithUnavailable: { input: 0, output: 0, cacheCreation: 1, cacheRead: 1 },
          provenance: 'derived',
        },
      };
      expect(ProjectLeadDtoSchema.safeParse({ ...dto, turns: [used] }).success).toBe(true);
      // Never a made-up zero: a missing usage is `null`, and a turn without one is not accepted.
      const { usage: _usage, ...noUsage } = turn;
      expect(ProjectLeadDtoSchema.safeParse({ ...dto, turns: [noUsage] }).success).toBe(false);
      expect(
        ProjectLeadDtoSchema.safeParse({ ...dto, turns: [{ ...turn, generation: 0 }] }).success,
      ).toBe(false);
    });

    it('lists no more than the newest PROJECT_LEAD_VIEW_TURNS turns', () => {
      const many = Array.from({ length: PROJECT_LEAD_VIEW_TURNS + 1 }, (_, i) => ({
        ...turn,
        id: `t${i}`,
        generation: i + 1,
      }));
      expect(
        ProjectLeadDtoSchema.safeParse({ ...dto, turns: many.slice(0, PROJECT_LEAD_VIEW_TURNS) })
          .success,
      ).toBe(true);
      expect(ProjectLeadDtoSchema.safeParse({ ...dto, turns: many }).success).toBe(false);
    });
  });
});

describe('the supported workflow', () => {
  const simple = (): WorkflowGraphV3 => workflowTemplateV3('todays-setup', { planner: true });

  it("accepts today's setup with a planner: lead, planner, helpers, reviewer, no tester", () => {
    expect(projectLeadFlowIssues(simple())).toEqual([]);
    expect(projectLeadFlowRefusal([])).toBe('');
  });

  it('accepts one tester after the checks', () => {
    const withTester = withArrows(
      withNodes(simple(), agent('qa', 'QA')),
      arrow('test', 'checks', 'qa'),
    );
    expect(projectLeadFlowIssues(withTester)).toEqual([]);
  });

  it('refuses a workflow without a planner, and says what is missing', () => {
    const issues = projectLeadFlowIssues(workflowTemplateV3('todays-setup', { planner: false }));
    expect(issues).toEqual(['The workflow has no planner; the standing lead needs one.']);
    expect(projectLeadFlowRefusal(issues)).toContain('has no planner');
  });

  it('refuses a workflow without a change reviewer', () => {
    const issues = projectLeadFlowIssues(workflowTemplateV3('lead-only', { planner: true }));
    expect(issues).toEqual(['The workflow has no change reviewer; the standing lead needs one.']);
  });

  it('refuses a second helper block, a second tester and a second reviewer', () => {
    const base = simple();
    const second = withArrows(
      withNodes(base, agent('more-helpers', 'More helpers')),
      arrow('implement', 'orchestrate', 'more-helpers'),
    );
    expect(projectLeadFlowIssues(second)).toEqual([
      'The workflow has more than one helper block; the standing lead supports one.',
    ]);
    const twoQa = withArrows(
      withNodes(base, agent('qa1', 'QA one'), agent('qa2', 'QA two')),
      arrow('test', 'checks', 'qa1'),
      arrow('test', 'checks', 'qa2'),
    );
    expect(projectLeadFlowIssues(twoQa)).toEqual([
      'The workflow has more than one tester; the standing lead supports one.',
    ]);
    const twoReviewers = withArrows(
      withNodes(base, agent('review2', 'Second review')),
      arrow('review', 'helpers', 'review2'),
    );
    expect(projectLeadFlowIssues(twoReviewers)).toEqual([
      'The workflow has more than one change reviewer; the standing lead supports one.',
    ]);
  });

  it('refuses a researcher, a final reviewer, an Author block and a When arrow', () => {
    const base = simple();
    const researched = withArrows(
      withNodes(base, agent('scout', 'Scout')),
      arrow('research', 'scout', 'plan'),
    );
    expect(projectLeadFlowIssues(researched)).toEqual([
      '"Scout" is a researcher; the standing lead does not support one yet.',
    ]);
    const finalReviewed = withArrows(
      withNodes(base, agent('last', 'Last look')),
      arrow('flow', 'ticket-merge', 'last'),
    );
    expect(projectLeadFlowIssues(finalReviewed)).toEqual([
      '"Last look" is a final reviewer; the standing lead does not support one yet.',
    ]);
    const authored = withNodes(base, { type: 'author', id: 'author', label: 'Author' });
    expect(projectLeadFlowIssues(authored)).toEqual([
      'The workflow has an Author block; the standing lead does not support it yet.',
    ]);
    const routed = withArrows(base, {
      type: 'when',
      id: 'when-checks-helpers',
      from: 'checks',
      to: 'helpers',
      on: ['checks-failed'],
      maxRounds: 2,
    });
    expect(projectLeadFlowIssues(routed)).toEqual([
      'The workflow routes failures with When arrows; the standing lead does not support them yet.',
    ]);
  });

  it('refuses an agent that has no single role', () => {
    const idle = withNodes(simple(), agent('idle', 'Idle one'));
    expect(projectLeadFlowIssues(idle)).toEqual(['"Idle one" has no single role from its arrows.']);
  });
});
