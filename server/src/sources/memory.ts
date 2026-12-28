import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { MemoryFile } from '@taskmaster/shared';

// Claude Code's own memory: <claudeHome>/projects/<project>/memory/*.md. Read-only; nothing here writes.

function realOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** The project and name of a real path that is a .md file directly in some <projects>/<project>/memory, else null. */
function memoryParts(projectsReal: string, real: string): { project: string; name: string } | null {
  const parts = relative(projectsReal, real).split(sep);
  const [project, folder, name] = parts;
  if (parts.length !== 3 || folder !== 'memory' || !name.endsWith('.md') || project === '..') return null;
  return { project, name };
}

/** Every memory file, sorted by project and then name. A symlink that leads out of a memory folder is not listed. */
export function listMemory(claudeHome: string): MemoryFile[] {
  const projects = join(claudeHome, 'projects');
  const projectsReal = realOrNull(projects);
  if (projectsReal === null) return [];
  const files: MemoryFile[] = [];
  try {
    for (const project of readdirSync(projects)) {
      let names: string[];
      try {
        names = readdirSync(join(projects, project, 'memory'));
      } catch {
        continue;
      }
      for (const name of names) {
        const path = join(projects, project, 'memory', name);
        const real = realOrNull(path);
        if (real === null || memoryParts(projectsReal, real) === null) continue;
        const stats = statSync(real);
        if (stats.isFile()) files.push({ project, name, path, bytes: stats.size, updatedAt: Math.round(stats.mtimeMs) });
      }
    }
  } catch {
    return [];
  }
  return files.sort((a, b) => (a.project < b.project ? -1 : a.project > b.project ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export type MemoryRead = { text: string } | { error: 'forbidden' | 'missing' };

/** The text of a memory file; forbidden for any path whose real location is not a memory .md file, missing for one that is not there. */
export function readMemory(claudeHome: string, path: string): MemoryRead {
  const projectsReal = realOrNull(join(claudeHome, 'projects'));
  if (projectsReal === null) return { error: 'forbidden' };
  const real = realOrNull(resolve(path));
  if (real === null) {
    // Not there: a path that would be inside a memory folder is missing, anything else is not for this route.
    return memoryParts(join(claudeHome, 'projects'), resolve(path)) === null ? { error: 'forbidden' } : { error: 'missing' };
  }
  if (memoryParts(projectsReal, real) === null) return { error: 'forbidden' };
  try {
    return { text: readFileSync(real, 'utf8') };
  } catch {
    return { error: 'missing' };
  }
}
