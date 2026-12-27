// ADR-0043 §6: every `sbx exec` goes through the one gateway (`vm/vm-exec.ts`). Reads the server's
// own source files only.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', '..', 'src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith('.ts')
        ? [join(dir, e.name)]
        : [],
  );
}

describe('the exec gateway is the only way to run `sbx exec` (ADR-0043 §6)', () => {
  it('only the gateway and the sbx client spawn `sbx`; the client execs only to start a VM', () => {
    const spawning = sources(SRC)
      .filter((file) => /spawn\(\s*'sbx'/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(SRC, file))
      .sort();
    expect(spawning).toEqual(['vm/sbx-client.ts', 'vm/vm-exec.ts']);
    const client = readFileSync(join(SRC, 'vm', 'sbx-client.ts'), 'utf8');
    // The client's argv builders: `exec` appears only through `sbxStartArgv` (under the lock).
    const builders = [...client.matchAll(/sbx[A-Z][A-Za-z]*Argv/g)].map((m) => m[0]);
    // The `sbx policy` builders (ADR-0043 §7) build `policy ls|allow|rm`, never `exec`.
    expect([...new Set(builders)].sort()).toEqual([
      'sbxCreateArgv',
      'sbxListArgv',
      'sbxPolicyAllowArgv',
      'sbxPolicyListArgv',
      'sbxPolicyRemoveArgv',
      'sbxRemoveArgv',
      'sbxStartArgv',
      'sbxStopArgv',
      'sbxVersionArgv',
    ]);
  });

  it('no other module builds an exec command and runs it some other way', () => {
    const execBuilders =
      /sbx(AgentExec|AgentStop|AgentPrepare|ClaudeVersion|VmPlace|VmOverwrite|VmRemove|VmSnapshot)Argv\(/;
    for (const file of sources(SRC)) {
      const text = readFileSync(file, 'utf8');
      if (!execBuilders.test(text)) continue;
      const name = relative(SRC, file);
      // Their argv only ever goes to the gateway (`gateway.run`/`launch`, or `exec.run`, which is
      // the gateway's), never to a spawn or an execFile.
      expect(/execFile|child_process'/.test(text.replace(/import type[^;]*;/g, '')), name).toBe(
        false,
      );
    }
  });
});
