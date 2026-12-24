// Fake VM runtime and scripted fake adapters over a temp git repository: never sbx, claude or the
// Agent SDK. The setup step and the check are tiny synthetic node scripts.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPathInside } from '@acp/core';
import { createWorkspaceManager } from '../../src/workspace/index.js';
import { fakeVmRuntime } from '../control/vm-helpers.js';
import { tempDir } from '../workspace/helpers.js';
import { emulatedVm } from '../workspace/vm-reach.js';
import { setupBoard } from './helpers.js';

/*
 * ADR-0043 (proposed): a VM project's setup steps and checks never run in a folder its VM can
 * write (an agent there could change the scripts between the seal and the run). They run in a
 * host-only checkout of the commit, outside `<dataDir>/projects/`, removed afterwards; the setup's
 * declared outputs are then moved into the helper's worktree. A project without a VM is unchanged.
 */

function harnessFiles(marks: string): Record<string, string> {
  const setupLog = JSON.stringify(join(marks, 'setup.log'));
  const checkLog = JSON.stringify(join(marks, 'check.log'));
  return {
    'README.md': 'x\n',
    '.acp/harness.json': JSON.stringify({
      version: 1,
      setup: [
        {
          id: 'prepare',
          name: 'Prepare',
          argv: ['node', 'prepare.mjs'],
          timeoutSec: 30,
          outputs: ['prepared'],
        },
      ],
      checks: [
        {
          id: 'test',
          name: 'Unit tests',
          argv: ['node', 'check.mjs'],
          timeoutSec: 30,
          required: true,
        },
      ],
    }),
    'prepare.mjs': `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
appendFileSync(${setupLog}, process.cwd() + '\\n');
mkdirSync('prepared', { recursive: true });
writeFileSync('prepared/made.txt', 'made\\n');
`,
    'check.mjs': `import { appendFileSync, existsSync } from 'node:fs';
appendFileSync(${checkLog}, process.cwd() + '\\n');
process.exit(existsSync('fixed.txt') ? 0 : 1);
`,
  };
}

const lines = (path: string) =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
    : [];

async function helper(vm: boolean) {
  const marks = tempDir('acp-vmchecks-marks-');
  const fakeVm = vm ? fakeVmRuntime() : undefined;
  const s = await setupBoard({
    files: harnessFiles(marks),
    ...(fakeVm !== undefined && { vm: fakeVm }),
  });
  const folder = vm ? s.enableVm() : null;
  const { ticket } = await s.startTicket();
  await s.submitPlan();
  const plan = (await s.detail(ticket.id)).plans[0];
  await s.post(`/api/tickets/${ticket.id}/plans/${plan?.id ?? ''}/decision`, {
    decision: 'approve',
  });
  await s.settle();
  await s.fake.lead().callLead('start_agent', { role: 'Builder', task: 'Build it' });
  await s.settle();
  const worker = s.fake.workers()[0];
  if (worker === undefined) throw new Error('no worker');
  worker.started();
  await s.settle();
  const runId = (await s.detail(ticket.id)).currentRun?.id ?? '';
  const ws = await s.control.agentWorkspace(runId, worker.id);
  if (ws === undefined) throw new Error('no workspace');
  return { s, marks, folder, runId, worker, ws };
}

describe('setup and checks of a VM project (ADR-0043)', () => {
  it('run in a host-only checkout of the commit, never in the VM folder', async () => {
    const { s, marks, folder, runId, worker, ws } = await helper(true);
    if (folder === null) throw new Error('no VM folder');
    expect(isPathInside(folder, ws.path)).toBe(true);

    // Setup ran outside the VM folder; its declared output was moved into the worktree.
    const setupAt = lines(join(marks, 'setup.log'));
    expect(setupAt).toHaveLength(1);
    expect(isPathInside(join(s.dataDir, 'projects'), setupAt[0] ?? '')).toBe(false);
    expect(isPathInside(join(s.dataDir, 'ticket-checkouts'), setupAt[0] ?? '')).toBe(true);
    expect(readFileSync(join(ws.cwd, 'prepared', 'made.txt'), 'utf8')).toBe('made\n');

    // The agent (in the VM) changes the check script after sealing: the host never runs that.
    const manager = createWorkspaceManager({
      dataDir: s.dataDir,
      git: s.git,
      projectRootOf: (id) => (id === s.project.id ? folder : undefined),
      vmReach: emulatedVm((id) => (id === s.project.id ? folder : undefined)),
    });
    writeFileSync(join(ws.cwd, 'fixed.txt'), 'ok\n');
    const sealed = await manager.seal(ws);
    writeFileSync(
      join(ws.cwd, 'check.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(marks, 'pwned'))}, 'x');\n`,
    );

    const results = await s.checks.runOnCommit(runId, worker.id, sealed.headCommit);

    expect(results).toMatchObject([{ status: 'passed', commit: sealed.headCommit }]);
    expect(existsSync(join(marks, 'pwned'))).toBe(false);
    const checkAt = lines(join(marks, 'check.log'));
    expect(checkAt).toHaveLength(1);
    expect(isPathInside(join(s.dataDir, 'projects'), checkAt[0] ?? '')).toBe(false);
    // The commit's checkout was set up again and removed afterwards.
    expect(lines(join(marks, 'setup.log'))).toHaveLength(2);
    const checkouts = join(s.dataDir, 'ticket-checkouts', runId);
    expect(existsSync(checkouts) ? readdirSync(checkouts) : []).toEqual([]);
  }, 60_000);

  it('a project without a VM keeps setup and checks in the worktree', async () => {
    const { marks, runId, worker, ws, s } = await helper(false);
    expect(lines(join(marks, 'setup.log'))).toEqual([ws.cwd]);
    const manager = createWorkspaceManager({ dataDir: s.dataDir, git: s.git });
    writeFileSync(join(ws.cwd, 'fixed.txt'), 'ok\n');
    const sealed = await manager.seal(ws);
    await s.checks.runOnCommit(runId, worker.id, sealed.headCommit);
    expect(lines(join(marks, 'check.log'))).toEqual([ws.cwd]);
  }, 60_000);
});
