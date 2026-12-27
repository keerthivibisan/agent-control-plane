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
