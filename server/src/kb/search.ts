import type { KbIndex, KbIndexEntry, KbNote, KbSearchHit } from '@taskmaster/shared';
import { isOutside, repoLabel } from '@taskmaster/shared';

export const STOPWORDS = new Set<string>(['the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had', 'her', 'was', 'one', 'our', 'out', 'has', 'him', 'his', 'how', 'its', 'may', 'new', 'now', 'old', 'see', 'two', 'who', 'did', 'get', 'let', 'put', 'say', 'she', 'too', 'use', 'with', 'this', 'that', 'from', 'have', 'they', 'will', 'what', 'when', 'your', 'about', 'which', 'their', 'there', 'would', 'could', 'should', 'these', 'those', 'then', 'than', 'them', 'into', 'been', 'were', 'also', 'just', 'like', 'some', 'such', 'only', 'over', 'does', 'doing', 'done', 'here', 'where', 'while', 'being', 'make', 'need', 'want', 'please', 'thanks', 'fix', 'fixes', 'test', 'tests', 'run', 'runs', 'file', 'files', 'code', 'add', 'update', 'change', 'check', 'look', 'show', 'help', 'try', 'work', 'works', 'working', 'thing', 'things', 'implement', 'create', 'remove', 'read', 'write', 'build', 'issue', 'error', 'bug', 'function', 'class', 'method', 'variable', 'return', 'import', 'export', 'const', 'var', 'true', 'false', 'null', 'undefined', 'is', 'it', 'at', 'to', 'in', 'of', 'on', 'be', 'do', 'if', 'or', 'as', 'by', 'we', 'my', 'me', 'no', 'so', 'up', 'an', 'us', 'am', 'he', 'go', 'ok', 'im', 'ive', 'ill', 'ca', 'don', 'doesn', 'didn', 'isn', 'wasn', 'aren', 'won', 'cant', 'couldn', 'shouldn', 'wouldn', 'hasn', 'haven', 'must', 'after', 'before', 'more', 'most', 'each', 'other', 'very', 'same', 'still', 'again', 'why', 'because', 'both', 'few', 'many', 'much', 'every', 'another', 'first', 'last', 'next', 'under', 'between', 'through', 'during', 'above', 'below', 'off', 'down', 'once', 'whether', 'either', 'got', 'going', 'ever', 'never', 'yes', 'yeah', 'hey', 'hi', 'hello']);

export const SEARCH_COMMAND = 'node /Users/meet/workspace/meet-taskmaster/server/bin/taskmaster.js kb search <words>';
const STALE_DAYS = 60;
const DAY_MS = 86_400_000;

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_-]+/g) ?? []).filter((word) => word.length >= 2 && !STOPWORDS.has(word));
}

// One rule for both sides: a token also stands for its parts split at "-" and "_" ("zip-root" matches "zip" and "root").
export function terms(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of tokenize(text)) {
    out.add(word);
    if (/[-_]/.test(word)) for (const part of tokenize(word.replace(/[-_]+/g, ' '))) out.add(part);
  }
  return out;
}

/** A when.repos item covers a repo when it is equal, a "/"-boundary prefix, "*", or "workspace" for a repo that is not outside (null or absolute). */
export function repoMatches(repos: readonly string[], repo: string | null): boolean {
  return repos.some((item) => item === '*' || (repo !== null && ((item === 'workspace' && !isOutside(repo)) || repo === item || repo.startsWith(`${item}/`))));
}

/** The distinct words of a query or prompt, in order of first appearance, under the same rule as the note side. */
export function queryWords(text: string): string[] {
  return [...terms(text)];
}

export function indexEntry(note: KbNote): KbIndexEntry {
  return { id: note.id, title: note.title, tags: note.tags, repos: note.when.repos, kind: note.kind, status: note.status, lastConfirmedAt: note.lastConfirmedAt };
}

export function score(index: KbIndexEntry, note: KbNote | null, words: string[]): number {
  const title = terms(index.title);
  const tags = new Set(index.tags.flatMap((tag) => [...terms(tag)]));
  const body = note === null ? new Set<string>() : terms(note.body);
  let total = 0;
  let anchored = false;
  for (const word of new Set(words)) {
    if (title.has(word)) { total += 3; anchored = true; }
    if (tags.has(word)) { total += 2; anchored = true; }
    if (body.has(word)) total += 1;
  }
  return anchored ? total : 0;
}

// Ties: score desc, then lastConfirmedAt desc, then id desc.
function rank<T extends { score: number; entry: KbIndexEntry }>(items: T[]): T[] {
  return items.sort((a, b) => b.score - a.score || b.entry.lastConfirmedAt - a.entry.lastConfirmedAt || (a.entry.id < b.entry.id ? 1 : a.entry.id > b.entry.id ? -1 : 0));
}

export function search(notes: KbNote[], query: string, opts: { repo?: string | null; limit?: number } = {}): KbSearchHit[] {
  const words = queryWords(query);
  const hits = notes
    .filter((note) => note.status === 'active' && (opts.repo === undefined || repoMatches(note.when.repos, opts.repo)))
    .map((note) => ({ note, score: score(indexEntry(note), note, words), entry: indexEntry(note) }))
    .filter((hit) => hit.score > 0);
  return rank(hits).slice(0, opts.limit ?? 10).map(({ note, score: value }) => ({ note, score: value }));
}

export function surface(index: KbIndex, prompt: string, repo: string | null, limit = 3): KbIndexEntry[] {
  const words = queryWords(prompt);
  const hits = index.notes
    .filter((entry) => entry.status === 'active' && repoMatches(entry.repos, repo))
    .map((entry) => ({ entry, score: score(entry, null, words) }))
    .filter((hit) => hit.score > 0);
  return rank(hits).slice(0, limit).map((hit) => hit.entry);
}

// now defaults to index.builtAt; a caller that keeps an old index passes the current time so the stale count does not lag.
export function kbHint(index: KbIndex, repo: string | null, now: number = index.builtAt): string {
  const inScope = index.notes.filter((entry) => entry.status === 'active' && repoMatches(entry.repos, repo));
  const cut = now - STALE_DAYS * DAY_MS;
  const stale = inScope.filter((entry) => entry.lastConfirmedAt < cut).length;
  const label = repoLabel(repo);
  const latest = [...inScope].sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).slice(0, 3).map((entry) => entry.title);
  return `${inScope.length} notes apply to ${label} (${stale} flagged stale). Search: ${SEARCH_COMMAND}\n${latest.length === 0 ? 'No notes yet for this repo.' : `Latest: ${latest.join('; ')}`}`;
}
