// Fake VM runtime, scripted fake agents, a temp git repository: never sbx or claude.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import { setupBoard } from './helpers.js';
import { FILES, approved, run } from './loop-helpers.js';
import { ConflictResolutionViewDtoSchema } from '@acp/core/api';
import { git } from '../workspace/helpers.js';
import { writeFileSync } from 'node:fs';

/*
 * ADR-0043 (proposed) with ADR-0030: after a crash, the recovery of an interrupted conflict
 * resolution discards the resolver's worktree. In a VM project whose VM was not confirmed stopped
 * at start-up, an agent from before the crash may still work in that folder, so it is left alone
 * (like every other start-up sweep) and removed at a later start.
 */

async function crashedDuringResolution() {
  const vm = fakeVmRuntime();
  const first = await setupBoard({ files: FILES, vm });
  const folder = first.enableVm();
  const { ticket: _ticket, runId, lead } = await approved(first, { reviewer: 'lead' });
  expect(await lead.callLead('start_agent', { role: 'Builder', task: 'Build' })).toContain(
    'Started agent',
  );
  await first.settle();
  const worker = first.fake.workers().at(-1);
  if (worker === undefined) throw new Error('no worker');
  worker.started();
  await first.settle();
  writeFileSync(join(worker.spec.cwd, 'src/app.ts'), 'ticket\n');
  writeFileSync(join(worker.spec.cwd, 'fixed.txt'), 'ok\n');
  worker.finish('success');
  await first.settle();
  await lead.callLead('merge_change', { agentId: worker.id });
  await lead.callLead('request_review', {});
  await first.settle();
  writeFileSync(join(first.repo, 'src/app.ts'), 'owner\n');
  git(first.repo, 'add', '--all');
  git(first.repo, 'commit', '--quiet', '-m', 'owner work');
  expect((await first.post(`/api/runs/${runId}/conflict-resolution`, {})).status).toBe(200);
  await first.settle();
  const resolver = first.fake
    .workers()
    .filter((w) => w.spec.prompt.startsWith('Resolve a merge conflict'))
    .at(-1);
  if (resolver === undefined) throw new Error('no resolver');
  resolver.started();
  await first.settle();
  const path = join(folder, 'worktrees', runId, resolver.id);
  expect(existsSync(path)).toBe(true);
  return { first, vm, runId, path, resolverId: resolver.id };
}

async function restart(c: Awaited<ReturnType<typeof crashedDuringResolution>>, sweepable: boolean) {
  const vmSweep = { prepare: () => Promise.resolve(), sweepable: () => sweepable };
  const second = await setupBoard({
    files: FILES,
    vm: c.vm,
    reopen: { dbPath: c.first.dbPath, dataDir: c.first.dataDir, repo: c.first.repo },
    control: { vmSweep },
  });
  await second.settle();
  const view = ConflictResolutionViewDtoSchema.parse(
    (await second.get(`/api/runs/${c.runId}/conflict-resolution`)).body,
  );
  return { second, view };
}

describe('recovery of an interrupted conflict resolution in a VM project (ADR-0043)', () => {
  it('leaves the resolver worktree alone when the project VM was not confirmed stopped', async () => {
    const c = await crashedDuringResolution();
    const { second, view } = await restart(c, false);
    // The operation still ends as interrupted, nothing is relaunched, and no change is merged.
    expect(view.operation?.state).toBe('interrupted');
    expect(second.fake.agents).toEqual([]);
    expect((await run(second, c.runId)).changes?.some((x) => x.state === 'needs-owner')).toBe(
      false,
    );
    // The folder of a VM that may still run an agent is not touched.
    expect(existsSync(c.path)).toBe(true);
  }, 90_000);

  it('discards the resolver worktree when the project VM is stopped', async () => {
    const c = await crashedDuringResolution();
    const { view } = await restart(c, true);
    expect(view.operation?.state).toBe('interrupted');
    expect(existsSync(c.path)).toBe(false);
  }, 90_000);
});
