import { join } from 'node:path';
import express, { type Express } from 'express';
import { createRedesignRepositories } from '@acp/db';
import request from 'supertest';
import { CSRF_HEADER, type LeadChatStreamEvent } from '@acp/core/api';
import { createLeadChatService, type LeadChatServiceDeps } from '../../src/lead-chat/index.js';
import { errorHandler } from '../../src/http/middleware.js';
import { createLeadChatRouter } from '../../src/routes/lead-chat.js';
import { createAgentsService, createSkillsService } from '../../src/skills/index.js';
import { createGitRunner } from '../../src/workspace/index.js';
import { setupBoard, type BoardSetupOptions } from '../board/helpers.js';
import { captureLogger } from '../skills/helpers.js';
import { GIT_TEST_ENV } from '../workspace/helpers.js';

/** The fields tests read from a session, a proposal or an error body. */
export interface ReplyBody {
  id?: string;
  status?: string;
  mode?: string;
  state?: string;
  problem?: string | null;
  budget?: { used: number; limit: number };
  error?: { code: string; message: string };
  [key: string]: unknown;
}
export interface Reply {
  status: number;
  body: ReplyBody;
}

/**
 * The project assistant (ADR-0035) over the real board, control service, workflow and Skills &
 * Agents writers of `setupBoard`, with the scripted fake managed adapters (never the real claude
 * or codex). Every log line is captured, so tests can check that no chat text reaches the logs.
 */
export async function setupLeadChat(
  options: BoardSetupOptions & {
    assistant?: Partial<LeadChatServiceDeps>;
    /**
     * The chat decides "the lead is working" as the app does (`standingLead.serves`: on, a VM, no
     * flow issues), not by the lead's row alone. Needs `standingLead: true`.
     */
    servesLikeApp?: boolean;
  } = {},
) {
  const { logger, lines } = captureLogger();
  const { servesLikeApp, ...boardOptions } = options;
  const s = await setupBoard({ ...boardOptions, logger });
  const git = createGitRunner({ env: GIT_TEST_ENV });
  const workflowOf = (projectId: string) => s.workflow.effective(projectId);
  const skills = createSkillsService({
    git,
    now: () => s.clock.now,
    logger,
    workflowOf,
    homeDir: s.homeDir,
  });
  const agents = createAgentsService({ git, logger, workflowOf, homeDir: s.homeDir });
  const adapters = new Map([
    [s.fake.adapter.provider, s.fake.adapter],
    ...(s.codex !== undefined ? ([[s.codex.adapter.provider, s.codex.adapter]] as const) : []),
  ]);
  const playbooks = createRedesignRepositories(s.db, { now: () => s.clock.now }).playbooks;
  const assistant = createLeadChatService({
    lead: s.lead,
    // The board tools (ADR-0047 §4, §5): the real board and lead repositories; the standing lead
    // counts as working when its row is on (dispatch is not under test here).
    playbooksOf: (projectId) => playbooks.list(projectId),
    leadActive: (projectId) =>
      servesLikeApp === true
        ? s.standingLead?.serves(projectId) === true
        : s.lead.leads.get(projectId)?.enabled === true,
    queueStart: (projectId, ticketId) => {
      const lead = s.lead.leads.ensure(projectId);
      return { requestId: s.lead.startRequests.enqueue(lead.id, ticketId).id };
    },
    adapters,
    checkProvider: (provider) => s.control.checkProvider(provider),
    projectOf: (projectId) => s.repos.projects.getById(projectId),
    board: s.board,
    workflowOf,
    skills,
    agents,
    denyRead: () => Promise.resolve([`${s.homeDir}/.ssh`, s.dataDir]),
    attachmentsDir: join(s.dataDir, 'lead-chat'),
    ingestManaged: (events) => {
      s.pipeline.ingestEvents(events);
    },
    now: () => s.clock.now,
    logger,
    sweepIntervalMs: null,
    ...options.assistant,
  });
  const app: Express = express();
  app.use('/api', createLeadChatRouter({ assistant, csrfToken: s.token, heartbeatMs: 20 }));
  app.use(errorHandler(logger));
  const base = `/api/projects/${s.project.id}/assistant`;
  const typed = (r: { status: number; body: unknown }): Reply => ({
    status: r.status,
    body: r.body as ReplyBody,
  });
  const post = async (path: string, body: object = {}) =>
    typed(await request(app).post(`${base}${path}`).set(CSRF_HEADER, s.token).send(body));
  /** Uploads one file to the chat, as the browser does (raw body, its type and name in headers). */
  const upload = async (name: string, type: string, bytes: Uint8Array | string) => {
    const r = await request(app)
      .post(`${base}/session/attachments`)
      .set(CSRF_HEADER, s.token)
      .set('Content-Type', type)
      .set('X-Attachment-Name', encodeURIComponent(name))
      .send(Buffer.from(bytes));
    return typed(r);
  };
  const get = async (path: string) => typed(await request(app).get(`${base}${path}`));

  /** Every stream event from now on, as the SSE route sends them. */
  function record(lastEventId?: number) {
    const events: LeadChatStreamEvent[] = [];
    const ids: number[] = [];
    const { replay, unsubscribe } = assistant.subscribe(
      s.project.id,
      (event, id) => {
        events.push(event);
        ids.push(id);
      },
      lastEventId,
    );
    return { replay, events, ids, unsubscribe };
  }

  /** Lets the fake agent's event pump run. */
  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  }

  return {
    ...s,
    assistant,
    playbooks,
    skills,
    agents,
    app,
    logs: lines,
    base,
    post,
    upload,
    get,
    record,
    flush,
    agent: () => s.fake.assistant(),
  };
}
