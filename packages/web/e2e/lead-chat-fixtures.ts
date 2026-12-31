import type { Page, Route } from '@playwright/test';
import {
  LeadChatSessionDtoSchema,
  LeadChatStreamEventSchema,
  LeadQueueDtoSchema,
  type LeadChatStreamEvent,
} from '@acp/core/api';
import { PROJECT_ID } from './ticket-fixtures.js';

/*
 * 0.7.0 P7: the lead chat's synthetic server for the browser specs. The chat's routes are answered
 * with page.route, and its server-sent stream is a controllable fake that replaces `EventSource`
 * for the chat's URL only (the app's own notice stream stays real). Every event is parsed with the
 * @acp/core/api schema, so a fixture that drifts from the contract fails loudly. Names, tickets
 * and sentences are invented; nothing here reaches a real agent.
 */

export const CHAT_PROJECT = PROJECT_ID;
export const CSRF = 'csrf-token-0123456789abcdef0123456789abcdef';
const AT = '2026-12-31T09:00:00.000Z';

type Json = Record<string, unknown>;

export function session(over: Json = {}): Json {
  return LeadChatSessionDtoSchema.parse({
    id: 's-1',
    projectId: CHAT_PROJECT,
    provider: 'claude-code',
    model: 'sonnet',
    effort: 'medium',
    mode: 'approve',
    status: 'ready',
    failure: null,
    budget: { used: 48_000, limit: 300_000 },
    startedAt: AT,
    ...over,
  });
}

/** Validates an event against the contract and returns it as plain JSON. */
export function ev(event: Json): LeadChatStreamEvent {
  return LeadChatStreamEventSchema.parse(event);
}

export const text = (full: string) => ev({ type: 'text', full });
export const activity = (summary: string) => ev({ type: 'activity', summary });
export const status = (over: Json = {}) => ev({ type: 'status', session: session(over) });
export const board = (kind: string, ticketKey: string | null, summary: string) =>
  ev({ type: 'board', action: { kind, ticketKey, summary } });

export function startCard(over: Json = {}): LeadChatStreamEvent {
  return ev({
    type: 'start-card',
    card: {
      id: 'card-1',
      ticketKey: 'WEB-27',
      playbookId: 'pb-bugfix',
      playbookName: 'Bug fix',
      capacity: '3 of 4 slots in use: 16 GB memory, 8 cores, Docker',
      state: 'pending',
      requestId: null,
      runId: null,
      problem: null,
      ...over,
    },
  });
}

export function skillProposal(over: Json = {}): LeadChatStreamEvent {
  return ev({
    type: 'proposal',
    proposal: {
      id: 'pr-1',
      kind: 'skill',
      slug: 'csv-export',
      path: '.claude/skills/csv-export/SKILL.md',
      content:
        '---\nname: csv-export\ndescription: Export a table as CSV\n---\nWrite one header row, then one row per record. Quote every field.\n',
      replace: false,
      state: 'pending',
      problem: null,
      ...over,
    },
  });
}

const SAFE_DIFF = {
  playbook: [{ field: 'ticketTypes', before: 'Features, Bugs, Chores', after: 'Features, Bugs' }],
  blocks: {
    added: [{ id: 'b-sec', label: 'Security reviewer (review)' }],
    removed: [],
    changed: [
      {
        id: 'b-test',
        label: 'Tester',
        fields: [
          { field: 'required', before: 'Optional', after: 'Required' },
          { field: 'runsFor', before: 'Bugs', after: 'Bugs and features' },
        ],
      },
      {
        id: 'b-impl',
        label: 'Implementer',
        fields: [{ field: 'model', before: 'sonnet', after: 'opus' }],
      },
    ],
  },
  arrows: {
    added: [
      'Planner sends the plan to Security reviewer',
      'Security reviewer sends findings back to Implementer when it finds a problem',
    ],
    removed: [],
  },
  limits: [{ field: 'Review rounds', before: '3', after: '2' }],
  flowBefore: [
    'The planner writes the plan and you approve it.',
    'The implementer builds the change.',
    'The reviewer checks it and may send it back.',
    'The tester runs the tests on bugs.',
  ],
  flowAfter: [
    'The planner writes the plan and you approve it.',
    'The implementer builds the change.',
    'The security reviewer checks it and may send it back.',
    'The reviewer checks it and may send it back.',
    'The tester runs the tests on bugs and features.',
  ],
  weakensFloor: [],
};

