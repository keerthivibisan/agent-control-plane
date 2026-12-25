/**
 * The seven orchestration patterns from the research note (CS Dojo, "7 agent orchestration
 * patterns backed by research"), as guidance for the owner. The names come from the video's
 * chapter titles; the readings below are an interpretation for ACP, not the video's text.
 * Guidance only: a pattern with `setup` can be applied as a workflow; one without cannot be run
 * by ACP's engine today and says so (AGENTS.md §3.10: no fake completeness).
 */
export type PatternId =
  | 'builder-verifier'
  | 'parallel-lanes'
  | 'best-of-n'
  | 'council'
  | 'specialist-reviewers'
  | 'verbatim'
  | 'team-loop';

/** The workflow a pattern applies: a core template, plus what the pattern adds to it. */
export interface PatternSetup {
  base: 'lead-only' | 'todays-setup' | 'reviewer-helper-loop';
  planner: boolean;
  /** Final-stage reviewers, each with the project agent file it expects (Skills & Agents). */
  finalReviewers?: readonly { id: string; label: string; agent: string }[];
  /** Add the tester after the ticket merge, its change reviewed like a helper's. */
  tester?: boolean;
  /** Replace the generic pool with one named helper described in the lead brief. */
  namedHelper?: { label: string; description: string };
}

export interface OrchestrationPattern {
  id: PatternId;
  number: number;
  name: string;
  idea: string;
  whenToUse: string;
  inAcp: string;
  caveat: string;
  /** Text to paste into the lead chat or a ticket; it is a prompt, never run by ACP. */
  kickoff: string;
  /** Null: not runnable in ACP today. */
  setup: PatternSetup | null;
}

export const SPECIALIST_REVIEWERS = [
  { id: 'review-security', label: 'Security reviewer', agent: 'reviewer-security' },
  { id: 'review-perf', label: 'Performance reviewer', agent: 'reviewer-perf' },
  { id: 'review-tests', label: 'Test reviewer', agent: 'reviewer-tests' },
] as const;

export const PATTERNS_SOURCE = {
  title: '7 agent orchestration patterns backed by research',
  url: 'https://www.youtube.com/watch?v=IA6tr2Vq-3s',
  note: 'The names are from the video’s chapter titles. The details are an interpretation: check them against the video before relying on them.',
} as const;

export const COORDINATION_TAX =
  'Every extra agent adds cost, latency and a chance of lost context. Start with one agent, and add a pattern only when it fixes a failure you actually saw.';

