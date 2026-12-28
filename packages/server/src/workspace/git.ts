import { execFile as nodeExecFile } from 'node:child_process';
import { isAbsolute, resolve, sep } from 'node:path';
import { GitCommandError } from './errors.js';

/**
 * The only process the workspace manager starts is `git`, through `execFile` with an argument
 * array and no shell (ADR-0013 §1). Ids, paths and commit messages are separate arguments, so no
 * text from the chat, the model or a file is ever parsed by a shell.
 */

export interface GitRunOptions {
  cwd: string;
  /**
   * Cut stdout at this many bytes instead of failing (used for review diffs). Without it, output
   * over the hard limit is an error.
   */
  maxOutputBytes?: number;
  /** Written to git's stdin and closed (e.g. object ids for `cat-file --batch`). */
  input?: string;
  /** Extra environment for this call only (ADR-0043: `VM_TREE_GIT_ENV` for a VM's tree). */
  env?: Readonly<Record<string, string>>;
}

export interface GitResult {
  stdout: string;
  truncated: boolean;
  /** The untruncated stdout bytes, for output whose byte offsets matter (`cat-file --batch`). */
  raw?: Buffer;
}

/** Runs `git <args>`; rejects with `GitCommandError` on a non-zero exit. */
export type GitRunner = (args: readonly string[], options: GitRunOptions) => Promise<GitResult>;

export interface ExecFileOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  maxBuffer: number;
  timeout: number;
  encoding: 'buffer';
  shell: false;
  windowsHide: true;
}

type ExecFileCallback = (
  error: (Error & { code?: string | number | null }) | null,
  stdout: Buffer,
  stderr: Buffer,
) => void;

/**
 * The subset of `child_process.execFile` used here; injectable so tests can assert its calls. It
 * returns the child's stdin when it has one, so `input` can be written.
 */
export type ExecFileFn = (
  file: string,
  args: string[],
  options: ExecFileOptions,
  callback: ExecFileCallback,
) => { stdin?: { end(data: string): unknown } | null } | void;

const defaultExecFile: ExecFileFn = (file, args, options, callback) =>
  nodeExecFile(file, args, options, callback);

/** Large enough for any manifest; a review diff uses `maxOutputBytes` instead. */
const HARD_OUTPUT_LIMIT = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

export interface GitRunnerOptions {
  execFile?: ExecFileFn;
  /**
   * Extra environment for git (tests isolate from the global git config with
   * `GIT_CONFIG_GLOBAL`). Inherited `GIT_*` variables are always dropped first, so a server
   * started from inside a git hook cannot redirect commands to another repository.
   */
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  /**
   * ADR-0043: folders a project's VM can write (`<dataDir>/projects`, raw and real path). A call
   * whose `cwd` is inside one is refused unless it names its trusted git folder itself (see
   * `confinedGitRefusal`), so no git call can read a `.git` an agent planted there.
   */
  confinedRoots?: readonly string[];
}

export function createGitRunner(options: GitRunnerOptions = {}): GitRunner {
  const execFile = options.execFile ?? defaultExecFile;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  Object.assign(env, {
    // Never wait for credentials or an editor; nothing here should need either.
    GIT_TERMINAL_PROMPT: '0',
    // `git status` in the owner's project must not take the index lock behind their back.
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    ...options.env,
  });
  const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const confined = options.confinedRoots ?? [];

  return (args, { cwd, maxOutputBytes, input, env: callEnv }) =>
    new Promise<GitResult>((resolve, reject) => {
      const refusal = confinedGitRefusal(args, cwd, confined);
      if (refusal !== null) {
        reject(new GitCommandError(subcommandOf(args), null, refusal));
        return;
      }
      const limit = maxOutputBytes ?? HARD_OUTPUT_LIMIT;
      const child = execFile(
        'git',
        [...args],
        {
          cwd,
          env: callEnv === undefined ? env : { ...env, ...callEnv },
          maxBuffer: limit,
          timeout,
          encoding: 'buffer',
          shell: false,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ stdout: stdout.toString('utf8'), truncated: false, raw: stdout });
            return;
          }
          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && maxOutputBytes !== undefined) {
            resolve({ stdout: cutAtLine(stdout, maxOutputBytes), truncated: true });
            return;
          }
          reject(
            new GitCommandError(
              subcommandOf(args),
              typeof error.code === 'number' ? error.code : null,
              stderr.toString('utf8'),
            ),
          );
        },
      );
      if (input !== undefined) child?.stdin?.end(input);
    });
}

/** Cuts at the last complete line within the cap, so a truncated diff never ends mid-character. */
function cutAtLine(buffer: Buffer, maxBytes: number): string {
  const head = buffer.subarray(0, maxBytes);
  const lastNewline = head.lastIndexOf(0x0a);
  return head.subarray(0, lastNewline === -1 ? 0 : lastNewline + 1).toString('utf8');
}

/** The git subcommand, skipping leading `-c key=value` options; for error messages only. */
export function subcommandOf(args: readonly string[]): string {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-c') {
      i++;
      continue;
    }
    if (arg !== undefined && !arg.startsWith('-')) return arg;
  }
  return 'unknown';
}

/**
 * ADR-0043: the environment of every host git call on a tree a project's VM can write. No system
 * config and no system attributes file: only the owner's own configuration applies.
 */
export const VM_TREE_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_ATTR_NOSYSTEM: '1',
};

/**
 * ADR-0043: the one read-only git environment of every call the broker makes, and of the manager
 * calls it reaches (`WorkspaceManager.inspect`): nothing is fetched for a missing object of a
 * partial clone (`GIT_NO_LAZY_FETCH`, git 2.44 and later) and no transport may start, whatever
 * `protocol.<name>.allow` says (`GIT_ALLOW_PROTOCOL` empty, which names no protocol; git before
 * 2.44 has no `GIT_NO_LAZY_FETCH`, and this is what stops its lazy fetch).
 */
export const READ_ONLY_GIT_ENV: Readonly<Record<string, string>> = {
  ...VM_TREE_GIT_ENV,
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
};

/** The `-c` part of the read-only environment, for the same calls. */
export const READ_ONLY_GIT_CONFIG: readonly string[] = ['-c', 'protocol.allow=never'];

/** True when `path` is `root` or inside it (absolute paths, compared as text). */
export function isInsideRoot(path: string, root: string): boolean {
  const p = resolve(path);
  const r = resolve(root);
  return p === r || p.startsWith(r.endsWith(sep) ? r : r + sep);
}

/**
 * ADR-0043 §6: why a git call is refused, or null. Agents in a project's VM can replace any file
 * under a confined root at any moment, so host git never runs there, never discovers a repository
 * there, and never uses a folder there as its git folder or work tree: the work tree of a VM tree
 * is always a host-only copy (`withTree` in the manager). Refused: a `cwd` inside a root, and any
 * argument that names a path inside one (`--git-dir=`, `--work-tree=`, `-C <dir>`, or an absolute
 * path).
 */
export function confinedGitRefusal(
  args: readonly string[],
  cwd: string,
  roots: readonly string[],
): string | null {
  const inside = (path: string) =>
    isAbsolute(path) && roots.some((root) => isInsideRoot(path, root));
  if (roots.some((root) => isInsideRoot(cwd, root))) {
    return 'git does not run in a VM folder';
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    const value =
      arg === '-C'
        ? (args[i + 1] ?? '')
        : arg.startsWith('--git-dir=')
          ? arg.slice(10)
          : arg.startsWith('--work-tree=')
            ? arg.slice(12)
            : arg;
    if (inside(value)) return 'git does not use a folder inside a VM folder';
  }
  return null;
}
