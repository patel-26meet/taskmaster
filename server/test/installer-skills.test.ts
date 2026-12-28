import { lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installSkills, uninstallSkills } from '../src/installer-skills';
import { useTempDirs } from './helpers/temp';

const tempDir = useTempDirs('taskmaster-installer-skills-');

function dirs(): { repo: string; home: string } {
  const root = tempDir();
  const repo = join(root, 'repo-skills');
  for (const name of ['taskmaster-kb', 'taskmaster-vocab']) {
    mkdirSync(join(repo, name), { recursive: true });
    writeFileSync(join(repo, name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
  }
  return { repo, home: join(root, 'skills') };
}

describe('installSkills', () => {
  it('adds one symlink per skill to the absolute repo path, and is unchanged on a rerun', () => {
    const { repo, home } = dirs();

    const first = installSkills({ skillsDir: home, repoSkillsDir: repo });

    expect(first.map((entry) => [entry.name, entry.status])).toEqual([['taskmaster-kb', 'added'], ['taskmaster-vocab', 'added']]);
    expect(readlinkSync(join(home, 'taskmaster-kb'))).toBe(join(repo, 'taskmaster-kb'));
    expect(readFileSync(join(home, 'taskmaster-vocab', 'SKILL.md'), 'utf8')).toContain('taskmaster-vocab');
    expect(installSkills({ skillsDir: home, repoSkillsDir: repo }).map((entry) => entry.status)).toEqual(['unchanged', 'unchanged']);
  });

  it('reports a real directory and a foreign symlink as conflicts and leaves them alone', () => {
    const { repo, home } = dirs();
    mkdirSync(join(home, 'taskmaster-kb'), { recursive: true });
    const elsewhere = join(tempDir(), 'other');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(home, 'taskmaster-vocab'));

    const result = installSkills({ skillsDir: home, repoSkillsDir: repo });

    expect(result.map((entry) => entry.status)).toEqual(['conflict', 'conflict']);
    expect(lstatSync(join(home, 'taskmaster-kb')).isDirectory()).toBe(true);
    expect(readlinkSync(join(home, 'taskmaster-vocab'))).toBe(elsewhere);
  });

  it('with dryRun writes nothing, not even the skills directory', () => {
    const { repo, home } = dirs();

    const result = installSkills({ skillsDir: home, repoSkillsDir: repo, dryRun: true });

    expect(result.map((entry) => entry.status)).toEqual(['added', 'added']);
    expect(() => lstatSync(home)).toThrow();
  });
});

describe('uninstallSkills', () => {
  it('removes the links into the repo and leaves foreign symlinks and real directories', () => {
    const { repo, home } = dirs();
    installSkills({ skillsDir: home, repoSkillsDir: repo });
    const elsewhere = join(tempDir(), 'other');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(home, 'foreign'));
    mkdirSync(join(home, 'real'));

    const removed = uninstallSkills({ skillsDir: home, repoSkillsDir: repo });

    expect(removed.map((entry) => entry.name)).toEqual(['taskmaster-kb', 'taskmaster-vocab']);
    expect(() => lstatSync(join(home, 'taskmaster-kb'))).toThrow();
    expect(readlinkSync(join(home, 'foreign'))).toBe(elsewhere);
    expect(lstatSync(join(home, 'real')).isDirectory()).toBe(true);
  });

  it('does nothing when the skills directory does not exist', () => {
    const { repo, home } = dirs();
    expect(uninstallSkills({ skillsDir: home, repoSkillsDir: repo })).toEqual([]);
  });
});

describe('the skill files of the repo', () => {
  const root = new URL('../../skills/', import.meta.url);
  const COMMAND = 'node ~/workspace/taskmaster/server/bin/taskmaster.js';

  for (const name of ['taskmaster-vocab', 'taskmaster-kb']) {
    it(`${name} has its frontmatter name, under 40 lines, and every command line starts with the full node form`, () => {
      const text = readFileSync(new URL(`${name}/SKILL.md`, root), 'utf8');
      const lines = text.split('\n');

      expect(lines[0]).toBe('---');
      expect(text).toContain(`\nname: ${name}\n`);
      expect(text).toMatch(/\ndescription: .+\n/);
      expect(lines.length).toBeLessThan(41);
      const commands = lines.filter((line) => /^\s+(node|taskmaster)\b/.test(line));
      expect(commands.length).toBeGreaterThan(2);
      for (const line of commands) expect(line.trim().startsWith(COMMAND)).toBe(true);
      expect(text).toContain('CLAUDE_SESSION_ID');
    });
  }
});

describe('installSkills and the old workbus-* links', () => {
  it('removes the links an earlier install made under the old names, and keeps other paths', () => {
    const home = tempDir();
    const repo = tempDir();
    mkdirSync(join(repo, 'taskmaster-kb'));
    symlinkSync('/old/meet-workbus/skills/workbus-kb', join(home, 'workbus-kb'));
    const elsewhere = tempDir();
    symlinkSync(elsewhere, join(home, 'workbus-vocab'));
    const result = installSkills({ skillsDir: home, repoSkillsDir: repo });
    expect(result.map((entry) => [entry.name, entry.status])).toEqual([['taskmaster-kb', 'added'], ['workbus-kb', 'removed']]);
    expect(() => lstatSync(join(home, 'workbus-kb'))).toThrow();
    expect(readlinkSync(join(home, 'workbus-vocab'))).toBe(elsewhere);
  });
});
