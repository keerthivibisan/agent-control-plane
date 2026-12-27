import express, { Router } from 'express';
import { CreateProjectVmRequestSchema, ProjectVmDtoSchema } from '@acp/core/api';
import { requireCsrf } from '../control/csrf.js';
import type { ProjectVmService } from '../vm/types.js';
import { out, param } from './respond.js';

/**
 * ADR-0043 (proposed): the project's VM. The owner creates, starts, stops and removes it; every
 * mutation needs the `X-ACP-CSRF` token like the rest of the control panel. Every answer is the
 * VM's status (`ProjectVmDto`), parsed by its DTO before it is sent.
 */
export function createProjectVmRouter(service: ProjectVmService, csrfToken: string): Router {
  const router = Router();
  const csrf = requireCsrf(csrfToken);
  const json = express.json({ limit: '4kb' });
  router.get('/projects/:id/vm', async (req, res) => {
    res.json(out(ProjectVmDtoSchema, await service.status(param(req.params['id']))));
  });
  router.post('/projects/:id/vm', csrf, json, async (req, res) => {
    // A ZodError becomes a 400 in the error middleware; no body at all means the defaults.
    const body = CreateProjectVmRequestSchema.parse(req.body ?? {});
    const settings = body.memoryMiB === undefined ? {} : { memoryMiB: body.memoryMiB };
    const dto = await service.create(param(req.params['id']), settings);
    res.status(201).json(out(ProjectVmDtoSchema, dto));
  });
  router.post('/projects/:id/vm/start', csrf, async (req, res) => {
    res.json(out(ProjectVmDtoSchema, await service.start(param(req.params['id']))));
  });
  router.post('/projects/:id/vm/stop', csrf, async (req, res) => {
    res.json(out(ProjectVmDtoSchema, await service.stop(param(req.params['id']))));
  });
  router.delete('/projects/:id/vm', csrf, async (req, res) => {
    res.json(out(ProjectVmDtoSchema, await service.remove(param(req.params['id']))));
  });
  return router;
}
