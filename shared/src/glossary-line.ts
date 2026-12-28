import type { GlossaryEntry } from './types';

export const OUTSIDE_LABEL = 'sessions outside the workspace';
export const ROOT_LABEL = 'the workspace root';

/** True for a repo that is null or an absolute path: a session outside the workspace. */
export function isOutside(repo: string | null): boolean {
  return repo === null || repo.startsWith('/');
}

/** True when `path` is the repo or a parent directory of it. */
export function pathCovers(path: string, repo: string): boolean {
  return repo === path || repo.startsWith(`${path}/`);
}

/** The words a block's heading uses for a repo. */
export function repoLabel(repo: string | null): string {
  if (repo === null || isOutside(repo)) return OUTSIDE_LABEL;
  return repo === '.' ? ROOT_LABEL : repo;
}

/** One line of the block for an entry, without its newline. */
export function renderEntryLine(entry: GlossaryEntry, repo: string | null): string {
  if (entry.kind === 'rule') return `- ${entry.meaning}`;
  const own = repo === null ? undefined : entry.names.find((name) => pathCovers(name.repo, repo));
  let head = `**${own === undefined ? entry.term : own.name}**`;
  const others = entry.names.filter((name) => name !== own);
  if (others.length > 0) head += ` ${others.map((name) => `= ${name.name} in ${name.repo}`).join(', ')}`;
  if (entry.aliases.length > 0) head += ` (${entry.aliases.join(', ')})`;
  let line = `- ${head}: ${entry.meaning}`;
  if (entry.not !== null) line += ` Not: ${entry.not}`;
  const example = entry.examples[0];
  if (example !== undefined) line += ` e.g. "${example.say}" → ${example.infer}`;
  if (entry.detail !== null) line += ` (more: taskmaster vocab get ${entry.slug})`;
  return line;
}
