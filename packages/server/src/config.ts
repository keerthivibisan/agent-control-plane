import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import {
  MAX_CONFIGURED_SESSIONS,
  MAX_MANAGED_SESSIONS,
  MIN_CONFIGURED_SESSIONS,
} from './control/session-scheduler.js';

/** Runtime configuration (docs/development.md §5). Parsed once at startup; invalid values fail fast. */

const positiveInt = (name: string) =>
  z.coerce
    .number({ error: `${name} must be a number` })
    .int(`${name} must be an integer`)
    .positive(`${name} must be positive`);

const EnvSchema = z.object({
  ACP_PORT: positiveInt('ACP_PORT').max(65535).default(7420),
  ACP_DATA_DIR: z.string().min(1).optional(),
  ACP_CLAUDE_DIR: z.string().min(1).optional(),
  CLAUDE_CONFIG_DIR: z.string().min(1).optional(),
  CODEX_HOME: z.string().min(1).optional(),
  ACP_MODE: z.enum(['live', 'demo']).default('live'),
  ACP_POLL_INTERVAL_MS: positiveInt('ACP_POLL_INTERVAL_MS').default(5_000),
  ACP_ACTIVE_WINDOW_MS: positiveInt('ACP_ACTIVE_WINDOW_MS').default(120_000),
  ACP_STALE_AFTER_MS: positiveInt('ACP_STALE_AFTER_MS').default(1_800_000),
  ACP_MANAGED: z.enum(['on', 'off']).optional(),
  ACP_RUN_TIMEOUT_MS: positiveInt('ACP_RUN_TIMEOUT_MS').default(7_200_000),
  // A program name on the PATH or a path to it; passed as the first element of an argument array,
  // never through a shell (ADR-0031 §3). No control characters, and never an option (`-x`).
  ACP_CODEX_BIN: z
    .string()
    .min(1, 'ACP_CODEX_BIN must not be empty')
    .max(1024, 'ACP_CODEX_BIN is too long')
    .refine(
      (v) =>
        !v.startsWith('-') &&
        v.trim() === v &&
        [...v].every((c) => c.charCodeAt(0) >= 0x20 && c !== '\u007f'),
      'ACP_CODEX_BIN must be one program name or path',
    )
    .default('codex'),
  // ADR-0034 CM-5: `off` keeps ticket runs from building or using a code map (measured runs).
  // The most roots (runs, chats, lead turns) that run at once (ADR-0044 §9). A bad value stops
  // start-up: a cap that silently fell back to the default would hide a typo.
  ACP_MAX_SESSIONS: z.coerce
    .number({ error: 'ACP_MAX_SESSIONS must be a number' })
    .int('ACP_MAX_SESSIONS must be an integer')
    .min(MIN_CONFIGURED_SESSIONS, `ACP_MAX_SESSIONS must be at least ${MIN_CONFIGURED_SESSIONS}`)
    .max(MAX_CONFIGURED_SESSIONS, `ACP_MAX_SESSIONS must be at most ${MAX_CONFIGURED_SESSIONS}`)
    .default(MAX_MANAGED_SESSIONS),
  ACP_CODE_MAP: z.enum(['on', 'off'], { error: 'ACP_CODE_MAP must be on or off' }).default('on'),
});

export interface ServerConfig {
  /** The most runs, chats and lead turns that run at once (ADR-0044 §9). */
  readonly maxSessions: number;
  /** The server only ever binds the loopback interface (AGENTS.md §3.8). */
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly dataDir: string;
  /** The user's home folder (Full auto's deny-read list, ADR-0022). */
  readonly homeDir: string;
  readonly claudeDir: string;
  /**
   * Codex's home (`CODEX_HOME`, else `~/.codex`): never read by the app (ADR-0031 owner decision
   * 4); only denied to Full auto's sandboxed commands (CX-4).
   */
  readonly codexHome: string;
  readonly mode: 'live' | 'demo';
  /** Demo data lives in its own file and is never mixed with live data (ADR-0007). */
  readonly databasePath: string;
  readonly hookTokenPath: string;
  readonly pollIntervalMs: number;
  readonly statusThresholds: { readonly activeWindowMs: number; readonly staleAfterMs: number };
  /**
   * Managed agents (Phase 3): `on`, `off`, or `auto` (unset): on in live mode, off in demo unless a
   * managed adapter is injected (tests and e2e). The real Agent SDK never runs in demo mode.
   */
  readonly managed: 'on' | 'off' | 'auto';
  /** A working run is stopped (agents TIMED_OUT) after this long (ADR-0013 §3). */
  readonly runTimeoutMs: number;
  /** The Codex program for managed Codex agents (ADR-0031): `codex` on the PATH by default. */
  readonly codexBin: string;
  /**
   * ADR-0034 (CM-5): `off` gives ticket runs no code map: no build at run start, no repository map,
   * no map summaries in a helper's starting points, and the `code_map` tool (still offered) refuses.
   * The Code map page and its refresh still work. Default `on`.
   */
  readonly codeMap: 'on' | 'off';
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface LoadConfigOptions {
  /** Injected for tests; defaults to `os.homedir()`. */
  homeDir?: string;
}

export function loadConfig(
  env: Readonly<Record<string, string | undefined>>,
  options: LoadConfigOptions = {},
): ServerConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`);
    throw new ConfigError(`Invalid configuration: ${issues.join('; ')}`);
  }
  const e = parsed.data;
  if (e.ACP_STALE_AFTER_MS < e.ACP_ACTIVE_WINDOW_MS) {
    throw new ConfigError(
      'Invalid configuration: ACP_STALE_AFTER_MS must be >= ACP_ACTIVE_WINDOW_MS',
    );
  }
  const home = options.homeDir ?? homedir();
  const dataDir = resolve(e.ACP_DATA_DIR ?? join(home, '.agent-control-plane'));
  return {
    host: '127.0.0.1',
    port: e.ACP_PORT,
    dataDir,
    homeDir: home,
    claudeDir: resolve(e.ACP_CLAUDE_DIR ?? e.CLAUDE_CONFIG_DIR ?? join(home, '.claude')),
    codexHome: resolve(e.CODEX_HOME ?? join(home, '.codex')),
    mode: e.ACP_MODE,
    databasePath: join(dataDir, e.ACP_MODE === 'demo' ? 'demo.sqlite' : 'acp.sqlite'),
    hookTokenPath: join(dataDir, 'hook-token'),
    pollIntervalMs: e.ACP_POLL_INTERVAL_MS,
    statusThresholds: {
      activeWindowMs: e.ACP_ACTIVE_WINDOW_MS,
      staleAfterMs: e.ACP_STALE_AFTER_MS,
    },
    managed: e.ACP_MANAGED ?? 'auto',
    runTimeoutMs: e.ACP_RUN_TIMEOUT_MS,
    codexBin: e.ACP_CODEX_BIN,
    codeMap: e.ACP_CODE_MAP,
    maxSessions: e.ACP_MAX_SESSIONS,
  };
}