const WEAK_DIFF = {
  playbook: [],
  blocks: {
    added: [],
    removed: [{ id: 'b-checks', label: 'Checks (harness)' }],
    changed: [
      {
        id: 'b-test',
        label: 'Tester',
        fields: [{ field: 'required', before: 'Required', after: 'Optional' }],
      },
    ],
  },
  arrows: { added: [], removed: ['Implementer sends the change to Checks'] },
  limits: [],
  flowBefore: [
    'The implementer builds the change.',
    'The project’s checks run.',
    'The tester runs the tests.',
  ],
  flowAfter: ['The implementer builds the change.', 'The tester runs the tests when it can.'],
  weakensFloor: [
    {
      kind: 'checks-removed',
      words: 'The project’s checks would no longer run on this playbook’s tickets.',
    },
    {
      kind: 'made-optional',
      words: 'The tester becomes optional, so a run can finish without it.',
    },
  ],
};

export function workflowProposal(over: Json = {}, weakening = false): LeadChatStreamEvent {
  return ev({
    type: 'workflow-proposal',
    proposal: {
      id: 'wf-1',
      playbookId: 'pb-default',
      playbookName: 'Default',
      summary:
        'Adds a security reviewer for changes that touch sign-in, makes the tester required, and lowers the review rounds to two.',
      diff: weakening ? WEAK_DIFF : SAFE_DIFF,
      baseUpdatedAt: AT,
      state: 'pending',
      problem: null,
      ...over,
    },
  });
}

/** `GET …/lead/queue` with `queued` waiting requests and `used` of `slots` slots taken. */
export function queueDto(queued: number, used: number, slots: number, hold: string | null = null) {
  const request = (n: number) => ({
    id: `req-${n}`,
    ticketId: `t-q${n}`,
    ticketKey: `WEB-${30 + n}`,
    ticketTitle: `Queued ticket ${n}`,
    state: 'queued',
    origin: 'chat',
    runId: null,
    admittedBy: null,
    reason: null,
    createdAt: AT,
  });
  return LeadQueueDtoSchema.parse({
    projectId: CHAT_PROJECT,
    queued: Array.from({ length: queued }, (_, n) => request(n + 1)),
    admitted: [],
    capacity: {
      backend: 'docker',
      ceiling: slots,
      machineBound: 'memory',
      projectCap: null,
      slots,
      usedOnMachine: used,
      inUse: { host: 0, docker: used, vm: 0 },
      usedInProject: used,
      free: Math.max(0, slots - used),
      bound: 'memory',
      hold,
      setting: 'auto',
      summary: `${used} of ${slots} slots in use: 16 GB memory, 8 cores, Docker`,
      facts: {
        totalMemoryBytes: 17_179_869_184,
        availableMemoryBytes: 6_442_450_944,
        cpuCount: 8,
        cpuSpeedMhz: 3200,
        load1: 1.2,
        freeDiskBytes: 200_000_000_000,
      },
      measuredAt: AT,
    },
  });
}

/** The lead's own page read (`GET …/lead`): on, with the state and open questions the strip shows. */
export function leadDto(over: Json = {}): Json {
  return {
    projectId: CHAT_PROJECT,
    enabled: true,
    dispatch: 'enabled',
    state: 'idle',
    needsContinue: false,
    flowIssues: [],
    hasVm: true,
    notes: [],
    notesBytes: 0,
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
    ...over,
  };
}

export const leadQuestion = (question: string): Json => ({
  id: 'q-1',
  ticketId: null,
  runId: null,
  askedByAgentRunId: null,
  recipient: 'owner',
  question,
  state: 'open',
  answer: null,
  delivery: 'pending',
  createdAt: AT,
  answeredAt: null,
});

