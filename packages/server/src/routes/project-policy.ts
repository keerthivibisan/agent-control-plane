import express, { Router } from 'express';
import { ProjectPolicyDtoSchema, PutProjectPolicyRequestSchema } from '@acp/core/api';
import { requireCsrf } from '../control/csrf.js';
import type { ProjectPolicyService } from '../vm/project-policy-service.js';
import { out, param } from './respond.js';

/**
 * ADR-0043 §7 (proposed): the project's saved policy. Reading needs nothing; saving needs the
 * `X-ACP-CSRF` token like the rest of the control panel. Every answer is a `ProjectPolicyDto`.
 */
export function createProjectPolicyRouter(
  service: ProjectPolicyService,
  csrfToken: string,
): Router {
  const router = Router();
  const csrf = requireCsrf(csrfToken);
  // 100 hosts of at most 260 characters is about 27 KB.
  const json = express.json({ limit: '64kb' });
  router.get('/projects/:id/policy', async (req, res) => {
    res.json(out(ProjectPolicyDtoSchema, await service.get(param(req.params['id']))));
  });
  router.put('/projects/:id/policy', csrf, json, async (req, res) => {
    // A ZodError becomes a 400 in the error middleware.
    const body = PutProjectPolicyRequestSchema.parse(req.body);
    res.json(
      out(
        ProjectPolicyDtoSchema,
        await service.put(param(req.params['id']), body.policy, body.expectedSha256),
      ),
    );
  });
  return router;
}
