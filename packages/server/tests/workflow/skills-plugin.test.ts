// Synthetic skill folders in temp directories only; the real ~/.claude is never touched (R-G).
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_SKILL_BYTES } from '@acp/core';
import {
  createSkillsPlugins,
  parseSkillFile,
  reducedSkill,
} from '../../src/workflow/skills-plugin.js';
import { createVmLayout } from '../../src/workspace/index.js';
import { tempDir } from '../workspace/helpers.js';
import { emulatedVm } from '../workspace/vm-reach.js';

const RUN = 'run-1';

function skill(root: string, name: string, body: string | Buffer): void {
  mkdirSync(join(root, '.claude', 'skills', name), { recursive: true });
  writeFileSync(join(root, '.claude', 'skills', name, 'SKILL.md'), body);
}

describe('parseSkillFile', () => {
  it('reads a plain, a quoted and a block description', () => {
    expect(parseSkillFile('---\nname: a\ndescription: Short one.\n---\nBody\n')).toEqual({
      description: 'Short one.',
      body: 'Body\n',
    });
    expect(parseSkillFile('---\ndescription: "Has: a colon"\n---\n').description).toBe(
      'Has: a colon',
    );
    expect(parseSkillFile("---\ndescription: 'It''s quoted'\n---\n").description).toBe(
      "It's quoted",
    );
    expect(
      parseSkillFile('---\ndescription: >\n  Folded\n  text\nname: x\n---\n').description,
    ).toBe('Folded text');
    expect(parseSkillFile('---\ndescription: |\n  Line one\n  Line two\n---\n').description).toBe(
      'Line one\nLine two',
    );
    expect(parseSkillFile('---\ndescription: Plain\n  continued\n---\n').description).toBe(
      'Plain continued',
    );
  });

  it('keeps a file without front matter as the body, and handles CRLF', () => {
    expect(parseSkillFile('# Just text\n')).toEqual({ description: '', body: '# Just text\n' });
    expect(parseSkillFile('---\r\ndescription: Windows\r\n---\r\nBody\r\n')).toEqual({
      description: 'Windows',
      body: 'Body\r\n',
    });
  });
});

describe('reducedSkill', () => {
  it('keeps only name and description; allowed-tools, hooks and model are dropped', () => {
    const text = [
      '---',
      'name: other-name',
      'description: Review code.',
      'allowed-tools: Bash(rm:*), Write',
      'model: opus',
      'hooks:',
      '  PreToolUse: run-me',
      '---',
      'Steps.',
      '',
    ].join('\n');
    expect(reducedSkill('code-review', text)).toBe(
      '---\nname: code-review\ndescription: "Review code."\n---\nSteps.\n',
    );
  });

  it('cannot be broken out of by a description that looks like YAML', () => {
    const text = '---\ndescription: "x\\nallowed-tools: Bash"\n---\nBody\n';
    const reduced = reducedSkill('safe', text);
    expect(reduced.split('\n').filter((l) => l.startsWith('allowed-tools'))).toEqual([]);
    expect(reduced).toContain('description: "x\\nallowed-tools: Bash"');
  });
});

describe('createSkillsPlugins (ADR-0019 §4)', () => {
  function setup() {
    const dataDir = tempDir('acp-plugin-data-');
    const homeDir = tempDir('acp-plugin-home-');
    const root = tempDir('acp-plugin-repo-');
    return {
      dataDir,
      homeDir,
      root,
      plugins: createSkillsPlugins({ dataDir, skills: { homeDir } }),
    };
  }

  it('builds a skills-only plugin and refuses what the path rules refuse', async () => {
    const { dataDir, homeDir, root, plugins } = setup();
    skill(root, 'good', '---\nname: good\ndescription: Fine.\nallowed-tools: Bash\n---\nUse it.\n');
    const outside = tempDir('acp-plugin-outside-');
    skill(outside, 'linked', '---\ndescription: Not ours.\n---\n');
    symlinkSync(
      join(outside, '.claude', 'skills', 'linked'),
      join(root, '.claude', 'skills', 'linked'),
    );
    mkdirSync(join(root, '.claude', 'skills', 'file-link'));
    symlinkSync(
      join(outside, '.claude', 'skills', 'linked', 'SKILL.md'),
      join(root, '.claude', 'skills', 'file-link', 'SKILL.md'),
    );
    skill(root, 'too-big', 'x'.repeat(MAX_SKILL_BYTES + 1));
    skill(root, 'not-text', Buffer.from([0xff, 0xfe, 0x00, 0x41]));

    const built = await plugins.build({
      runId: RUN,
      projectRoot: root,
      skills: ['good', 'linked', 'file-link', 'too-big', 'not-text', 'missing', 'good'],
    });
    const path = join(dataDir, 'runs', RUN, 'skills-plugin');
    expect(built).toEqual({
      path,
      skills: ['good'],
      refused: ['linked', 'file-link', 'too-big', 'not-text', 'missing'],
    });
    expect(readdirSync(path).sort()).toEqual(['.claude-plugin', 'skills']);
    expect(readdirSync(join(path, '.claude-plugin'))).toEqual(['plugin.json']);
    expect(readdirSync(join(path, 'skills'))).toEqual(['good']);
    expect(readFileSync(join(path, 'skills', 'good', 'SKILL.md'), 'utf8')).toBe(
      '---\nname: good\ndescription: "Fine."\n---\nUse it.\n',
    );
    expect(existsSync(join(homeDir, '.claude'))).toBe(false);
  });

  it("never copies the owner's personal skills, even for a project at the home directory", async () => {
    const { homeDir, plugins } = setup();
    skill(homeDir, 'personal', '---\ndescription: Mine.\n---\n');
    const built = await plugins.build({ runId: RUN, projectRoot: homeDir, skills: ['personal'] });
    expect(built.skills).toEqual([]);
    expect(built.refused).toEqual(['personal']);
  });

  it('removes a run plugin, and every plugin on start', async () => {
    const { dataDir, root, plugins } = setup();
    skill(root, 'good', '---\ndescription: Fine.\n---\n');
    await plugins.build({ runId: RUN, projectRoot: root, skills: ['good'] });
    await plugins.build({ runId: 'run-2', projectRoot: root, skills: ['good'] });
    await plugins.remove(RUN);
    expect(existsSync(join(dataDir, 'runs', RUN))).toBe(false);
    expect(await plugins.cleanupAll()).toBe(1);
    expect(existsSync(join(dataDir, 'runs', 'run-2', 'skills-plugin'))).toBe(false);
    await expect(
      plugins.build({ runId: '../x', projectRoot: root, skills: ['good'] }),
    ).rejects.toThrow(/unsafe run id/);
  });
});

