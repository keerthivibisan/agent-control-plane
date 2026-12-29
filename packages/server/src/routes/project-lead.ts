import express, { Router } from 'express';
import {
  PostProjectLeadAnswerRequestSchema,
  ProjectLeadDtoSchema,
  PutProjectLeadNoteRequestSchema,
  PutProjectLeadSettingsRequestSchema,
} from '@acp/core/api';
import { requireCsrf } from '../control/csrf.js';
import type { ProjectLeadStore } from '../lead/project-lead-store.js';
import { out, param } from './respond.js';

/**
 * ADR-0044 (proposed): the standing project lead's settings, notes, questions and Continue.
 * `GET` is read-only; every change is the owner's and needs the `X-ACP-CSRF` token. Every answer is
 * the lead as the owner sees it (`ProjectLeadDto`), parsed by its DTO before it is sent.
 *
 * Where the server's dispatch is off, switching the lead on stores a setting and nothing more, and
 * the answer says `dispatch: "disabled"`.
 */
export function createProjectLeadRouter(store: ProjectLeadStore, csrfToken: string): Router {
  const router = Router();
  const csrf = requireCsrf(csrfToken);
  const json = express.json({ limit: '8kb' });
  router.get('/projects/:id/lead', async (req, res) => {
    res.json(out(ProjectLeadDtoSchema, await store.view(param(req.params['id']))));
  });
  router.put('/projects/:id/lead/settings', csrf, json, async (req, res) => {
    const body = PutProjectLeadSettingsRequestSchema.parse(req.body);
    res.json(
      out(ProjectLeadDtoSchema, await store.setEnabled(param(req.params['id']), body.enabled)),
    );
  });
  router.post('/projects/:id/lead/continue', csrf, async (req, res) => {
    res.json(out(ProjectLeadDtoSchema, await store.continueLead(param(req.params['id']))));
  });
  router.post('/projects/:id/lead/template', csrf, async (req, res) => {
    res.json(out(ProjectLeadDtoSchema, await store.useLeadTemplate(param(req.params['id']))));
  });
  router.put('/projects/:id/lead/notes/:noteId', csrf, json, async (req, res) => {
    const body = PutProjectLeadNoteRequestSchema.parse(req.body);
    res.json(
      out(
        ProjectLeadDtoSchema,
        await store.editNote(param(req.params['id']), param(req.params['noteId']), body.text),
      ),
    );
  });
  router.delete('/projects/:id/lead/notes/:noteId', csrf, async (req, res) => {
    res.json(
      out(
        ProjectLeadDtoSchema,
        await store.removeNote(param(req.params['id']), param(req.params['noteId'])),
      ),
    );
  });
  router.post('/projects/:id/lead/questions/:questionId/answer', csrf, json, async (req, res) => {
    const body = PostProjectLeadAnswerRequestSchema.parse(req.body);
    res.json(
      out(
        ProjectLeadDtoSchema,
        await store.answerQuestion(
          param(req.params['id']),
          param(req.params['questionId']),
          body.answer,
        ),
      ),
    );
  });
  router.delete('/projects/:id/lead/questions/:questionId', csrf, async (req, res) => {
    res.json(
      out(
        ProjectLeadDtoSchema,
        await store.removeQuestion(param(req.params['id']), param(req.params['questionId'])),
      ),
    );
  });
  return router;
}