export interface ChatServerOptions {
  /** The chat that already exists when the page loads (a reload): null for none. */
  existing?: Json | null;
  /** The lead read; `undefined` answers 404 (no standing lead on this server). */
  lead?: Json;
  /** The queue read; `undefined` answers 404 (before the start queue, P5). */
  queue?: unknown;
  /** The chat lookup never answers until released (the loading state). */
  hangLookup?: boolean;
  /** The chat lookup fails (500) until `heal()` (the app is down or restarting). */
  lookupFails?: boolean;
}

export interface ChatServer {
  /** Every POST the chat made, with its body. */
  posts: { path: string; body: unknown }[];
  /** Sends one event on the chat's stream. */
  emit: (event: LeadChatStreamEvent) => Promise<void>;
  /** The stream drops (the browser retries) and comes back. */
  drop: () => Promise<void>;
  up: () => Promise<void>;
  /** Releases a hung lookup. */
  release: () => void;
  /** The lookup answers again. */
  heal: () => void;
  /** The next message POST fails with this refusal. */
  failNextMessage: (status: number, code: string, message: string) => void;
}

const FAKE_EVENT_SOURCE = `(() => {
  const Real = window.EventSource;
  const sources = [];
  let seq = 0;
  class FakeChatSource {
    constructor(url) {
      if (!String(url).includes('/lead/chat/stream')) return new Real(url);
      this.url = url; this.readyState = 1;
      this.onopen = null; this.onmessage = null; this.onerror = null;
      sources.push(this);
      setTimeout(() => { if (this.onopen) this.onopen(new Event('open')); }, 0);
    }
    close() { this.readyState = 2; }
  }
  window.EventSource = FakeChatSource;
  window.__chat = {
    emit(event) {
      seq += 1;
      for (const s of sources) {
        if (s.readyState !== 2 && s.onmessage) {
          s.onmessage(new MessageEvent('message', { data: JSON.stringify(event), lastEventId: String(seq) }));
        }
      }
    },
    drop() { for (const s of sources) if (s.readyState !== 2 && s.onerror) s.onerror(new Event('error')); },
    up() { for (const s of sources) if (s.readyState !== 2 && s.onopen) s.onopen(new Event('open')); },
    count() { return sources.filter((s) => s.readyState !== 2).length; },
  };
})();`;

function json(route: Route, status: number, body: unknown) {
  return route.fulfill({ status, json: body });
}

const notFound = { error: { code: 'not_found', message: 'No chat', requestId: 'e2e' } };

/**
 * Serves the chat's routes for the fixture project and installs the fake stream. Call before the
 * first `page.goto`.
 */
