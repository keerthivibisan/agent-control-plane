import { DockerArgvError } from './docker-argv-error.js';
import { ContainerNetworkSchema, type ExecutionSettings } from './execution.js';

/**
 * The dependency cache of setup steps on the docker backend (ADR-0045). Pure: names, labels, argument
 * arrays and the rule that picks which files decide the cache key. Reading files, hashing and
 * running `docker` are the server's. Nothing here is ever shell text.
 */

/** Where the volume is mounted in a setup step's container. */
export const DEP_CACHE_MOUNT = '/acp-cache';

/**
 * The cache locations of the common package managers, all inside the volume. Names and values are
 * fixed, so a project cannot choose them; each goes to docker as one `--env NAME=value` argument.
 */
export const DEP_CACHE_ENV: readonly (readonly [name: string, value: string])[] = [
  ['XDG_CACHE_HOME', `${DEP_CACHE_MOUNT}/xdg`],
  ['npm_config_cache', `${DEP_CACHE_MOUNT}/npm`],
  ['npm_config_store_dir', `${DEP_CACHE_MOUNT}/pnpm-store`],
  ['PIP_CACHE_DIR', `${DEP_CACHE_MOUNT}/pip`],
  ['CARGO_HOME', `${DEP_CACHE_MOUNT}/cargo`],
  ['GOMODCACHE', `${DEP_CACHE_MOUNT}/go`],
];

/** How many volumes of one project the sweep keeps (the newest by last use). */
export const DEP_CACHE_KEEP = 2;

/** Hex characters of the lockfiles' sha256 that go into the volume name. */
export const DEP_CACHE_KEY_LENGTH = 16;

/** The labels on each volume; the sweep lists by them, and the name check still applies. */
export const DEP_VOLUME_KIND = 'deps';
export const DEP_VOLUME_PREFIX = 'acp-deps-';

const KEY = new RegExp(`^[0-9a-f]{${DEP_CACHE_KEY_LENGTH}}$`);
// Letters, digits, `.`, `_` and `-`, starting with a letter or digit: valid in a volume name and
// in a label value, and never read as an option.
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'Cargo.lock',
  'go.sum',
  'Gemfile.lock',
]);

/** A lockfile at the repository root: the fixed names, or `requirements*.txt`. */
export function isLockfileName(name: string): boolean {
  if (LOCKFILE_NAMES.has(name)) return true;
  return (
    name.startsWith('requirements') &&
    name.endsWith('.txt') &&
    // Only a plain file name: no folder, and nothing a path or a shell would treat specially.
    /^[A-Za-z0-9._-]+$/.test(name)
  );
}

export function isDepCacheProjectId(projectId: string): boolean {
  return PROJECT_ID.test(projectId);
}

export function isDepCacheKey(key: string): boolean {
  return KEY.test(key);
}

/** `acp-deps-<projectId>-<key>`; throws for a project id or key that could change its meaning. */
export function depVolumeName(projectId: string, key: string): string {
  if (!PROJECT_ID.test(projectId)) {
    throw new DockerArgvError('invalid-cache', 'The project id cannot name a cache volume.');
  }
  if (!KEY.test(key)) {
    throw new DockerArgvError('invalid-cache', 'The cache key is not valid.');
  }
  return `${DEP_VOLUME_PREFIX}${projectId}-${key}`;
}

/**
 * Whether `name` is exactly one of `projectId`'s cache volumes: the prefix, the id, a hyphen and a
 * key, and nothing else. A prefix match alone is not enough: project `a` must never match the
 * volumes of project `a-0123456789abcdef`.
 */
export function isDepVolumeOf(projectId: string, name: string): boolean {
  if (!PROJECT_ID.test(projectId)) return false;
  const prefix = `${DEP_VOLUME_PREFIX}${projectId}-`;
  return name.startsWith(prefix) && KEY.test(name.slice(prefix.length));
}

/** The cache applies to the docker backend unless the owner switched it off (default: on). */
export function depCacheEnabled(settings: ExecutionSettings): boolean {
  return settings.backend === 'docker' && settings.cacheDeps !== false;
}

