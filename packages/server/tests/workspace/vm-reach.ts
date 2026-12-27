import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { VM_OVERWRITE_SCRIPT, VM_PLACE_SCRIPT, VM_REMOVE_SCRIPT, projectVmName } from '@acp/core';
import { VM_ARGV } from '../../src/vm/vm-exec.js';
import {
  VmRefusedError,
  WorkspaceError,
  extractTar,
  packTree,
  type VmExec,
  type VmFolderReach,
} from '../../src/workspace/index.js';

/**
 * Test double of a project's VM for its folder (ADR-0043 §6): the real argv builders, and a
 * `run` that does on the host what the VM's `bash`/`tar`/`rm` would do with that argv. In a real
 * VM only the workspace is mounted; here the test's temp folders play both parts. Every command is
 * recorded (argv, and the bytes sent on stdin). `emulating()` is true while the "VM" acts, so a
 * spy on the host's file system can tell the VM's own writes from the host's.
 */
export interface EmulatedVm extends VmFolderReach {
  /** Every `sbx` argv run, in order. */
  commands: string[][];
  /** The VM state `useVm` sees. Default: running. */
  state: { running: boolean };
  /** How many `ensureRunning` calls (writes start the VM). */
  starts: number;
  /** True while the emulated VM does its own file work. */
  emulating(): boolean;
  /** The VM's generation (bumped by every start, stop, create and removal in the real service). */
  generation: number;
  /** Runs when a snapshot command is about to start, under the "lock" (a restart racing a read). */
  beforeSnapshot?: () => void;
  /** Replaces the next snapshot's stdout (a hostile tar, say). */
  nextSnapshot?: () => Readable;
  /** Makes the next command fail as a non-zero exit. */
  failNext?: boolean;
  /** Makes every command it matches fail as a non-zero exit. */
  failWhen?: (args: readonly string[]) => boolean;
}

/**
 * Whether `path`, resolved through the links that exist now, leads out of every recorded
 * workspace. In a real VM only the workspace is mounted, so such a path never reaches the host:
 * the emulation then acts on nothing (as the VM would act on its own disk).
 */
function leadsOut(path: string, workspaces: readonly string[]): boolean {
  let probe = path;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  let real: string;
  try {
    real = realpathSync(probe);
  } catch {
    return true;
  }
  return !workspaces.some((w) => real === w || real.startsWith(w + sep));
}

let emulatingDepth = 0;
export const vmIsEmulating = (): boolean => emulatingDepth > 0;

export function emulatedVm(workspaceOf: (projectId: string) => string | undefined): EmulatedVm {
  const mounts = new Set<string>();
  const out = (path: string) => leadsOut(path, [...mounts]);
  const vm: EmulatedVm = {
    commands: [],
    state: { running: true },
    generation: 1,
    starts: 0,
    emulating: vmIsEmulating,
    argv: VM_ARGV,
    exec: undefined as unknown as VmExec,
  };

  async function act<T>(fn: () => Promise<T>): Promise<T> {
    emulatingDepth++;
    try {
      return await fn();
    } finally {
      emulatingDepth--;
    }
  }

  async function bytesOf(stream: Readable | undefined): Promise<Buffer> {
    if (stream === undefined) return Buffer.alloc(0);
    const parts: Buffer[] = [];
    for await (const chunk of stream) parts.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(parts);
  }

  const fail = () => new WorkspaceError('invalid-workspace', 'emulated command failed');

  vm.exec = {
    workspaceOf: (projectId) => {
      const w = workspaceOf(projectId);
      if (w !== undefined) mounts.add(w);
      return w;
    },
    ensureRunning(projectId) {
      vm.starts++;
      vm.state.running = true;
      return Promise.resolve({
        ok: true as const,
        name: projectVmName(projectId),
        release: () => undefined,
      });
    },
    async useVm(projectId, ops) {
      return vm.state.running ? ops.running(projectVmName(projectId)) : ops.stopped();
    },
    async run(_projectId, args, io = {}) {
      if (args[3] === 'tar' && args[4] === '-c') vm.beforeSnapshot?.();
      // The gateway's own check, under its lock: the generation the caller read must still be it,
      // and a refused command is never started (so never recorded).
      if (io.generation !== undefined && io.generation !== vm.generation) {
        throw new VmRefusedError('stale', 'The VM changed, so the command was not started');
      }
      vm.commands.push([...args]);
      // Host-side work (packing the stdin) happens before the VM acts.
      const input = await bytesOf(io.stdin);
      if (vm.failNext === true) {
        vm.failNext = false;
        throw fail();
      }
      if (vm.failWhen?.(args) === true) throw fail();
      const script = args[args.indexOf('-c') + 1];
      if (script === VM_PLACE_SCRIPT) {
        const [parent, target] = args.slice(args.indexOf('acp-place') + 1);
        if (out(parent ?? '')) return; // The VM's own disk, not the host.
        await act(async () => {
          mkdirSync(parent ?? '', { recursive: true });
          try {
            mkdirSync(target ?? '');
          } catch {
            throw fail();
          }
          await extractTar(Readable.from([input]), target ?? '', undefined, { keepModes: true });
        });
        return;
      }
      if (script === VM_OVERWRITE_SCRIPT) {
        const [tree, ...remove] = args.slice(args.indexOf('acp-overwrite') + 1);
        if (out(tree ?? '')) return;
        await act(async () => {
          for (const rel of remove) rmSync(join(tree ?? '', rel), { recursive: true, force: true });
          const scratch = mkdtempSync(join(tmpdir(), 'acp-emu-'));
          mkdirSync(join(scratch, 'x'));
          try {
            await extractTar(Readable.from([input]), join(scratch, 'x'), undefined, {
              keepModes: true,
            });
          } catch {
            throw fail();
          }
          cpSync(join(scratch, 'x'), tree ?? '', {
            recursive: true,
            force: true,
            verbatimSymlinks: true,
          });
          rmSync(scratch, { recursive: true, force: true });
        });
        return;
      }
      if (script === VM_REMOVE_SCRIPT) {
        const path = args.at(-1) ?? '';
        if (out(dirname(path))) return;
        await act(() => Promise.resolve(rmSync(path, { recursive: true, force: true })));
        return;
      }
      if (args[3] === 'tar' && args[4] === '-c') {
        const tree = args[args.indexOf('-C') + 1] ?? '';
        const names = new Set<string>();
        const paths = new Set<string>();
        let anchored = false;
        for (const arg of args) {
          if (arg === '--anchored') anchored = true;
          if (!arg.startsWith('--exclude=')) continue;
          const value = arg.slice('--exclude='.length);
          if (anchored) paths.add(value.replace(/^\.\//, ''));
          else names.add(value);
        }
        // Through a link out of the mount the VM finds no such folder: `tar` fails.
        if (vm.nextSnapshot === undefined && out(tree)) throw fail();
        const stream =
          vm.nextSnapshot?.() ??
          (await act(async () => {
            // Packed eagerly "in the VM" so the host spy sees none of these reads.
            const packed = await bytesOf(
              packTree(tree, { exclude: (rel, base) => names.has(base) || paths.has(rel) }),
            );
            return Readable.from([packed]);
          }));
        delete vm.nextSnapshot;
        if (io.stdout !== undefined) await io.stdout(stream);
        return;
      }
      throw new Error(`emulated VM: unknown command ${args.slice(0, 4).join(' ')}`);
    },
  };
  return vm;
}
