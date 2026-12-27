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

  /* ADR-0045: the cache volumes, on a throwaway project id; every volume made here is removed. */
  describe('dependency cache volumes', () => {
    const KEYS = ['00000000000000a1', '00000000000000a2', '00000000000000a3'];
    const vol = (project: string, key: string) => `acp-deps-${project}-${key}`;
    const labelsOf = (name: string): string =>
      execFileSync('docker', ['volume', 'inspect', '--format', '{{json .Labels}}', '--', name], {
        encoding: 'utf8',
      }).trim();
    const volumeExists = (name: string): boolean => {
      try {
        execFileSync('docker', ['volume', 'inspect', '--', name], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    };
    const dropAll = (names: string[]): void => {
      for (const name of names) {
        try {
          execFileSync('docker', ['volume', 'rm', '-f', '--', name], { stdio: 'ignore' });
        } catch {
          // Already gone.
        }
      }
    };

    it('makes a labelled volume the step user can write to, sweeps to the newest two and removes all', async () => {
      const mine = KEYS.map((k) => vol(PROJECT, k));
      // Another project's volume, with its own labels, that must survive everything below.
      const foreign = vol('acp-real-test-other', KEYS[0] ?? '');
      execFileSync('docker', [
        'volume',
        'create',
        '--label',
        'acp.project=acp-real-test-other',
        '--label',
        'acp.kind=deps',
        '--',
        foreign,
      ]);
      try {
        for (const volume of mine) {
          expect(
            await docker.prepareDepVolume({
              projectId: PROJECT,
              volume,
              image: IMAGE,
              user: { uid: 1234, gid: 1234 },
              name: `acp-check-real-init-${volume.slice(-4)}`,
            }),
          ).toBe(true);
          const labels = JSON.parse(labelsOf(volume)) as Record<string, string>;
          expect(labels).toMatchObject({ 'acp.project': PROJECT, 'acp.kind': 'deps' });
        }
        // The step's user (not root) can create files in the volume.
        execFileSync(
          'docker',
          [
            'run',
            '--rm',
            '--pull',
            'never',
            '--network',
            'none',
            '--user',
            '1234:1234',
            '--mount',
            `type=volume,source=${mine[0] ?? ''},target=/acp-cache`,
            IMAGE,
            'touch',
            '/acp-cache/probe',
          ],
          { stdio: 'ignore' },
        );

        const used: Record<string, string> = {
          [mine[0] ?? '']: '2026-12-01T00:00:00.000Z',
          [mine[1] ?? '']: '2026-12-03T00:00:00.000Z',
          [mine[2] ?? '']: '2026-12-02T00:00:00.000Z',
        };
        const swept = await docker.sweepDepVolumes(PROJECT, (n) => used[n] ?? null, 2);
        expect(swept.removed).toEqual([mine[0]]);
        expect(volumeExists(mine[0] ?? '')).toBe(false);
        expect(volumeExists(foreign)).toBe(true);

        const gone = await docker.removeDepVolumes(PROJECT);
        expect(gone.removed.sort()).toEqual([mine[1], mine[2]].sort());
        expect(volumeExists(foreign)).toBe(true);
      } finally {
        dropAll([...mine, foreign]);
      }
    });
  });
});
