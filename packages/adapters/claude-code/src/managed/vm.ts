import type { AgentVmSpec, ManagedAgentSpec } from '@acp/core';
import type { Options, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { fullAutoDenyRules } from './full-auto.js';
import type { LaunchProtection } from './full-auto.js';

/**
 * ADR-0043 (proposed): an agent that runs inside its project's VM. The server prepares the VM and
 * passes a spawner; the SDK then starts Claude Code through it (`spawnClaudeCodeProcess`) instead
 * of on the host. The SDK speaks to the CLI over its stdin and stdout, so the lead tools,
 * `canUseTool` and the git-guard hooks keep working from inside the VM.
 */

/** Runs the CLI the SDK asks for inside `vm`; the server's VM agent runtime implements it. */
export type VmSpawner = (vm: AgentVmSpec, request: SpawnOptions) => SpawnedProcess;

/**
 * The agent's VM, for every role and every turn (ADR-0043 §1: every agent of the project runs
 * there, follow-ups and rework turns included), or null when the agent runs on the host.
 */
export function vmOf(spec: ManagedAgentSpec): AgentVmSpec | null {
  return spec.vm ?? null;
}

/**
 * Points the SDK at the VM: its spawner, and the agent's own config folder (`CLAUDE_CONFIG_DIR`),
 * where its transcripts land and the app observes them. The role tools, the git deny rules, the
 * git-guard hooks and `canUseTool` set elsewhere stay as they are.
 *
 * There is no operating-system sandbox inside the VM (the agent is root there; the VM is the
 * boundary), so the SDK's `sandbox` block is removed and `TMPDIR` is not redirected to a host
 * folder. Never `bypassPermissions`: the CLI still asks the host's gate for every tool request.
 * `protection` is the agent's Full auto or tightened-sandbox request (`launchProtectionOf`): its
 * auto mode stays (`permissionMode: 'auto'`), and the file-tool deny rules for the worktree's
 * `.git` and `.claude`, the git folders and the deny-read paths stay as well (they hold wherever
 * the project folder is mounted, and cost nothing where it is not). With none, the mode is left
 * as the caller set it.
 */
export function applyVm(
  options: Options,
  vm: AgentVmSpec,
  spawner: VmSpawner,
  protection: LaunchProtection | null = null,
): void {
  options.spawnClaudeCodeProcess = (request) => spawner(vm, request);
  options.env = { ...(options.env ?? {}), CLAUDE_CONFIG_DIR: vm.configDir };
  delete options.sandbox;
  if (protection !== null) {
    options.permissionMode = protection.autoMode ? 'auto' : 'default';
    // `buildOptions` always sets `cwd`; without it there is no worktree to name in a rule.
    if (options.cwd !== undefined) {
      options.disallowedTools = [
        ...(options.disallowedTools ?? []),
        ...fullAutoDenyRules(options.cwd, protection.paths),
      ];
    }
  }
}
