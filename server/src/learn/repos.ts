import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { listRepos } from '../dispatch/repos';
import { baseRepo, memoryProject } from './collect';

export interface RepoNames {
  /** The one name of a repo however it was reached (a symlink, a worktree); '.' stays '.', null when it is outside the workspace. */
  repo(repo: string | null): string | null;
  /** The repo a memory file's project folder belongs to, else null. */
  project(path: string): string | null;
}

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const realOrNull = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

const encode = (path: string): string => path.replace(/[^A-Za-z0-9]/g, '-');

export function repoNames(workspaceRoot: string): RepoNames {
  const root = real(workspaceRoot);
  let encoded: { name: string; prefix: string }[] | null = null;
  const known = (): { name: string; prefix: string }[] => {
    encoded ??= listRepos(workspaceRoot).flatMap(({ dir }) => {
      const name = relative(root, real(dir));
      return [...new Set([encode(dir), encode(real(dir))])].map((prefix) => ({ name, prefix }));
    }).sort((a, b) => b.prefix.length - a.prefix.length);
    return encoded;
  };
  return {
    repo(repo) {
      const base = baseRepo(repo);
      if (base === null) return null;
      if (base === '.') return '.';
      const found = realOrNull(isAbsolute(base) ? base : join(workspaceRoot, base));
      const name = found === null ? (isAbsolute(base) ? relative(workspaceRoot, base) : base) : relative(root, found);
      if (name === '') return '.';
      return name.startsWith('..') || isAbsolute(name) ? null : name;
    },
    project(path) {
      const folder = memoryProject(path) ?? path;
      return known().find(({ prefix }) => folder === prefix || folder.startsWith(`${prefix}-`))?.name ?? null;
    },
  };
}
