import { z } from 'zod';
import { normalizePosixPath } from '../paths/containment.js';

/**
 * One Docker Sandboxes microVM per project (ADR-0043, proposed). Pure contracts: the VM's name,
 * its owner-set size, its status as the app reports it, the argument arrays of every `sbx` command
 * the app runs, and the parser of `sbx ls --json`. The server spawns `sbx` with these arrays and
 * `shell: false`; a doubtful value throws instead of being quoted or escaped.
 */

/** Every VM the app creates is named `acp-p-<project id>`; it never touches any other sandbox. */
export const PROJECT_VM_NAME = /^acp-p-[a-z0-9][a-z0-9-]{0,56}$/;

export const PROJECT_VM_MIN_MEMORY_MIB = 512;
export const PROJECT_VM_MAX_MEMORY_MIB = 32_768;
/** 3 GiB: the spike's size for three sessions on an 8 GiB Mac (docs/research, 2026-12-22). */
export const DEFAULT_PROJECT_VM_MEMORY_MIB = 3072;

export const ProjectVmSettingsSchema = z.object({
  memoryMiB: z
    .number()
    .int()
    .min(PROJECT_VM_MIN_MEMORY_MIB)
    .max(PROJECT_VM_MAX_MEMORY_MIB)
    .default(DEFAULT_PROJECT_VM_MEMORY_MIB),
});
export type ProjectVmSettings = z.infer<typeof ProjectVmSettingsSchema>;

/**
 * `absent`: no VM (none made yet, or it was removed outside the app). `creating`: the owner's
 * create is in progress. `running` and `stopped` come from `sbx ls`. `unavailable`: `sbx` itself
 * could not be asked, so the VM's state is unknown.
 */
export const ProjectVmStatusSchema = z.enum([
  'absent',
  'creating',
  'running',
  'stopped',
  'unavailable',
]);
export type ProjectVmStatus = z.infer<typeof ProjectVmStatusSchema>;

