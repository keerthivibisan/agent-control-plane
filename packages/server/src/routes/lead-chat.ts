import express, { Router } from 'express';
import {
  LeadChatAttachmentDtoSchema,
  LeadChatProposalDtoSchema,
  LeadChatSessionDtoSchema,
  LeadChatStartCardDtoSchema,
  type LeadChatStreamEvent,
} from '@acp/core/api';
import type { LeadChatService } from '../lead-chat/index.js';
import { MAX_ATTACHMENT_BYTES } from '@acp/core';
import { requireCsrf } from '../control/csrf.js';
import { out, param } from './respond.js';
import { HEARTBEAT_MS } from './stream.js';

/**
 * The project lead chat's routes (ADR-0047 §1), under `/api/projects/:projectId/lead/chat`; the
 * assistant's own paths, `/api/projects/:projectId/assistant`, stay as aliases of the same
 * handlers (ADR-0035 clients keep working). Thin:
 * parse, call the service, send the DTO. Every POST needs the `X-ACP-CSRF` token. The stream is
 * server-sent events with unnamed `data:` frames (as `/api/events/stream`: the web client listens
 * on `onmessage`), each with an `id:` so a reconnect sends `Last-Event-ID`.
 */

export interface LeadChatRouterDeps {
  assistant: LeadChatService;
  csrfToken: string;
  heartbeatMs?: number;
}

function frame(event: LeadChatStreamEvent, id: number): string {
  return `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function createLeadChatRouter(deps: LeadChatRouterDeps): Router {
  const router = Router();
  const csrf = requireCsrf(deps.csrfToken);
  // A message is at most 8000 characters; JSON escaping can grow it.
  const json = express.json({ limit: '64kb' });
  // The chat's paths first, then the assistant's aliases: one handler answers both.
  const base = ['/projects/:projectId/lead/chat', '/projects/:projectId/assistant'];
  const paths = (suffix: string) => base.map((b) => `${b}${suffix}`);
  const pid = (req: express.Request) => param(req.params['projectId']);

  router.post(paths('/session'), csrf, json, async (req, res) => {
    const dto = await deps.assistant.start(pid(req), req.body);
    res.status(201).json(out(LeadChatSessionDtoSchema, dto));
  });
  router.get(paths('/session'), (req, res) => {
    res.json(out(LeadChatSessionDtoSchema, deps.assistant.current(pid(req))));
  });
  router.post(paths('/session/messages'), csrf, json, async (req, res) => {
    res.json(out(LeadChatSessionDtoSchema, await deps.assistant.send(pid(req), req.body)));
  });
  // ADR-0047 §1: a file for the next message, checked like a ticket's attachment (ADR-0026 §4).
  const raw = express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES, inflate: false });
  router.post(paths('/session/attachments'), csrf, raw, async (req, res) => {
    const body: unknown = req.body;
    const dto = await deps.assistant.attach(pid(req), {
      contentType: req.get('content-type'),
      name: req.get('x-attachment-name'),
      bytes: Buffer.isBuffer(body) ? body : Buffer.alloc(0),
    });
    res.status(201).json(out(LeadChatAttachmentDtoSchema, dto));
  });
  router.post(paths('/session/mode'), csrf, json, (req, res) => {
    res.json(out(LeadChatSessionDtoSchema, deps.assistant.setMode(pid(req), req.body)));
  });
  router.post(paths('/session/end'), csrf, (req, res) => {
    deps.assistant.end(pid(req));
    res.status(204).end();
  });
  router.post(paths('/proposals/:id/apply'), csrf, async (req, res) => {
    const dto = await deps.assistant.apply(pid(req), param(req.params['id']));
    res.json(out(LeadChatProposalDtoSchema, dto));
  });
  router.post(paths('/proposals/:id/discard'), csrf, (req, res) => {
    const dto = deps.assistant.discard(pid(req), param(req.params['id']));
    res.json(out(LeadChatProposalDtoSchema, dto));
  });

  // ADR-0047 §5: the owner's decision on a Start card.
  router.post(paths('/cards/:id/approve'), csrf, async (req, res) => {
    const dto = await deps.assistant.approveCard(pid(req), param(req.params['id']));
    res.json(out(LeadChatStartCardDtoSchema, dto));
  });
  router.post(paths('/cards/:id/discard'), csrf, (req, res) => {
    const dto = deps.assistant.discardCard(pid(req), param(req.params['id']));
    res.json(out(LeadChatStartCardDtoSchema, dto));
  });

  router.get(paths('/stream'), (req, res) => {
    const projectId = pid(req);
    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    const header = req.headers['last-event-id'];
    const last = typeof header === 'string' && header !== '' ? Number(header) : NaN;
    const { replay, unsubscribe } = deps.assistant.subscribe(
      projectId,
      (event, id) => res.write(frame(event, id)),
      Number.isInteger(last) && last >= 0 ? last : undefined,
    );
    for (const { event, id } of replay) res.write(frame(event, id));
    const heartbeat = setInterval(
      () => res.write(': heartbeat\n\n'),
      deps.heartbeatMs ?? HEARTBEAT_MS,
    );
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  return router;
}
