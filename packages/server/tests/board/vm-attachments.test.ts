// Fake VM runtime and scripted fake adapters over a temp git repository: never sbx, claude or the
// Agent SDK. Synthetic data only.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { CSRF_HEADER } from '@acp/core/api';
import { AGENT_ATTACHMENTS_DIR } from '../../src/attachments/agent-copies.js';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import { git } from '../workspace/helpers.js';
import { setupBoard } from './helpers.js';
import { FILES } from './loop-helpers.js';

/*
 * ADR-0043 (proposed): a helper's attachment copies in a VM project are moved into its worktree
 * from a host-only stage folder, in one checked rename, as a new folder inside
 * `.acp-attachments/`; the app never writes them file by file through a folder an agent in the
 * VM could swap for a link. They are never sealed.
 */
describe('attachment copies in a VM project (ADR-0043)', () => {
  it('places a helper’s copies in a new folder under .acp-attachments, never sealed', async () => {
    const vm = fakeVmRuntime();
    const s = await setupBoard({ files: FILES, vm });
    const folder = s.enableVm();
    const ticket = await s.createTicket('Add dark mode');
    const notes = Buffer.from('Steps: open settings.\n', 'utf8');
    const attached = await request(s.app)
      .post(`/api/tickets/${ticket.id}/attachments`)
      .set(CSRF_HEADER, s.token)
      .set('Content-Type', 'text/plain')
      .set('X-Attachment-Name', encodeURIComponent('notes.txt'))
      .send(notes);
    expect(attached.status).toBe(201);
    await s.post(`/api/tickets/${ticket.id}/move`, { status: 'READY' });
    expect((await s.post(`/api/tickets/${ticket.id}/start`, {})).status).toBe(200);
    await s.settle();
    const lead = s.fake.agents.filter((a) => a.spec.kind === 'lead').at(-1);
    if (lead === undefined) throw new Error('no lead');
    lead.started();
    await s.settle();
    await lead.callLead('submit_plan', {
      summary: 'Add a theme toggle',
      steps: [{ title: 'Build the toggle', role: 'Builder', detail: 'In settings' }],
    });
    await s.settle();
    const plan = (await s.detail(ticket.id)).plans[0];
    await s.post(`/api/tickets/${ticket.id}/plans/${plan?.id ?? ''}/decision`, {
      decision: 'approve',
    });
    await s.settle();
    expect(await lead.callLead('start_agent', { role: 'Builder', task: 'Do it' })).toContain(
      'Started agent',
    );
    await s.settle();
    const worker = s.fake.workers().at(-1);
    if (worker === undefined) throw new Error('no worker');

    const parent = join(worker.spec.cwd, AGENT_ATTACHMENTS_DIR);
    const [placed, ...more] = readdirSync(parent);
    expect(more).toEqual([]);
    expect(placed).toMatch(/^[0-9a-f-]{36}$/);
    const copy = join(parent, placed ?? '', 'notes.txt');
    expect(worker.spec.prompt).toContain(copy);
    expect(readFileSync(copy).equals(notes)).toBe(true);
    expect(statSync(copy).mode & 0o777).toBe(0o444);
    expect(folder.length).toBeGreaterThan(0);
    expect(readdirSync(join(s.dataDir, 'vm-staging'))).toEqual([]);

    worker.started();
    await s.settle();
    writeFileSync(join(worker.spec.cwd, 'fixed.txt'), 'ok\n');
    worker.finish('success');
    await s.settle();
    // Whatever the seal made, on any branch: the copies are in no commit.
    const sealed = git(s.repo, 'log', '--all', '--name-only', '--format=');
    expect(sealed).toContain('fixed.txt');
    expect(sealed).not.toContain(AGENT_ATTACHMENTS_DIR);
  }, 60_000);
});