export class ProjectVmArgvError extends Error {
  override readonly name = 'ProjectVmArgvError';
  readonly code: 'invalid-name' | 'invalid-path' | 'invalid-memory' | 'invalid-argv';
  constructor(code: ProjectVmArgvError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** The VM name for a project id (lowercase letters, digits and hyphens only), or a throw. */
export function projectVmName(projectId: string): string {
  const name = `acp-p-${projectId.toLowerCase()}`;
  if (!PROJECT_VM_NAME.test(name)) {
    throw new ProjectVmArgvError('invalid-name', 'The project id cannot name a VM.');
  }
  return name;
}

function checkedName(name: string): string {
  if (!PROJECT_VM_NAME.test(name)) {
    throw new ProjectVmArgvError('invalid-name', 'Not a project VM name.');
  }
  return name;
}

/** An absolute, normalized POSIX path with no character `sbx` could read as anything else. */
function checkedPath(path: string): string {
  const normal = normalizePosixPath(path);
  if (normal === null || normal !== path || !path.startsWith('/') || path === '/') {
    throw new ProjectVmArgvError(
      'invalid-path',
      'The folder must be an absolute, normalized path.',
    );
  }
  // `:` separates a host path from a sandbox path in sbx's workspace syntax.
  if (/[:\n\r\0]/.test(path) || path.split('/').some((part) => part.startsWith('-'))) {
    throw new ProjectVmArgvError(
      'invalid-path',
      'The folder path has a character sbx would misread.',
    );
  }
  return path;
}

/**
 * `sbx --no-input create`: the project VM with the Claude kit, the project folder as its one
 * workspace (same path inside), no shared skills store, and the owner's memory size.
 */
export function sbxCreateArgv(input: {
  name: string;
  memoryMiB: number;
  workspace: string;
}): string[] {
  const name = checkedName(input.name);
  const workspace = checkedPath(input.workspace);
  const memory = ProjectVmSettingsSchema.shape.memoryMiB.safeParse(input.memoryMiB);
  if (!memory.success) {
    throw new ProjectVmArgvError('invalid-memory', 'The memory size is out of range.');
  }
  return [
    '--no-input',
    'create',
    '--name',
    name,
    '--memory',
    `${memory.data}m`,
    '--skills',
    'off',
    '--no-progress',
    'claude',
    workspace,
  ];
}

/** `sbx --no-input stop <name> --json`. */
export function sbxStopArgv(name: string): string[] {
  return ['--no-input', 'stop', checkedName(name), '--json'];
}

/** `sbx --no-input rm --force <name> --json`: removes the VM even while it runs. */
export function sbxRemoveArgv(name: string): string[] {
  return ['--no-input', 'rm', '--force', checkedName(name), '--json'];
}

/** `sbx --no-input exec <name> true`: starts a stopped VM (sbx has no `start`; exec starts it). */
export function sbxStartArgv(name: string): string[] {
  return ['--no-input', 'exec', checkedName(name), 'true'];
}

/** `sbx --no-input ls --json`. */
export function sbxListArgv(): string[] {
  return ['--no-input', 'ls', '--json'];
}

/** `sbx version`. */
export function sbxVersionArgv(): string[] {
  return ['version'];
}

const SbxListEntrySchema = z
  .object({
    name: z.string().min(1).max(200),
    status: z.string().min(1).max(40),
    memory_mib: z.number().int().nonnegative().optional(),
    workspaces: z.array(z.string().max(4096)).max(32).optional(),
    created_at: z.string().max(64).optional(),
  })
  .passthrough();

export interface SbxSandbox {
  name: string;
  /** `running`, `stopped`, or another word sbx uses; the app maps only the first two. */
  status: string;
  memoryMiB: number | null;
  workspaces: string[];
  createdAt: string | null;
}

/**
 * Parses `sbx ls --json`: an array of sandboxes. Returns null for output that is not that shape,
 * so a changed sbx is reported as unavailable rather than misread.
 */
export function parseSbxList(stdout: string): SbxSandbox[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = z.array(SbxListEntrySchema).max(1000).safeParse(raw);
  if (!parsed.success) return null;
  return parsed.data.map((e) => ({
    name: e.name,
    status: e.status,
    memoryMiB: e.memory_mib ?? null,
    workspaces: e.workspaces ?? [],
    createdAt: e.created_at ?? null,
  }));
}

/** The app's status for one sandbox entry, or `absent` when there is none. */
export function projectVmStatusOf(entry: SbxSandbox | undefined): ProjectVmStatus {
  if (entry === undefined) return 'absent';
  if (entry.status === 'running') return 'running';
  return 'stopped';
}

// ---- agents inside the VM (ADR-0043 phase 2b) ----

/** An agent run id as it may appear in a VM process-group file name. */
export const VM_AGENT_RUN_ID = /^[A-Za-z0-9-]{1,100}$/;
/** Environment variable names passed into the VM by name only (`sbx exec -e NAME`). */
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const MAX_ARGS = 512;
const MAX_ARG_LENGTH = 256 * 1024;

/**
 * The fixed script that starts an agent inside the VM. `setsid --wait` makes bash a new session
 * leader, so its pid is the agent's process group; it records that group in
 * `/tmp/acp/<agentRunId>.pgid`. When the VM has cgroup v2 and `sudo` works, it also puts itself
 * into its own cgroup, `/sys/fs/cgroup/acp/<agentRunId>`, so that the agent's descendants stay
 * findable even after they leave the process group; without either, only the group is used. It
 * then becomes the CLI. Inputs arrive only as positional arguments (`$1` the agent run id, the
 * rest the command), never as script text.
 *
 * The agent has `sudo` in its VM, so none of this contains it: it is a courtesy to stop what the
 * CLI started, and nothing on the host depends on it (ADR-0043).
 */
export const VM_AGENT_START_SCRIPT =
  'mkdir -p /tmp/acp && echo $$ > "/tmp/acp/$1.pgid" && { [ -f /sys/fs/cgroup/cgroup.controllers ] && sudo -n mkdir -p "/sys/fs/cgroup/acp/$1" 2>/dev/null && echo $$ | sudo -n tee "/sys/fs/cgroup/acp/$1/cgroup.procs" >/dev/null 2>&1; true; } && echo acp-agent-started >&2 && shift && exec "$@"';

/**
 * ADR-0043 §6: the line the start script writes on stderr once it runs inside the VM, just before
 * it becomes the CLI. The host's exec gateway holds the lock of VM switching until it sees it, so
 * a launching client never starts a VM the app stopped meanwhile.
 */
export const VM_AGENT_READY_MARKER = 'acp-agent-started';

/** The exit status of the TERM stop script when nothing of the agent is left in the VM. */
export const VM_AGENT_NOTHING_ALIVE = 10;

/**
 * The fixed script that stops an agent's descendants inside the VM (killing the `sbx exec` client
 * leaves them running: docs/research spike). `$1` is the agent run id, `$2` the signal. Run with
 * bash: the VM's `sh` (dash) rejects `kill -- -PGID`. The group file is the agent's to forge, so a
 * value that is not a number above 1 is ignored (`-1` would signal every process).
 * - TERM: when neither the process group (`kill -0 -- -PGID`) nor the cgroup has a process left,
 *   it removes the files and exits with `VM_AGENT_NOTHING_ALIVE`, so the host skips the grace
 *   period. Otherwise it sends TERM to the group and to each process of the cgroup, and exits 0.
 * - KILL: sends KILL to the group, writes 1 to the cgroup's `cgroup.kill`, removes the group file
 *   and the cgroup, and exits 0. Harmless when nothing is left.
 * A signal that the VM user may not send is tried again with `sudo -n`. A missing file and a
 * missing cgroup are not errors.
 * Written as one line: nothing depends on how `sbx exec` treats a newline in an argument.
 */
export const VM_AGENT_STOP_SCRIPT = [
  'f="/tmp/acp/$1.pgid"; d="/sys/fs/cgroup/acp/$1"; g=$(cat "$f" 2>/dev/null); case "$g" in ""|*[!0-9]*|0|1) g="";; esac',
  'k() { kill "$@" 2>/dev/null || sudo -n kill "$@" 2>/dev/null; }',
  'clean() { rm -f "$f"; if [ -d "$d" ]; then sleep 0.2; sudo -n rmdir "$d" 2>/dev/null; fi; }',
  'live() { { [ -n "$g" ] && k -0 -- "-$g"; } || [ -n "$(cat "$d/cgroup.procs" 2>/dev/null)" ]; }',
  'if [ "$2" = KILL ]; then [ -n "$g" ] && k -s KILL -- "-$g"; if [ -d "$d" ]; then echo 1 | sudo -n tee "$d/cgroup.kill" >/dev/null 2>&1; fi; clean; exit 0; fi',
  `live || { clean; exit ${String(VM_AGENT_NOTHING_ALIVE)}; }`,
  '[ -n "$g" ] && k -s TERM -- "-$g"; for p in $(cat "$d/cgroup.procs" 2>/dev/null); do k -s TERM "$p"; done; exit 0',
].join('; ');

/**
 * The fixed script that prepares an agent's config folder: created 0700, with a copy of the VM's
 * placeholder credential (`proxy-managed`, never a real token) so the CLI signs in through the
 * proxy. `$1` is the folder, `<project folder>/claude/<agent run id>`. Agents in the VM can plant
 * a link at `claude` or at the agent's folder; the script refuses (exit 3) when either is a link
 * or not a folder, before and after making it, so the config never lands outside the project
 * folder. The host checks the result too (`lstat`), since the VM is not trusted.
 */
export const VM_AGENT_PREPARE_SCRIPT =
  'c="${1%/*}"; for p in "$c" "$1"; do if [ -L "$p" ] || { [ -e "$p" ] && [ ! -d "$p" ]; }; then exit 3; fi; done; install -d -m 700 "$1" && [ ! -L "$c" ] && [ ! -L "$1" ] && install -m 600 "$HOME/.claude/.credentials.json" "$1/.credentials.json"';

function checkedAgentRunId(id: string): string {
  if (!VM_AGENT_RUN_ID.test(id)) {
    throw new ProjectVmArgvError('invalid-argv', 'Not an agent run id.');
  }
  return id;
}

/**
 * `sbx exec -i -w <cwd> -e NAME… <vm> setsid --wait bash -c <start script> acp-agent <id> claude
 * <args…>`: one agent's CLI inside the VM, its stdio piped to the host (the SDK speaks over it).
 * Values of `envNames` come from the sbx client's own environment, never from argv.
 */
export function sbxAgentExecArgv(input: {
  name: string;
  cwd: string;
  agentRunId: string;
  envNames: readonly string[];
  args: readonly string[];
}): string[] {
  const name = checkedName(input.name);
  const cwd = checkedPath(input.cwd);
  const id = checkedAgentRunId(input.agentRunId);
  const envFlags: string[] = [];
  for (const n of [...new Set(input.envNames)]) {
    if (!ENV_NAME.test(n)) throw new ProjectVmArgvError('invalid-argv', 'Not an environment name.');
    envFlags.push('-e', n);
  }
  if (input.args.length > MAX_ARGS) {
    throw new ProjectVmArgvError('invalid-argv', 'Too many arguments.');
  }
  for (const a of input.args) {
    if (a.length > MAX_ARG_LENGTH || a.includes('\0')) {
      throw new ProjectVmArgvError('invalid-argv', 'An argument is too long or has a NUL.');
    }
  }
  return [
    '--no-input',
    'exec',
    '-i',
    '-w',
    cwd,
    ...envFlags,
    name,
    'setsid',
    '--wait',
    'bash',
    '-c',
    VM_AGENT_START_SCRIPT,
    'acp-agent',
    id,
    'claude',
    ...input.args,
  ];
}

/** `sbx exec <vm> bash -c <stop script> acp-stop <id> <TERM|KILL>`. */
export function sbxAgentStopArgv(input: {
  name: string;
  agentRunId: string;
  signal: 'TERM' | 'KILL';
}): string[] {
  return [
    '--no-input',
    'exec',
    checkedName(input.name),
    'bash',
    '-c',
    VM_AGENT_STOP_SCRIPT,
    'acp-stop',
    checkedAgentRunId(input.agentRunId),
    input.signal === 'KILL' ? 'KILL' : 'TERM',
  ];
}

/** `sbx exec <vm> bash -c <prepare script> acp-prepare <configDir>`. */
export function sbxAgentPrepareArgv(input: { name: string; configDir: string }): string[] {
  return [
    '--no-input',
    'exec',
    checkedName(input.name),
    'bash',
    '-c',
    VM_AGENT_PREPARE_SCRIPT,
    'acp-prepare',
    checkedPath(input.configDir),
  ];
}

/** `sbx exec <vm> claude --version`: the CLI version inside the VM (the start-time probe). */
export function sbxClaudeVersionArgv(name: string): string[] {
  return ['--no-input', 'exec', checkedName(name), 'claude', '--version'];
}

// ---- the VM folder's files, from the host (ADR-0043 §6) ----
//
// While a project's VM may run, the host never follows a path into its folder: an agent there is
// root and can swap any folder for a link at any moment. Writes, removals and reads of that folder
// run inside the VM instead (`sbx exec`), where only the workspace is mounted, so a link there can
// never reach a host path. Files cross as one tar stream on the client's stdio. Every path is the
// same absolute path on the host and in the VM, and must lie strictly inside the VM's workspace.

/**
 * Places a new folder: `$1` the parent (made when absent), `$2` the new folder, which must not
 * exist yet (`mkdir` fails on anything there, a link included), filled from the tar on stdin.
 */
export const VM_PLACE_SCRIPT =
  'mkdir -p -- "$1" && mkdir -m 755 -- "$2" && exec tar -x -f - --no-same-owner -C "$2"';

/**
 * Rewrites files of a tree: `$1` the tree, the rest paths relative to it that are removed first
 * (deleted, or about to be written), then the tar on stdin is extracted over the tree.
 */
export const VM_OVERWRITE_SCRIPT =
  'cd -- "$1" && shift && { [ "$#" -eq 0 ] || rm -rf -- "$@"; } && exec tar -x -f - --no-same-owner';

/** Removes `$1` and everything below it (a link is removed itself, never followed). */
export const VM_REMOVE_SCRIPT = 'exec rm -rf -- "$1"';

/** The most relative paths one overwrite command carries (argv stays far below the limit). */
export const VM_OVERWRITE_MAX_PATHS = 500;

const PLAIN_PART = /^[^/\0\n\r]+$/;

/** A path strictly inside `workspace` (both absolute and normalized), as `checkedPath` allows. */
function checkedInside(workspace: string, path: string): string {
  const root = checkedPath(workspace);
  const inner = checkedPath(path);
  if (!inner.startsWith(`${root}/`)) {
    throw new ProjectVmArgvError('invalid-path', "The path is not inside the VM's workspace.");
  }
  return inner;
}

/** A relative, `/`-separated path with plain parts and no `..`, never under the tree's `.git`. */
function checkedRelative(path: string): string {
  const parts = path.split('/');
  if (
    path.length > 4096 ||
    parts.some((p) => p === '' || p === '.' || p === '..' || !PLAIN_PART.test(p)) ||
    parts[0] === '.git'
  ) {
    throw new ProjectVmArgvError('invalid-path', 'Not a plain path inside the tree.');
  }
  return path;
}

/** `sbx exec -i <vm> bash -c <place script> acp-place <parent> <target>`; stdin is the tar. */
export function sbxVmPlaceArgv(input: {
  name: string;
  workspace: string;
  parent: string;
  target: string;
}): string[] {
  const parent = checkedPath(input.parent);
  const target = checkedInside(input.workspace, input.target);
  if (target.slice(0, target.lastIndexOf('/')) !== parent) {
    throw new ProjectVmArgvError('invalid-path', 'The new folder is not in its parent.');
  }
  checkedInside(input.workspace, `${parent}/x`);
  return [
    '--no-input',
    'exec',
    '-i',
    checkedName(input.name),
    'bash',
    '-c',
    VM_PLACE_SCRIPT,
    'acp-place',
    parent,
    target,
  ];
}

/** `sbx exec -i <vm> bash -c <overwrite script> acp-overwrite <tree> <paths…>`; stdin is the tar. */
export function sbxVmOverwriteArgv(input: {
  name: string;
  workspace: string;
  tree: string;
  remove: readonly string[];
}): string[] {
  if (input.remove.length > VM_OVERWRITE_MAX_PATHS) {
    throw new ProjectVmArgvError('invalid-argv', 'Too many paths for one command.');
  }
  return [
    '--no-input',
    'exec',
    '-i',
    checkedName(input.name),
    'bash',
    '-c',
    VM_OVERWRITE_SCRIPT,
    'acp-overwrite',
    checkedInside(input.workspace, input.tree),
    ...input.remove.map(checkedRelative),
  ];
}

/** `sbx exec <vm> bash -c <remove script> acp-remove <path>`. */
export function sbxVmRemoveArgv(input: {
  name: string;
  workspace: string;
  path: string;
}): string[] {
  return [
    '--no-input',
    'exec',
    checkedName(input.name),
    'bash',
    '-c',
    VM_REMOVE_SCRIPT,
    'acp-remove',
    checkedInside(input.workspace, input.path),
  ];
}

/**
 * `sbx exec <vm> tar -c -f - --format=pax --one-file-system … -C <tree> .`: the tree as a tar on
 * stdout, without `.git` and the other `names` (any level) and the `paths` (from the top). GNU tar
 * options, one argument each; patterns are literal (`--no-wildcards`).
 */
export function sbxVmSnapshotArgv(input: {
  name: string;
  workspace: string;
  tree: string;
  names: readonly string[];
  paths: readonly string[];
}): string[] {
  const names = ['.git', ...input.names.filter((n) => n !== '.git')].map((n) => {
    if (!PLAIN_PART.test(n) || n === '.' || n === '..') {
      throw new ProjectVmArgvError('invalid-path', 'Not a plain name.');
    }
    return `--exclude=${n}`;
  });
  const paths = input.paths.map((p) => `--exclude=./${checkedRelative(p)}`);
  return [
    '--no-input',
    'exec',
    checkedName(input.name),
    'tar',
    '-c',
    '-f',
    '-',
    '--format=pax',
    '--one-file-system',
    '--no-wildcards',
    '--no-anchored',
    ...names,
    ...(paths.length === 0 ? [] : ['--anchored', ...paths]),
    '-C',
    checkedInside(input.workspace, input.tree),
    '.',
  ];
}
