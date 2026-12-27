import { describe, expect, it } from 'vitest';
import { TicketDtoSchema } from '@acp/core/api';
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
 * ADR-0044 §8 step 3 through `startServer`: the run's agents and the project assistant's chats
 * take their slots from the one scheduler the composition root makes, so three sessions of
 * different kinds fill the machine and a fourth waits. Fake adapter, temp repositories.
 */

describe('one session scheduler across the server', () => {
  it('a run’s lead waits while two assistant chats and another lead use the three slots', async () => {
    const fake = createFakeManagedAdapter();
    const server = await boot({
      mode: 'live',
      dataDir: makeTempDir('acp-slots-server-'),
      claudeDir: makeTempDir('acp-slots-claude-'),
      adapter: fake.adapter,
      logger: silentLogger,
    });
    try {
      const [a, b, c] = await Promise.all(
        ['alpha', 'beta', 'gamma'].map((name) => registerProject(server, name, makeRepo())),
      );
      if (a === undefined || b === undefined || c === undefined) throw new Error('no project');
      const chat = async (projectId: string) => {
        const base = `/api/projects/${projectId}/assistant`;
        expect((await server.post(`${base}/session`, {})).status).toBe(201);
        expect((await server.post(`${base}/session/messages`, { text: 'Hello' })).status).toBe(200);
      };
      const startTicket = async (projectId: string) => {
        const created = await server.post(`/api/projects/${projectId}/tickets`, { title: 'Work' });
        const id = TicketDtoSchema.parse(created.body).id;
        await server.post(`/api/tickets/${id}/move`, { status: 'READY' });
        expect((await server.post(`/api/tickets/${id}/start`, {})).status).toBe(200);
      };
      const leads = () => fake.agents.filter((x) => x.spec.kind === 'lead');
      const assistants = () => fake.agents.filter((x) => x.spec.kind === 'assistant');

      await chat(a.id);
      await chat(b.id);
      expect(assistants()).toHaveLength(2);
      await startTicket(c.id);
      await waitFor(() => (leads().length === 1 ? true : undefined), 'the first lead');

      // The machine is full: this lead is accepted (the ticket starts) but has no process yet.
      await startTicket(a.id);
      await new Promise((r) => setTimeout(r, 150));
      expect(leads()).toHaveLength(1);

      // One chat ends: its slot goes to the waiting lead.
      expect((await server.post(`/api/projects/${b.id}/assistant/session/end`, {})).status).toBe(
        204,
      );
      await waitFor(() => (leads().length === 2 ? true : undefined), 'the second lead');
    } finally {
      await server.server.close();
    }
  }, 60_000);
});
