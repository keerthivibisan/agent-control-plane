import express, { Router } from 'express';
import { z } from 'zod';
import {
  GitHubIssueListDtoSchema,
  ImportIssuesResultDtoSchema,
  TicketSourceDtoSchema,
} from '@acp/core/api';
import type { ProjectIssues } from '../code-host/issues.js';
import { requireCsrf } from '../control/csrf.js';
import { badRequest } from '../errors.js';
import { out, param } from './respond.js';

/**
 * GitHub issues as a ticket source (ADR-0048 §5). Thin: parse, call the service, send the DTO.
 * The GET runs `gh` (a read); the POSTs need the per-start CSRF token and are the owner's clicks.
 * Nothing here writes to GitHub.
 */

const LabelQuerySchema = z.object({ label: z.string().max(200).optional() });

export function createIssuesRouter(issues: ProjectIssues, csrfToken: string): Router {
  const router = Router();
  const csrf = requireCsrf(csrfToken);
  const json = express.json({ limit: '16kb' });

  router.get('/projects/:id/issues', async (req, res) => {
    const query = LabelQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest('label must be one text', 'invalid_request');
    const dto = await issues.list(param(req.params['id']), query.data.label);
    res.json(out(GitHubIssueListDtoSchema, dto));
  });
  router.post('/projects/:id/issues/import', csrf, json, async (req, res) => {
    const dto = await issues.importIssues(param(req.params['id']), req.body);
    res.json(out(ImportIssuesResultDtoSchema, dto));
  });
  router.post('/tickets/:id/source', csrf, json, async (req, res) => {
    const dto = await issues.link(param(req.params['id']), req.body);
    res.status(201).json(out(TicketSourceDtoSchema, dto));
  });

  return router;
}
