import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function listRepos(workspaceRoot: string, depth = 3): { repo: string; dir: string }[] {
  const found: { repo: string; dir: string }[] = [];
  const walk = (dir: string, rel: string, left: number): void => {
    let names: string[];
    try {
      names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      if (name === 'node_modules' || name.startsWith('.')) continue;
      const child = join(dir, name);
      const childRel = rel === '' ? name : `${rel}/${name}`;
      if (existsSync(join(child, '.git'))) found.push({ repo: childRel, dir: child });
      else if (left > 1) walk(child, childRel, left - 1);
    }
  };
  walk(workspaceRoot, '', depth);
  return found;
}
