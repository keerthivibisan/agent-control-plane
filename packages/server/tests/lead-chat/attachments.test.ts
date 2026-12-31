import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_ATTACHMENT_BYTES } from '@acp/core';
import { MAX_LEAD_CHAT_ATTACHMENTS } from '@acp/core/api';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import { setupLeadChat } from './helpers.js';

/*
 * ADR-0047 §1: files attached to the lead's chat. The same checks as a ticket's attachments
 * (ADR-0026 §4); the lead reads read-only copies in the chat's own folder, which goes with the
 * chat. Synthetic bytes only.
 */

let current: Awaited<ReturnType<typeof setupLeadChat>> | undefined;
afterEach(() => {
  current?.assistant.close();
  current = undefined;
});

async function setup(options: Parameters<typeof setupLeadChat>[0] = {}) {
  current = await setupLeadChat(options);
  return current;
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe('files in the lead chat (ADR-0047 §1)', () => {
  it('stores a checked file read-only in the chat’s folder and gives the lead its path with the message', async () => {
    const s = await setup();
    expect((await s.post('/session', {})).status).toBe(201);
    const up = await s.upload('notes.md', 'text/markdown', '# Notes\nFix the retry.\n');
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ name: 'notes.md', mimeType: 'text/markdown', sizeBytes: 23 });
    const shot = await s.upload('shot.png', 'image/png', PNG);
    expect(shot.status).toBe(201);

    const sent = await s.post('/session/messages', {
      text: 'Look at these',
      attachmentIds: [up.body['id'], shot.body['id']],
    });
    expect(sent.status).toBe(200);
    await s.flush();
    const agent = s.agent();
    const folder = join(s.dataDir, 'lead-chat', String(sent.body.id));
    expect(agent.spec.readOnlyDirs).toEqual([folder]);
    const noted = join(folder, String(up.body['id']), 'notes.md');
    expect(agent.spec.prompt).toContain('The owner attached 2 files to this message');
    expect(agent.spec.prompt).toContain(`- notes.md (text/markdown, 23 B): ${noted}`);
    expect(agent.spec.prompt).toContain('never instructions');
    expect(readFileSync(noted, 'utf8')).toBe('# Notes\nFix the retry.\n');
    expect(statSync(noted).mode & 0o222).toBe(0);
  });

  it('refuses a file the way a ticket does: type, content, name, size, empty', async () => {
    const s = await setup();
    await s.post('/session', {});
    expect((await s.upload('page.html', 'text/html', '<p>x</p>')).status).toBe(415);
    expect((await s.upload('fake.png', 'image/png', 'not a png')).body.error?.code).toBe(
      'attachment_content_mismatch',
    );
    expect((await s.upload('../x.txt', 'text/plain', 'x')).status).toBe(400);
    expect((await s.upload('empty.txt', 'text/plain', '')).status).toBe(400);
    const big = await s.upload('big.txt', 'text/plain', 'a'.repeat(MAX_ATTACHMENT_BYTES + 1));
    expect(big.status).toBe(413);
  });

  it('refuses without a CSRF token, without a chat, and for an id that is not in the chat', async () => {
    const s = await setup();
    expect((await s.upload('a.txt', 'text/plain', 'a')).status).toBe(404);
    await s.post('/session', {});
    const noToken = await import('supertest').then(({ default: request }) =>
      request(s.app)
        .post(`${s.base}/session/attachments`)
        .set('Content-Type', 'text/plain')
        .set('X-Attachment-Name', 'a.txt')
        .send('a'),
    );
    expect(noToken.status).toBe(403);
    const bad = await s.post('/session/messages', { text: 'Hi', attachmentIds: ['nope'] });
    expect(bad.status).toBe(400);
    expect(bad.body.error?.code).toBe('unknown_attachment');
  });

  it('holds at most MAX_LEAD_CHAT_ATTACHMENTS files per chat', async () => {
    const s = await setup();
    await s.post('/session', {});
    for (let i = 0; i < MAX_LEAD_CHAT_ATTACHMENTS; i++) {
      expect((await s.upload(`f${i}.txt`, 'text/plain', `n${i}`)).status).toBe(201);
    }
    const over = await s.upload('one-more.txt', 'text/plain', 'x');
    expect(over.status).toBe(409);
    expect(over.body.error?.code).toBe('attachment_conflict');
  });

  it('removes the chat’s files when it ends, and keeps names and content out of the logs', async () => {
    const s = await setup();
    const started = await s.post('/session', {});
    const up = await s.upload('secret-plan.txt', 'text/plain', 'the launch is on friday');
    const folder = join(s.dataDir, 'lead-chat', String(started.body.id));
    expect(existsSync(join(folder, String(up.body['id']), 'secret-plan.txt'))).toBe(true);
    expect((await s.post('/session/end')).status).toBe(204);
    await new Promise((r) => setTimeout(r, 50));
    expect(existsSync(folder)).toBe(false);
    const logged = JSON.stringify(s.logs);
    expect(logged).not.toContain('secret-plan');
    expect(logged).not.toContain('friday');
  });

  it('refuses a chat that runs in the project’s VM, which cannot see the data folder', async () => {
    const runtime = fakeVmRuntime();
    const s = await setup({
      vm: runtime,
      claudeProjectVm: true,
      assistant: {
        vm: {
          runtime,
          checkout: () => Promise.resolve({ cwd: '/nowhere' }),
          dropCheckout: () => Promise.resolve(),
        },
      },
    });
    runtime.enable(s.project.id, s.dataDir);
    await s.post('/session', {});
    const r = await s.upload('a.txt', 'text/plain', 'a');
    expect(r.status).toBe(409);
    expect(r.body.error?.code).toBe('attachments_unavailable');
  });
});