export const ORCHESTRATION_PATTERNS: readonly OrchestrationPattern[] = [
  {
    id: 'builder-verifier',
    number: 1,
    name: 'Builder and verifier',
    idea: 'The agent that wrote the code does not judge it. A separate reviewer reads each change.',
    whenToUse: 'The output is risky or hard to eyeball.',
    inAcp:
      'Helpers never approve their own work. A review agent reads each sealed change and sends it back to its helper (2 rounds by default); the lead then merges.',
    caveat: 'Each review round costs a full agent turn. Keep the rework limit low.',
    kickoff:
      'Task: <task>. Use a helper to implement it. The review agent checks the result. If it finds problems, send its findings back to the helper word for word. Stop after 2 rework rounds and ask me.',
    setup: { base: 'reviewer-helper-loop', planner: false },
  },
  {
    id: 'parallel-lanes',
    number: 2,
    name: 'Parallel lanes',
    idea: 'Split the work by independent files or modules: one agent and one worktree per lane.',
    whenToUse: 'The work splits into parts that touch different files.',
    inAcp:
      'The lead starts up to 3 helpers at once, each in its own worktree. The plan is refused when write scopes overlap. Each change is reviewed and merged one at a time.',
    caveat: 'Never run two agents on the same files. If the lanes share files, use one helper.',
    kickoff:
      'Split <task> into lanes that touch different files. List the lanes and their files in the plan, so I can check them before I approve it. One helper per lane.',
    setup: { base: 'todays-setup', planner: false },
  },
  {
    id: 'best-of-n',
    number: 3,
    name: 'Best of N with automated evals',
    idea: 'Make N independent solutions and let a script, not a model, pick the winner.',
    whenToUse: 'A script can judge the result: tests, a benchmark or a lint count.',
    inAcp:
      'Not available. ACP runs one change per plan step. Checks blocks are the kind of judge this pattern needs, but nothing starts N candidates or compares them yet.',
    caveat: 'Costs N times as much. It needs an ADR before it could be built.',
    kickoff:
      'Produce 3 independent solutions to <task>, each in its own worktree and without looking at the others. Run <eval command> in each, report the scores in a table, and keep the best one.',
    setup: null,
  },
  {
    id: 'council',
    number: 4,
    name: 'Council of models',
    idea: 'Ask several models the same design question separately, then compare the answers.',
    whenToUse: 'A design decision with no objective test. Not for writing code.',
    inAcp:
      'Not available. A ticket run uses one model per role. You can approximate it by hand: ask the same question in three chats with different models and compare.',
    caveat: 'High cost. Synthesize the answers; do not just take the majority.',
    kickoff:
      'Question: <design question>. Answer it on your own and list the options, what you recommend and what would change your mind. I will compare your answer with other models’ answers.',
    setup: null,
  },
  {
    id: 'specialist-reviewers',
    number: 5,
    name: 'Team of specialist reviewers',
    idea: 'Several narrow reviewers beat one broad one: security, performance and tests each get a pass.',
    whenToUse: 'A large diff that needs different kinds of scrutiny.',
    inAcp:
      'Three read-only reviewers read the merged ticket branch after the ticket merge, each with its own agent file, and post findings as ticket comments. They only read; nothing is fixed until you or the lead start rework.',
    caveat:
      'Save the three agent files first (Skills & Agents, “Security reviewer”, “Performance reviewer”, “Test reviewer”), or the blocks run without their focus.',
    kickoff:
      'Review the ticket branch for <task>. The security, performance and test reviewers each read the same diff and post their own findings. Do not fix anything yet.',
    setup: { base: 'lead-only', planner: false, finalReviewers: SPECIALIST_REVIEWERS },
  },
  {
    id: 'verbatim',
    number: 6,
    name: 'Pass instructions verbatim',
    idea: 'A coordinator that paraphrases the task loses detail. Hand the original text on unchanged.',
    whenToUse: 'The plan or a helper’s result does not match what you asked for.',
    inAcp:
      'The lead gets instructions to copy the ticket exactly and add context separately. A reviewer sends rework findings directly to the Verbatim helper.',
    caveat:
      'ACP asks the lead to copy the ticket but cannot verify the wording. Review findings still go through redaction and length limits.',
    kickoff:
      'When you start a helper, paste my task text exactly as written, then add a separate “Context” section if needed. Never rewrite or summarize the task itself. When you send work back, quote the reviewer’s findings word for word.',
    setup: {
      base: 'reviewer-helper-loop',
      planner: false,
      namedHelper: {
        label: 'Verbatim helper',
        description:
          'Copy the ticket title and description word for word into the helper task. Preserve line breaks. Put the assigned step and extra context in a separate Context section.',
      },
    },
  },
  {
    id: 'team-loop',
    number: 7,
    name: 'Super team loop',
    idea: 'One loop of plan, build, verify, review and repeat, with a hard stop.',
    whenToUse: 'A long task that needs a plan, a build, a check and another pass.',
    inAcp:
      'A planner writes the plan for your approval, helpers build, a review agent sends changes back (2 rounds), the tester adds unit tests after the merge, and you merge once at the end.',
    caveat:
      'Stop early if the same finding comes back twice. ACP stops a change at its rework limit and asks you.',
    kickoff:
      'Goal: <goal>. Work in at most 5 iterations: plan, build the next step, verify, then fix what the reviewer found. Send findings back word for word. Stop and ask me if the same finding repeats twice.',
    setup: { base: 'reviewer-helper-loop', planner: true, tester: true },
  },
];
