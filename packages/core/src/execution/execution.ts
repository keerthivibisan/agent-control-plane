import { z } from 'zod';

/**
 * Where a project's harness setup steps and checks run (ADR-0041 §1): on the host, as ADR-0017 §3
 * describes, or each in a fresh Docker container. An owner-only project setting, stored by the app
 * (`project_execution`); never read from `.acp/harness.json`, which agents can edit.
 */

/** Resource limits for one container (ADR-0041 §4). */
export const ExecutionLimitsSchema = z.object({
  pids: z.number().int().min(64).max(4096),
  memoryMiB: z.number().int().min(256).max(65_536),
  cpus: z.number().min(0.5).max(64),
});
export type ExecutionLimits = z.infer<typeof ExecutionLimitsSchema>;

export const DEFAULT_EXECUTION_LIMITS: ExecutionLimits = { pids: 512, memoryMiB: 4096, cpus: 2 };

// The Docker image reference grammar (distribution/reference), narrowed: lowercase only, a
// registry host only with a dot, a port or as `localhost`, and only sha256 digests. Every part
// starts with a letter or digit, so a reference can never be read as a docker option.
const HOST = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const DOMAIN = `(?:(?:localhost|${HOST}(?:\\.${HOST})+)(?::[0-9]{1,5})?|${HOST}:[0-9]{1,5})`;
const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const IMAGE_REF = new RegExp(
  `^(?:${DOMAIN}/)?${COMPONENT}(?:/${COMPONENT})*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`,
);
export const MAX_IMAGE_REF_LENGTH = 255;

/** A Docker image reference such as `node:22` or `ghcr.io/acme/sandbox:1.2@sha256:…`. */
export const DockerImageRefSchema = z
  .string()
  .max(MAX_IMAGE_REF_LENGTH)
  .regex(IMAGE_REF, 'an image reference such as node:22 or ghcr.io/acme/sandbox:1.2');

/**
 * The network a container gets (ADR-0041 §4). Checks always get `none`; `bridge` is only for a
 * setup step that declares `network: true` while "Setup may use the network" is on.
 */
export const ContainerNetworkSchema = z.enum(['none', 'bridge']);
export type ContainerNetwork = z.infer<typeof ContainerNetworkSchema>;

export const ExecutionSettingsSchema = z.discriminatedUnion('backend', [
  z.object({ backend: z.literal('host') }),
  z.object({
    backend: z.literal('docker'),
    image: DockerImageRefSchema,
    limits: ExecutionLimitsSchema,
    /** What an allowed network setup step gets: `none` keeps even those steps offline. */
    network: ContainerNetworkSchema,
    /**
     * ADR-0045: keep a dependency cache between setup runs (setup steps only; checks never get
     * it). Absent means on, so a setting stored before it keeps working and gets the cache.
     */
    cacheDeps: z.boolean().optional(),
  }),
]);
export type ExecutionSettings = z.infer<typeof ExecutionSettingsSchema>;
export type DockerExecutionSettings = Extract<ExecutionSettings, { backend: 'docker' }>;

/** A project without a stored setting runs on the host, exactly as before ADR-0041. */
export const DEFAULT_EXECUTION: ExecutionSettings = { backend: 'host' };

/**
 * The network for one command in docker mode (ADR-0041 §4). `bridge` needs all three: a setup
 * step (never a check) that declares `network: true`, the project's `setupNetwork` switch on, and
 * the execution setting's `network` set to `bridge`. Anything else is `none`.
 */
export function containerNetworkFor(input: {
  kind: 'check' | 'setup';
  stepNetwork: boolean;
  setupNetworkAllowed: boolean;
  setting: ContainerNetwork;
}): ContainerNetwork {
  return input.kind === 'setup' &&
    input.stepNetwork &&
    input.setupNetworkAllowed &&
    input.setting === 'bridge'
    ? 'bridge'
    : 'none';
}
