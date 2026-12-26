import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createSbxClient } from '../../src/vm/sbx-client.js';

/**
 * Runs the real `sbx` CLI and creates one real microVM. Opt in with ACP_SANDBOX_TESTS=1 on a
 * machine with Docker Sandboxes signed in. The first create may pull the image (minutes), so the
 * limits are long. The VM and its folder are removed in `afterAll`, even when a step fails.
 */
const enabled = process.env.ACP_SANDBOX_TESTS === '1';
const NAME = `acp-p-realtest-${randomBytes(4).toString('hex')}`;
const MEMORY_MIB = 1024;

describe.skipIf(!enabled)('createSbxClient (real sbx)', { timeout: 900_000 }, () => {
  const sbx = createSbxClient();
  // sbx mounts the folder at the same path, so use the real path (macOS /var is a symlink).
  const workspace = enabled ? realpathSync(mkdtempSync(join(tmpdir(), 'acp-sbx-real-'))) : '';

  afterAll(() => {
    // Argument array, no shell. A VM that is already gone makes this fail: that is fine.
    try {
      execFileSync('sbx', ['--no-input', 'rm', '--force', NAME], { stdio: 'ignore' });
    } catch {
      // Already removed by the test itself.
    }
    if (workspace !== '') rmSync(workspace, { recursive: true, force: true });
  });

  async function statusOf(): Promise<string | undefined> {
    const listed = await sbx.list();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return undefined;
    return listed.value.find((s) => s.name === NAME)?.status;
  }

  it('finds sbx', async () => {
    const result = await sbx.available();
    expect(result.ok).toBe(true);
  });

  it('creates, stops, starts and removes a VM, and list follows each step', async () => {
    expect(await statusOf()).toBeUndefined();

    expect(await sbx.create({ name: NAME, memoryMiB: MEMORY_MIB, workspace })).toEqual({
      ok: true,
      value: undefined,
    });
    expect(await statusOf()).toBe('running');
    const listed = await sbx.list();
    const created = listed.ok ? listed.value.find((s) => s.name === NAME) : undefined;
    expect(created?.workspaces).toContain(workspace);

    expect(await sbx.stop(NAME)).toEqual({ ok: true, value: undefined });
    expect(await statusOf()).toBe('stopped');
    // Stopping a stopped VM is still success.
    expect(await sbx.stop(NAME)).toEqual({ ok: true, value: undefined });

    expect(await sbx.start(NAME)).toEqual({ ok: true, value: undefined });
    expect(await statusOf()).toBe('running');

    expect(await sbx.remove(NAME)).toEqual({ ok: true, value: undefined });
    expect(await statusOf()).toBeUndefined();
    // Removing a VM that is gone is still success.
    expect(await sbx.remove(NAME)).toEqual({ ok: true, value: undefined });
  });
});