/** The `docker` arguments that create a labelled volume; creating an existing one changes nothing. */
export function depVolumeCreateArgv(projectId: string, volume: string): string[] {
  checkedVolume(projectId, volume);
  return [
    'volume',
    'create',
    '--label',
    `acp.project=${projectId}`,
    '--label',
    `acp.kind=${DEP_VOLUME_KIND}`,
    '--',
    volume,
  ];
}

/** Lists a project's cache volumes by label, one `name<TAB>project<TAB>kind` line each. */
export function depVolumeListArgv(projectId: string): string[] {
  if (!PROJECT_ID.test(projectId)) {
    throw new DockerArgvError('invalid-cache', 'The project id cannot name a cache volume.');
  }
  return [
    'volume',
    'ls',
    '--filter',
    `label=acp.project=${projectId}`,
    '--filter',
    `label=acp.kind=${DEP_VOLUME_KIND}`,
    '--format',
    '{{.Name}}\t{{.Label "acp.project"}}\t{{.Label "acp.kind"}}',
  ];
}

/** Removes named volumes. Every name must be one of the project's own (see `isDepVolumeOf`). */
export function depVolumeRemoveArgv(projectId: string, volumes: readonly string[]): string[] {
  if (volumes.length === 0) {
    throw new DockerArgvError('invalid-cache', 'There is no volume to remove.');
  }
  for (const volume of volumes) checkedVolume(projectId, volume);
  return ['volume', 'rm', '--', ...volumes];
}

export interface DepCacheInitInput {
  image: string;
  /** `acp-check-<id>`, so a stop or the startup sweep finds it like any other container. */
  name: string;
  projectId: string;
  volume: string;
  /** The ids the setup step will run as (uid 0 refused). */
  user: { uid: number; gid: number };
}

/**
 * The one container that runs as root (ADR-0045 §4): a new named volume is owned by root, and the
 * setup step runs as the server's own user, so something has to hand the folder over. It has no
 * network, no capability but CHOWN, no project files and no access to anything but the volume, and
 * runs `chown <uid>:<gid> /acp-cache` (not recursive). The image's own ENTRYPOINT is replaced with
 * `chown` (`--entrypoint`, before the image), so an image that sets one never runs it as root and
 * never receives these arguments.
 */
export function depCacheInitArgv(input: DepCacheInitInput): string[] {
  const { uid, gid } = input.user;
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || uid <= 0 || gid < 0) {
    throw new DockerArgvError('invalid-user', 'The user and group ids are not valid.');
  }
  checkedVolume(input.projectId, input.volume);
  if (!/^acp-check-[a-z0-9-]{1,64}$/.test(input.name)) {
    throw new DockerArgvError('invalid-name', 'The container name is not valid.');
  }
  // The image is checked by the caller's `dockerRunArgv`-style schema; repeat the cheap guard here
  // so nothing that starts with `-` is ever placed where an option could be read.
  if (input.image.startsWith('-') || input.image === '') {
    throw new DockerArgvError('invalid-image', 'The image is not a valid image reference.');
  }
  return [
    'run',
    '--rm',
    '--pull',
    'never',
    '--name',
    input.name,
    '--label',
    `acp.project=${input.projectId}`,
    '--network',
    ContainerNetworkSchema.parse('none'),
    '--user',
    '0:0',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'CHOWN',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--pids-limit',
    '64',
    '--memory',
    '256m',
    '--memory-swap',
    '256m',
    '--cpus',
    '0.5',
    '--mount',
    `type=volume,source=${input.volume},target=${DEP_CACHE_MOUNT}`,
    // The image's ENTRYPOINT would otherwise run as root and get `chown …` as its arguments.
    '--entrypoint',
    'chown',
    input.image,
    `${uid}:${gid}`,
    DEP_CACHE_MOUNT,
  ];
}

function checkedVolume(projectId: string, volume: string): void {
  if (!isDepVolumeOf(projectId, volume)) {
    throw new DockerArgvError('invalid-cache', "The volume is not one of the project's caches.");
  }
}
