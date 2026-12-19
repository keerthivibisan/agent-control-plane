import { describe, expect, it } from 'vitest';
import {
  containerNetworkFor,
  DEFAULT_EXECUTION,
  DEFAULT_EXECUTION_LIMITS,
  ExecutionSettingsSchema,
  HarnessManifestSchema,
  HarnessStatusSchema,
} from '../src/index.js';

describe('HarnessStatusSchema execution (ADR-0041 §7)', () => {
  const base = { state: 'ready', checkedAt: '2026-12-20T10:00:00.000Z', problems: [], checks: [] };

  it('is optional, so statuses from servers before it still parse', () => {
    expect(HarnessStatusSchema.parse(base)).not.toHaveProperty('execution');
  });

  it('holds the host backend, or docker with readiness and a reason', () => {
    for (const execution of [
      { backend: 'host' },
      { backend: 'docker', image: 'node:22', ready: true },
      { backend: 'docker', image: 'node:22', ready: false, problem: 'Docker is not running.' },
    ]) {
      expect(HarnessStatusSchema.parse({ ...base, execution }).execution).toEqual(execution);
    }
  });

  it('refuses a docker status without readiness or with a hostile image', () => {
    for (const execution of [
      { backend: 'docker', image: 'node:22' },
      { backend: 'docker', image: '--privileged', ready: true },
      { backend: 'podman' },
    ]) {
      expect(HarnessStatusSchema.safeParse({ ...base, execution }).success).toBe(false);
    }
  });
});

/* ADR-0041 §1, §4: the owner's execution setting and the network a container gets. */

const docker = {
  backend: 'docker',
  image: 'ghcr.io/acme/acp-sandbox:1.2',
  limits: DEFAULT_EXECUTION_LIMITS,
  network: 'none',
} as const;

describe('ExecutionSettingsSchema (ADR-0041 §1)', () => {
  it('defaults to the host backend, which needs nothing else', () => {
    expect(DEFAULT_EXECUTION).toEqual({ backend: 'host' });
    expect(ExecutionSettingsSchema.parse({ backend: 'host' })).toEqual({ backend: 'host' });
  });

  it('accepts a docker setting and drops fields the host backend does not have', () => {
    expect(ExecutionSettingsSchema.parse(docker)).toEqual(docker);
    expect(ExecutionSettingsSchema.parse({ backend: 'host', image: 'node:22' })).toEqual({
      backend: 'host',
    });
  });

  it('needs an image, limits and a network for docker', () => {
    const { image: _image, ...noImage } = docker;
    const { limits: _limits, ...noLimits } = docker;
    const { network: _network, ...noNetwork } = docker;
    for (const value of [noImage, noLimits, noNetwork]) {
      expect(ExecutionSettingsSchema.safeParse(value).success).toBe(false);
    }
  });

  it('refuses an unknown backend, a hostile image and limits out of range', () => {
    for (const value of [
      { backend: 'podman' },
      {},
      { ...docker, image: '--privileged' },
      { ...docker, image: 'alpine;id' },
      { ...docker, network: 'host' },
      { ...docker, limits: { ...DEFAULT_EXECUTION_LIMITS, pids: 10 } },
      { ...docker, limits: { ...DEFAULT_EXECUTION_LIMITS, memoryMiB: 100_000 } },
      { ...docker, limits: { ...DEFAULT_EXECUTION_LIMITS, cpus: 0.1 } },
    ]) {
      expect(ExecutionSettingsSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it('cannot be set from .acp/harness.json', () => {
    const manifest = HarnessManifestSchema.parse({
      version: 1,
      checks: [
        { id: 'test', name: 'Test', argv: ['pnpm', 'test'], timeoutSec: 60, required: true },
      ],
      execution: docker,
      image: 'evil/image',
      backend: 'docker',
    });
    expect(manifest).not.toHaveProperty('execution');
    expect(manifest).not.toHaveProperty('image');
    expect(manifest).not.toHaveProperty('backend');
  });
});

describe('containerNetworkFor (ADR-0041 §4)', () => {
  const allowed = { stepNetwork: true, setupNetworkAllowed: true, setting: 'bridge' } as const;

  it('gives bridge only to a network setup step with the switch on and the setting at bridge', () => {
    expect(containerNetworkFor({ kind: 'setup', ...allowed })).toBe('bridge');
  });

  it('gives none to checks, always', () => {
    expect(containerNetworkFor({ kind: 'check', ...allowed })).toBe('none');
  });

  it('gives none when any condition is missing', () => {
    expect(containerNetworkFor({ kind: 'setup', ...allowed, stepNetwork: false })).toBe('none');
    expect(containerNetworkFor({ kind: 'setup', ...allowed, setupNetworkAllowed: false })).toBe(
      'none',
    );
    expect(containerNetworkFor({ kind: 'setup', ...allowed, setting: 'none' })).toBe('none');
  });
});