export async function serveChat(page: Page, options: ChatServerOptions = {}): Promise<ChatServer> {
  const posts: ChatServer['posts'] = [];
  let current: Json | null = options.existing ?? null;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let failure: { status: number; code: string; message: string } | null = null;
  let lookupFails = options.lookupFails === true;
  // Workflow and Start decisions answer with the state the card moves to.
  const base = `**/api/projects/${CHAT_PROJECT}`;

  await page.addInitScript(FAKE_EVENT_SOURCE);
  await page.route('**/api/control/token', (route) => json(route, 200, { token: CSRF }));

  await page.route(`${base}/lead/chat/session`, async (route) => {
    if (route.request().method() === 'GET') {
      if (options.hangLookup === true) await gate;
      if (lookupFails) {
        return json(route, 500, { error: { code: 'internal', message: 'down', requestId: 'e2e' } });
      }
      return current === null ? json(route, 404, notFound) : json(route, 200, current);
    }
    posts.push({ path: 'session', body: route.request().postDataJSON() });
    current = session();
    return json(route, 201, current);
  });
  await page.route(`${base}/lead/chat/session/messages`, (route) => {
    posts.push({ path: 'messages', body: route.request().postDataJSON() });
    if (failure !== null) {
      const f = failure;
      failure = null;
      return json(route, f.status, {
        error: { code: f.code, message: f.message, requestId: 'e2e' },
      });
    }
    current = session({ status: 'working' });
    return json(route, 200, current);
  });
  let uploaded = 0;
  await page.route(`${base}/lead/chat/session/attachments`, (route) => {
    const headers = route.request().headers();
    const name = decodeURIComponent(headers['x-attachment-name'] ?? '');
    posts.push({ path: 'attachment', body: { name, type: headers['content-type'] ?? '' } });
    uploaded += 1;
    return json(route, 201, {
      id: `file-${uploaded}`,
      name,
      mimeType: headers['content-type'] ?? 'text/plain',
      sizeBytes: route.request().postDataBuffer()?.byteLength ?? 1,
    });
  });
  await page.route(`${base}/lead/chat/session/mode`, (route) => {
    const body = route.request().postDataJSON() as { mode: string };
    posts.push({ path: 'mode', body });
    current = session({ mode: body.mode });
    return json(route, 200, current);
  });
  await page.route(`${base}/lead/chat/session/end`, (route) => {
    posts.push({ path: 'end', body: null });
    return route.fulfill({ status: 204 });
  });
  await page.route(`${base}/lead/chat/cards/*/approve`, (route) => {
    posts.push({ path: 'card-approve', body: null });
    return json(route, 200, {
      id: 'card-1',
      ticketKey: 'WEB-27',
      playbookId: 'pb-bugfix',
      playbookName: 'Bug fix',
      capacity: '3 of 4 slots in use: 16 GB memory, 8 cores, Docker',
      state: 'queued',
      requestId: 'req-1',
      runId: null,
      problem: null,
    });
  });
  await page.route(`${base}/lead/chat/cards/*/discard`, (route) => {
    posts.push({ path: 'card-discard', body: null });
    return json(route, 200, {
      id: 'card-1',
      ticketKey: 'WEB-27',
      playbookId: null,
      playbookName: null,
      capacity: null,
      state: 'discarded',
      requestId: null,
      runId: null,
      problem: null,
    });
  });
  await page.route(`${base}/lead/chat/proposals/*/apply`, (route) => {
    const body = route.request().postDataJSON() as unknown;
    posts.push({ path: 'proposal-apply', body });
    const id = route.request().url().split('/').at(-2) ?? '';
    return json(route, 200, id.startsWith('wf-') ? workflowApplied(id, body) : skillApplied(id));
  });
  await page.route(`${base}/lead/chat/proposals/*/discard`, (route) => {
    posts.push({ path: 'proposal-discard', body: null });
    return json(route, 200, workflowApplied('wf-1', {}, 'discarded'));
  });

  if (options.lead !== undefined) {
    await page.route(new RegExp(`/api/projects/${CHAT_PROJECT}/lead$`), (route) =>
      json(route, 200, options.lead),
    );
  }
  if (options.queue !== undefined) {
    await page.route(new RegExp(`/api/projects/${CHAT_PROJECT}/lead/queue$`), (route) =>
      json(route, 200, options.queue),
    );
  }

  return {
    posts,
    // The stream opens when the chat's first message has been answered: wait for it, so an event
    // is never sent into the gap before the page connected.
    emit: async (event) => {
      await page.waitForFunction(() => window.__chat !== undefined && window.__chat.count() > 0);
      await page.evaluate((e) => window.__chat.emit(e), event);
    },
    drop: () => page.evaluate(() => window.__chat.drop()),
    up: () => page.evaluate(() => window.__chat.up()),
    release: () => release(),
    heal: () => {
      lookupFails = false;
    },
    failNextMessage: (status, code, message) => {
      failure = { status, code, message };
    },
  };
}

function workflowApplied(id: string, body: unknown, state = 'applied'): Json {
  const ev = workflowProposal({ id, state }, false);
  void body;
  return (ev as { proposal: Json }).proposal;
}

function skillApplied(id: string): Json {
  return (skillProposal({ id, state: 'applied' }) as { proposal: Json }).proposal;
}

declare global {
  interface Window {
    __chat: {
      emit: (event: unknown) => void;
      drop: () => void;
      up: () => void;
      count: () => number;
    };
  }
}
