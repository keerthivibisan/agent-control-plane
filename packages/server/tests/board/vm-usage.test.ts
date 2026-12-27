// Fake VM runtime and scripted fake adapter over a temp git repository: never sbx, claude or the
// Agent SDK. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { createRepositories } from '@acp/db';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import { setupBoard } from './helpers.js';
import { FILES, approved } from './loop-helpers.js';

/*
 * ADR-0043 §6: the host reads no file of a VM agent's config folder (its transcripts included: an
 * agent there can swap any folder for a link), so a Claude agent in a VM has its usage recorded
 * from the managed stream, through the same pipeline and the same dedup as Codex. A Claude agent
 * on the host is still left to transcript observation.
 */

describe('usage of a Claude agent in a VM (ADR-0043 §6)', () => {
  it('is recorded from the stream: one record per message id, null stays null', async () => {
    const vm = fakeVmRuntime();
    const s = await setupBoard({ files: FILES, vm });
    s.enableVm();
    const { lead } = await approved(s);
    await lead.callLead('start_agent', { role: 'Builder', task: 'Do it' });
    await s.settle();
    const worker = s.fake.workers().at(-1);
    if (worker === undefined) throw new Error('no worker');
    expect(worker.spec.vm).toBeDefined();
    worker.started('sess-vm', 'claude-test');
    // Streamed frames of one message carry growing usage; the record keeps the largest output.
    worker.usage('msg-vm-1', { input: 10, output: 1, cacheCreation: null, cacheRead: 5 });
    worker.usage('msg-vm-1', { input: 10, output: 40, cacheCreation: null, cacheRead: 5 });
    await s.settle();

    const db = createRepositories(s.db);
    const record = db.usage.getRecord('claude-code', 'msg-vm-1');
    expect(record).toMatchObject({
      provider: 'claude-code',
      model: 'claude-test',
      source: 'managed',
      provenance: 'observed',
    });
    expect(record?.tokens).toEqual({ input: 10, output: 40, cacheCreation: null, cacheRead: 5 });
  });

  it('a Claude agent on the host is still left to transcript observation', async () => {
    const s = await setupBoard({ files: FILES, vm: fakeVmRuntime() });
    const { lead } = await approved(s);
    await lead.callLead('start_agent', { role: 'Builder', task: 'Do it' });
    await s.settle();
    const worker = s.fake.workers().at(-1);
    expect(worker?.spec.vm).toBeUndefined();
    worker?.started('sess-host', 'claude-test');
    worker?.usage('msg-host-1', { input: 1, output: 1, cacheCreation: null, cacheRead: null });
    await s.settle();
    expect(createRepositories(s.db).usage.getRecord('claude-code', 'msg-host-1')).toBeUndefined();
  });
});
