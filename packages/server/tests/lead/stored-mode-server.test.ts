// Scripted fake adapter, temp repository and data folder: never sbx, claude or the Agent SDK.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultProjectWorkflow } from '@acp/core';
import { CSRF_HEADER, TicketDetailDtoSchema, TicketDtoSchema } from '@acp/core/api';
import { createOrchestrationRepositories, openDatabase } from '@acp/db';
import { silentLogger } from '../../src/logger.js';
import { createFakeManagedAdapter } from '../control/fake-adapter.js';
import {
  boot,
  makeRepo,
  makeTempDir,
  registerProject,
  waitFor,
} from '../verification/control/harness.js';

/*
 * ADR-0044 §6, §8 step 4 through `startServer` with the dispatch flag off (the default): a run
 * whose stored mode is `standing` never gets a lead session of its own, because the service reads
 * the stored mode whether or not the standing lead is wired.
 */

describe('a stored standing run with dispatch off', () => {
  it('starts no lead of its own when its plan is approved', async () => {
    const fake = createFakeManagedAdapter();
    const dataDir = makeTempDir('acp-stored-mode-');
    const server = await boot({
      mode: 'live',
      dataDir,
      claudeDir: makeTempDir('acp-stored-mode-claude-'),
      adapter: fake.adapter,
      logger: silentLogger,
    });
    try {
      const project = await registerProject(server, 'web', makeRepo());
      // A separate planner: the lead would start only after the owner approves the plan.
      const wf = await fetch(`${server.base}/api/projects/${project.id}/workflow`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: server.csrf },
        body: JSON.stringify({
          plannerMode: 'separate',
          stages: defaultProjectWorkflow('x', '2026-10-16T09:00:00.000Z').stages,
        }),
      });
      expect(wf.status).toBe(200);
      const created = await server.post(`/api/projects/${project.id}/tickets`, { title: 'Work' });
      const ticketId = TicketDtoSchema.parse(created.body).id;
      await server.post(`/api/tickets/${ticketId}/move`, { status: 'READY' });
      expect((await server.post(`/api/tickets/${ticketId}/start`, {})).status).toBe(200);
      const planner = await waitFor(
        () => fake.agents.find((a) => a.spec.kind === 'planner'),
        'the planner',
      );

      // The database holds a standing run: made so by an earlier start with the flag on.
      const db = openDatabase(join(dataDir, 'acp.sqlite'));
      try {
        const runs = createOrchestrationRepositories(db).runs;
        const run = runs.list().find((r) => r.ticketId === ticketId);
        if (run === undefined) throw new Error('the ticket has no run');
        expect(runs.setLeadMode(run.id, 'standing')).toBe(true);
      } finally {
        db.close();
      }

      planner.started();
      await planner.callLead('submit_plan', {
        summary: 'Add a theme toggle',
        steps: [{ title: 'Build the toggle', role: 'Builder', detail: 'In settings' }],
      });
      const plan = await waitFor(async () => {
        const detail = TicketDetailDtoSchema.parse(
          (await server.get(`/api/tickets/${ticketId}`)).body,
        );
        return detail.plans[0];
      }, 'the plan');
      expect(
        (
          await server.post(`/api/tickets/${ticketId}/plans/${plan.id}/decision`, {
            decision: 'approve',
          })
        ).status,
      ).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(fake.agents.filter((a) => a.spec.kind === 'lead')).toHaveLength(0);
    } finally {
      await server.server.close();
    }
  }, 60_000);
});
