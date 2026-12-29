import express, { Router } from 'express';
import {
  PlaybookDtoSchema,
  PlaybookListDtoSchema,
  ProjectWorkflowDtoSchema,
  ValidateWorkflowGraphResultDtoSchema,
  WorkflowGraphDtoSchema,
} from '@acp/core/api';
import { requireCsrf } from '../control/csrf.js';
import type { WorkflowService } from '../workflow/service.js';
import { out, param } from './respond.js';

/**
 * Workflow routes (docs/history/redesign/README.md §4.2, §6; ADR-0023 graphs). Thin: parse, call
 * the workflow service, send the response parsed by its `@acp/core/api` DTO. Mutations (and the
 * validate POST) need the `X-ACP-CSRF` token (ADR-0013 §6).
 */
export function createWorkflowRouter(workflow: WorkflowService, csrfToken: string): Router {
  const router = Router();
  const csrf = requireCsrf(csrfToken);
  const json = express.json({ limit: '16kb' });
  // A graph holds up to 40 blocks with their descriptions and 120 links.
  const graphJson = express.json({ limit: '256kb' });

  router.get('/projects/:id/workflow', async (req, res) => {
    res.json(out(ProjectWorkflowDtoSchema, await workflow.get(param(req.params['id']))));
  });
  router.put('/projects/:id/workflow', csrf, json, async (req, res) => {
    const dto = await workflow.put(param(req.params['id']), req.body);
    res.json(out(ProjectWorkflowDtoSchema, dto));
  });

  router.get('/projects/:id/workflow-graph', async (req, res) => {
    res.json(out(WorkflowGraphDtoSchema, await workflow.getGraph(param(req.params['id']))));
  });
  router.put('/projects/:id/workflow-graph', csrf, graphJson, async (req, res) => {
    const dto = await workflow.putGraph(param(req.params['id']), req.body);
    res.json(out(WorkflowGraphDtoSchema, dto));
  });
  router.post('/projects/:id/workflow-graph/validate', csrf, graphJson, async (req, res) => {
    const dto = await workflow.validateGraph(param(req.params['id']), req.body);
    res.json(out(ValidateWorkflowGraphResultDtoSchema, dto));
  });

  // ADR-0046 step C: the project's playbooks. The owner's actions only (CSRF on every write);
  // no agent tool reaches these routes.
  const playbooks = workflow.playbooks;
  const projectOf = (req: { params: Record<string, string | string[] | undefined> }) =>
    param(req.params['id']);
  const playbookOf = (req: { params: Record<string, string | string[] | undefined> }) =>
    param(req.params['playbookId']);

  router.get('/projects/:id/playbooks', async (req, res) => {
    res.json(out(PlaybookListDtoSchema, await playbooks.list(projectOf(req))));
  });
  router.post('/projects/:id/playbooks', csrf, graphJson, async (req, res) => {
    res.status(201).json(out(PlaybookDtoSchema, await playbooks.create(projectOf(req), req.body)));
  });
  router.get('/projects/:id/playbooks/:playbookId', (req, res) => {
    res.json(out(PlaybookDtoSchema, playbooks.get(projectOf(req), playbookOf(req))));
  });
  router.patch('/projects/:id/playbooks/:playbookId', csrf, json, (req, res) => {
    const dto = playbooks.update(projectOf(req), playbookOf(req), req.body);
    res.json(out(PlaybookDtoSchema, dto));
  });
  router.delete('/projects/:id/playbooks/:playbookId', csrf, (req, res) => {
    playbooks.remove(projectOf(req), playbookOf(req));
    res.status(204).end();
  });
  router.put('/projects/:id/playbooks/:playbookId/types', csrf, json, (req, res) => {
    const dto = playbooks.setTypes(projectOf(req), playbookOf(req), req.body);
    res.json(out(PlaybookDtoSchema, dto));
  });
  router.post('/projects/:id/playbooks/:playbookId/default', csrf, (req, res) => {
    res.json(out(PlaybookDtoSchema, playbooks.setDefault(projectOf(req), playbookOf(req))));
  });
  // The editor reads and saves one playbook's graph in the shape of the workflow-graph routes.
  router.get('/projects/:id/playbooks/:playbookId/graph', async (req, res) => {
    res.json(
      out(WorkflowGraphDtoSchema, await playbooks.getGraph(projectOf(req), playbookOf(req))),
    );
  });
  router.put('/projects/:id/playbooks/:playbookId/graph', csrf, graphJson, async (req, res) => {
    const dto = await playbooks.putGraph(projectOf(req), playbookOf(req), req.body);
    res.json(out(WorkflowGraphDtoSchema, dto));
  });

  return router;
}
