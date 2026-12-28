import { isPathInside, normalizePosixPath } from '../paths/containment.js';
import { CheckArgvSchema } from '../workspace/workspace.js';
import { DockerArgvError, type DockerArgvErrorCode } from './docker-argv-error.js';
import { DEP_CACHE_ENV, DEP_CACHE_MOUNT, isDepVolumeOf } from './dep-cache.js';
import {
  ContainerNetworkSchema,
  DockerImageRefSchema,
  ExecutionLimitsSchema,
  type ContainerNetwork,
  type ExecutionLimits,
} from './execution.js';

/**
 * The arguments of one `docker run` for a harness setup step or check (ADR-0041 §3–4). Pure: the
 * server spawns `docker` with this array and `shell: false`, so nothing here is ever shell text.
 * Every input is validated again, whatever validated it before, and a doubtful value throws
 * instead of being quoted or escaped.
 */

export { DockerArgvError, type DockerArgvErrorCode };

export interface DockerRunInput {
  image: string;
  /** The container's name, `acp-check-<id>`; `docker kill` stops it by this name. */
  name: string;
  /** The orchestration run, or null for "Run checks now" on the main branch (label `main`). */
  runId: string | null;
  projectId: string;
  /** The server process's ids; uid 0 is refused. */
  user: { uid: number; gid: number };
  limits: ExecutionLimits;
  network: ContainerNetwork;
  /** Absolute, normalized path of the checkout, mounted at the same path. */
  root: string;
  /** Absolute, normalized path of the command's folder: `root` or inside it. */
  workdir: string;
  /** The step's or check's argv (ADR-0017: a bare command name first). */
  argv: readonly string[];
  /**
   * ADR-0045: a setup step's dependency cache, one of this project's own volumes. Never given to a
   * check: a check cannot read state a setup step or an earlier run left behind.
   */
  depCache?: { volume: string };
}

const CONTAINER_NAME = /^acp-check-[a-z0-9-]{1,64}$/;
const LABEL_VALUE = /^[A-Za-z0-9._-]{1,200}$/;
// `--mount` is comma-separated and reads double quotes, so these would change its meaning.
const MOUNT_UNSAFE = /[,"\n\r]/;

function checkedPath(path: string, what: string): string {
  // Only a path already in normal form: no `.` or `..`, no repeated or trailing slash, no NUL.
  if (normalizePosixPath(path) !== path || MOUNT_UNSAFE.test(path)) {
    throw new DockerArgvError('invalid-path', `The ${what} is not a plain absolute path.`);
  }
  return path;
}

/** `docker` arguments (the executable is `docker`): every option, then the image, then argv. */
export function dockerRunArgv(input: DockerRunInput): string[] {
  if (!DockerImageRefSchema.safeParse(input.image).success) {
    throw new DockerArgvError('invalid-image', 'The image is not a valid image reference.');
  }
  if (!CONTAINER_NAME.test(input.name)) {
    throw new DockerArgvError('invalid-name', 'The container name is not valid.');
  }
  const runLabel = input.runId ?? 'main';
  if (!LABEL_VALUE.test(runLabel) || !LABEL_VALUE.test(input.projectId)) {
    throw new DockerArgvError('invalid-label', 'A container label value is not valid.');
  }
  const { uid, gid } = input.user;
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid) || uid < 0 || gid < 0) {
    throw new DockerArgvError('invalid-user', 'The user and group ids are not valid.');
  }
  if (uid === 0) {
    throw new DockerArgvError('invalid-user', 'Checks never run as root in a container.');
  }
  const limits = ExecutionLimitsSchema.safeParse(input.limits);
  if (!limits.success) {
    throw new DockerArgvError('invalid-limits', 'The container limits are out of range.');
  }
  const network = ContainerNetworkSchema.safeParse(input.network);
  if (!network.success) {
    throw new DockerArgvError('invalid-network', 'The container network is not valid.');
  }
  const root = checkedPath(input.root, 'checkout');
  if (root === '/') {
    throw new DockerArgvError('invalid-path', 'The checkout cannot be the root folder.');
  }
  const workdir = checkedPath(input.workdir, 'working folder');
  if (!isPathInside(root, workdir)) {
    throw new DockerArgvError('invalid-path', 'The working folder is outside the checkout.');
  }
  if (!CheckArgvSchema.safeParse(input.argv).success || input.argv.some((a) => a.includes('\0'))) {
    throw new DockerArgvError('invalid-argv', 'The command is not valid.');
  }

  if (input.depCache !== undefined && !isDepVolumeOf(input.projectId, input.depCache.volume)) {
    throw new DockerArgvError('invalid-cache', "The volume is not one of the project's caches.");
  }

  const { pids, memoryMiB, cpus } = limits.data;
  return [
    'run',
    '--rm',
    // Never pull as a side effect of a check: a missing image fails closed (ADR-0041 §7).
    '--pull',
    'never',
    '--name',
    input.name,
    '--label',
    `acp.run=${runLabel}`,
    '--label',
    `acp.project=${input.projectId}`,
    '--network',
    network.data,
    '--user',
    `${uid}:${gid}`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    String(pids),
    '--memory',
    `${memoryMiB}m`,
    // Equal to --memory: no swap on top of the limit.
    '--memory-swap',
    `${memoryMiB}m`,
    '--cpus',
    String(cpus),
    '--mount',
    `type=bind,source=${root},target=${root}`,
    ...(input.depCache === undefined
      ? []
      : ['--mount', `type=volume,source=${input.depCache.volume},target=${DEP_CACHE_MOUNT}`]),
    '-w',
    workdir,
    // No host variables reach the container (ADR-0041 §4); only a writable home.
    '--env',
    'HOME=/tmp',
    ...(input.depCache === undefined
      ? []
      : DEP_CACHE_ENV.flatMap(([name, value]) => ['--env', `${name}=${value}`])),
    // The image is the first word that is not an option, so argv after it is never read by docker.
    input.image,
    ...input.argv,
  ];
}
