import type { GlossaryEntry } from '@taskmaster/shared';
import { isOutside, pathCovers } from '@taskmaster/shared';

type Scoped = Pick<GlossaryEntry, 'scope' | 'names'>;

function paths(entry: Scoped): string[] {
  return [...entry.scope.filter((item) => item !== '*' && item !== 'workspace'), ...entry.names.map((name) => name.repo)];
}

/** 0 = not in scope, 1 = '*', 2 = 'workspace', 3 = a repo path (or a name's repo). */
export function specificity(entry: Scoped, repo: string | null): number {
  if (repo === null || isOutside(repo)) return entry.scope.includes('*') ? 1 : 0;
  if (paths(entry).some((path) => pathCovers(path, repo))) return 3;
  if (entry.scope.includes('workspace')) return 2;
  return entry.scope.includes('*') ? 1 : 0;
}

export function inScope(entry: Scoped, repo: string | null): boolean {
  return specificity(entry, repo) > 0;
}

export function compareForRender(a: GlossaryEntry, b: GlossaryEntry, repo: string | null): number {
  if ((a.kind === 'rule') !== (b.kind === 'rule')) return a.kind === 'rule' ? -1 : 1;
  if (a.priority !== b.priority) return b.priority - a.priority;
  const bySpecificity = specificity(b, repo) - specificity(a, repo);
  if (bySpecificity !== 0) return bySpecificity;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}
