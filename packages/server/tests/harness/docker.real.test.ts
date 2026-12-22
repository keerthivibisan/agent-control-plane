import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { createDockerClient } from '../../src/harness/docker.js';

/**
 * Runs the real `docker` CLI. Opt in with ACP_DOCKER_TESTS=1 and a Docker daemon; the image must
 * already be present (nothing is pulled).
 */
const IMAGE = process.env.ACP_DOCKER_TEST_IMAGE ?? 'alpine:3';
const PROJECT = 'acp-real-test-project';

/** A stopped container with these labels; argv only, no shell. */
function create(labels: string[]): string {
  const args = ['create', '--pull', 'never', ...labels.flatMap((l) => ['--label', l]), IMAGE];
  return execFileSync('docker', [...args, 'true'], { encoding: 'utf8' }).trim();
}

function exists(id: string): boolean {
  const out = execFileSync('docker', ['ps', '--all', '--no-trunc', '--format', '{{.ID}}'], {
    encoding: 'utf8',
  });
  return out.split('\n').includes(id);
}

describe.skipIf(process.env.ACP_DOCKER_TESTS !== '1')('createDockerClient (real docker)', () => {
  const docker = createDockerClient();

  it('finds a running daemon', async () => {
    const result = await docker.available();
    expect(result.ok).toBe(true);
  });

  it('sees the test image as present', async () => {
    expect(await docker.imageExists(IMAGE)).toBe('present');
  });

  it('sees an unknown image as missing', async () => {
    expect(await docker.imageExists('acp-surely-missing-image:0')).toBe('missing');
  });

  it("sweeps its own projects' containers and leaves the rest", async () => {
    const ours = create([`acp.project=${PROJECT}`]);
    const other = create(['acp.project=some-other-data-folder']);
    try {
      expect(await docker.sweep(new Set([PROJECT]))).toEqual({ removed: 1 });
      expect(exists(ours)).toBe(false);
      expect(exists(other)).toBe(true);
    } finally {
      for (const id of [ours, other]) {
        try {
          execFileSync('docker', ['rm', '-f', '--', id], { stdio: 'ignore' });
        } catch {
          // Already removed by the sweep.
        }
      }
    }
  });

  it('treats killing and removing a container that is not there as done', async () => {
    expect(await docker.kill('acp-check-real-test-absent')).toBe(true);
    expect(await docker.remove('acp-check-real-test-absent')).toBe(true);
  });
});
