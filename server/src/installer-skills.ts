import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Linking the repo's skills (skills/<name>) into Claude Code's skills directory, so that edits in the repo are live. Only symlinks
// that point into the repo are ever created or removed; anything else at a path is left alone.

export type SkillStatus = 'added' | 'unchanged' | 'conflict' | 'removed';

// The skills that were called workbus-*: a link to one of them, left by an earlier install, is removed by the next install.
const LEGACY_SKILLS = ['workbus-kb', 'workbus-vocab'];

export interface SkillsOptions {
  skillsDir?: string;
  repoSkillsDir?: string;
  dryRun?: boolean;
}

export interface SkillEntry {
  name: string;
  link: string;
  target: string;
  status: SkillStatus;
}

export function defaultSkillsDir(): string {
  return join(homedir(), '.claude', 'skills');
}

export function defaultRepoSkillsDir(): string {
  return fileURLToPath(new URL('../../skills', import.meta.url));
}

function skillNames(repoSkillsDir: string): string[] {
  return readdirSync(repoSkillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Where the symlink at `path` points, as an absolute path; null when `path` is not a symlink (or not there). */
function linkTarget(path: string): string | null {
  try {
    if (!lstatSync(path).isSymbolicLink()) return null;
  } catch {
    return null;
  }
  const raw = readlinkSync(path);
  return isAbsolute(raw) ? raw : resolve(dirname(path), raw);
}

export function installSkills(options: SkillsOptions = {}): SkillEntry[] {
  const skillsDir = resolve(options.skillsDir ?? defaultSkillsDir());
  const repoSkillsDir = resolve(options.repoSkillsDir ?? defaultRepoSkillsDir());
  const entries = skillNames(repoSkillsDir).map((name): SkillEntry => {
    const link = join(skillsDir, name);
    const target = join(repoSkillsDir, name);
    if (linkTarget(link) === target) return { name, link, target, status: 'unchanged' };
    const taken = (() => {
      try {
        lstatSync(link);
        return true;
      } catch {
        return false;
      }
    })();
    return { name, link, target, status: taken ? 'conflict' : 'added' };
  });
  for (const name of LEGACY_SKILLS) {
    const link = join(skillsDir, name);
    const target = linkTarget(link);
    if (target === null || !target.endsWith(`/skills/${name}`)) continue;
    entries.push({ name, link, target, status: 'removed' });
    if (options.dryRun !== true) rmSync(link);
  }
  if (options.dryRun !== true) {
    for (const entry of entries) {
      if (entry.status !== 'added') continue;
      mkdirSync(skillsDir, { recursive: true });
      symlinkSync(entry.target, entry.link);
    }
  }
  return entries;
}

export interface SkillRemoval {
  name: string;
  link: string;
}

/** Removes the symlinks in the skills directory that point into the repo's skills directory; other entries stay. */
export function uninstallSkills(options: Omit<SkillsOptions, 'dryRun'> = {}): SkillRemoval[] {
  const skillsDir = resolve(options.skillsDir ?? defaultSkillsDir());
  const repoSkillsDir = resolve(options.repoSkillsDir ?? defaultRepoSkillsDir());
  const prefix = `${repoSkillsDir}/`;
  if (!existsSync(skillsDir)) return [];
  const removals: SkillRemoval[] = [];
  for (const name of readdirSync(skillsDir).sort()) {
    const link = join(skillsDir, name);
    const target = linkTarget(link);
    if (target === null || !target.startsWith(prefix)) continue;
    rmSync(link);
    removals.push({ name, link });
  }
  return removals;
}