describe('createSkillsPlugins into a target folder (ADR-0043)', () => {
  function vmTarget() {
    const dataDir = tempDir('acp-plugin-data-');
    const folder = join(dataDir, 'projects', 'proj-a');
    mkdirSync(join(folder, 'runs', RUN), { recursive: true });
    const vm = emulatedVm(() => folder);
    const layout = createVmLayout({
      dataDir,
      projectRootOf: () => folder,
      exec: vm.exec,
      argv: vm.argv,
    });
    const dir = join(folder, 'runs', RUN);
    return { dataDir, folder, dir, layout, vm };
  }

  it('builds the plugin in a host-only stage folder and places it from inside the VM in a new folder', async () => {
    const project = tempDir('acp-plugin-project-');
    skill(
      project,
      'lint',
      '---\nname: lint\ndescription: Lint it.\nallowed-tools: Bash\n---\nSteps.\n',
    );
    const { dataDir, dir, layout, vm } = vmTarget();
    const staged: string[] = [];
    const plugins = createSkillsPlugins({ dataDir });
    const into = {
      dir,
      stage: async () => {
        const s = await layout.stage();
        staged.push(s);
        return s;
      },
      place: (from: string, parent: string, name: string) => layout.place(from, parent, name),
    };
    const built = await plugins.build({
      runId: RUN,
      projectRoot: project,
      skills: ['lint', 'missing'],
      into,
    });
    expect(built.skills).toEqual(['lint']);
    expect(built.refused).toEqual(['missing']);
    expect(built.path).toMatch(new RegExp(`^${dir}/skills-plugin-[0-9a-f-]{36}$`));
    expect(
      JSON.parse(readFileSync(join(built.path, '.claude-plugin', 'plugin.json'), 'utf8')),
    ).toEqual({ name: 'acp-skills' });
    const text = readFileSync(join(built.path, 'skills', 'lint', 'SKILL.md'), 'utf8');
    expect(text).toContain('description: "Lint it."');
    expect(text).not.toContain('allowed-tools');
    // ADR-0043 §6: one in-VM place command naming the new folder; the VM was made to run.
    expect(vm.commands).toHaveLength(1);
    expect(vm.commands[0]?.slice(0, 5)).toEqual([
      '--no-input',
      'exec',
      '-i',
      'acp-p-proj-a',
      'bash',
    ]);
    expect(vm.commands[0]?.slice(-3)).toEqual(['acp-place', dir, built.path]);
    expect(vm.starts).toBe(1);
    // Written outside the project folder, and the stage folder is gone afterwards.
    expect(staged).toHaveLength(1);
    expect(staged[0]?.startsWith(join(dataDir, 'vm-staging'))).toBe(true);
    expect(existsSync(staged[0] ?? '')).toBe(false);
    // A second build (another agent) gets its own folder; the first is untouched.
    const again = await plugins.build({ runId: RUN, projectRoot: project, skills: ['lint'], into });
    expect(again.path).not.toBe(built.path);
    expect(existsSync(join(built.path, 'skills', 'lint', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(dataDir, 'runs'))).toBe(false);
  });

  it('refuses when the VM refuses the new folder, and removes the stage', async () => {
    const project = tempDir('acp-plugin-project-');
    skill(project, 'lint', '---\ndescription: x\n---\n');
    const { dataDir, dir, layout, vm } = vmTarget();
    const plugins = createSkillsPlugins({ dataDir });
    let stage = '';
    vm.failNext = true;
    await expect(
      plugins.build({
        runId: RUN,
        projectRoot: project,
        skills: ['lint'],
        into: {
          dir,
          stage: async () => (stage = await layout.stage()),
          place: (f, p, n) => layout.place(f, p, n),
        },
      }),
    ).rejects.toThrow(/did not succeed|emulated command failed/);
    expect(existsSync(stage)).toBe(false);
  });
});
