import { Router } from 'express';
import { CapacityDtoSchema, LeadQueueDtoSchema } from '@acp/core/api';
import { requireCsrf } from '../control/csrf.js';
import { HttpError, notFound } from '../errors.js';
import { StartRefusal, type StartQueue } from '../lead/start-queue.js';
import { out, param } from './respond.js';

/**
 * ADR-0048 §1, §2: the machine's capacity and a project's start queue. `GET`s are read-only; the
 * owner's cancel of a request or of a waiting action needs the `X-ACP-CSRF` token. Answers are parsed by their DTO before they are
 * sent. No route here starts a ticket: a Start goes through `POST /api/tickets/:id/start`.
 */
export function createStartQueueRouter(
  queue: StartQueue,
  projectExists: (projectId: string) => boolean,
  csrfToken: string,
): Router {
  const router = Router();
  const csrf = requireCsrf(csrfToken);

  const project = (raw: unknown): string => {
    const id = typeof raw === 'string' ? raw : '';
    if (id === '' || !projectExists(id)) throw notFound(`Project ${id} not found`);
    return id;
  };

  const refused = (error: unknown): never => {
    if (error instanceof StartRefusal) {
      throw error.code === 'unknown-request'
        ? new HttpError(404, 'start_request_not_found', error.message)
        : new HttpError(409, 'start_request_not_queued', error.message);
    }
    throw error;
  };

  router.get('/capacity', async (req, res) => {
    const id = project(req.query['projectId']);
    res.json(out(CapacityDtoSchema, await queue.capacity(id)));
  });
  router.get('/projects/:id/lead/queue', async (req, res) => {
    const id = project(param(req.params['id']));
    res.json(out(LeadQueueDtoSchema, await queue.queue(id)));
  });
  // An owner action waiting for a slot (lead decision on the P5 review, finding 1): withdrawn.
  // Registered before the request route, so `resumes` is never read as a request id.
  router.delete('/projects/:id/lead/queue/resumes/:resumeId', csrf, async (req, res) => {
    const id = project(param(req.params['id']));
    const dto = await queue
      .cancelResume(id, param(req.params['resumeId']))
      .catch((error: unknown) => refused(error));
    res.json(out(LeadQueueDtoSchema, dto));
  });
  router.delete('/projects/:id/lead/queue/:requestId', csrf, async (req, res) => {
    const id = project(param(req.params['id']));
    const dto = await queue
      .cancel(id, param(req.params['requestId']))
      .catch((error: unknown) => refused(error));
    res.json(out(LeadQueueDtoSchema, dto));
  });
  return router;
}
