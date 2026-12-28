import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Dispatch, LedgerRow } from '@taskmaster/shared';
import { isHarnessText } from '../sources/transcript';
import { isRecord } from '../util/values';
import type { Exec } from './exec';
import type { PastWork, RepoCandidate } from './suggest';

// The evidence suggestRepos reads, gathered from disk and git: which repos are linked worktrees, which have a code term, what ran where.

const GREP_MS = 4000;
const PARALLEL = 8;
const NOT_CODE = ['*.md', '*.json', '*.txt', '*.lock', '*.csv', '*.svg'].map((glob) => `:(exclude,glob)**/${glob}`);
const TICKET = /(?<![A-Za-z0-9])AS-\d+(?!\d)/gi;

/** A linked worktree has a `.git` file, not a directory; it is another checkout of a repo that is listed already. */
export function candidates(repos: { repo: string; dir: string }[]): (RepoCandidate & { dir: string })[] {
  return repos.map((r) => {
    let linked = false;
    try { linked = statSync(join(r.dir, '.git')).isFile(); } catch { /* gone: not linked */ }
    return { ...r, linked };
  });
}

/** The candidate a ledger or dispatch repo belongs to: itself, or the repo a worktree path under it was cut from. */
export function repoOfPath(path: string | null, repos: readonly string[]): string | null {
  if (path === null) return null;
  return repos.filter((r) => path === r || path.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0] ?? null;
}

export function ticketKeys(text: string): string[] {
  return [...new Set((text.match(TICKET) ?? []).map((k) => k.toUpperCase()))];
}

/** Past briefs and typed prompts with the repos they ran in. */
export function pastWork(dispatches: Dispatch[], prompts: Iterable<LedgerRow>, repos: readonly string[]): PastWork[] {
  const out: PastWork[] = [];
  for (const d of dispatches) {
    const at = [d.repo, ...d.extraRepos.map((e) => e.repo)].map((r) => repoOfPath(r, repos)).filter((r): r is string => r !== null);
    const text = `${d.title ?? ''}\n${d.brief}`.trim();
    if (at.length > 0 && text !== '') out.push({ repos: [...new Set(at)], text });
  }
  for (const row of prompts) {
    const repo = repoOfPath(row.repo, repos);
    const text = isRecord(row.payload) && typeof row.payload.text === 'string' ? row.payload.text : '';
    if (repo !== null && text.trim() !== '' && !isHarnessText(text)) out.push({ repos: [repo], text });
  }
  return out;
}

const LOG_MAX = 3000;
const MERGE = /^Merged? /i;

/** What each repo's history says was done there: its commit subjects and branch names, each one a past text of that repo. */
export async function repoHistory(exec: Exec, repos: { repo: string; dir: string }[]): Promise<PastWork[]> {
  const out: PastWork[] = [];
  await pool(repos, async ({ repo, dir }) => {
    const log = await exec('git', ['log', '--all', `-n${String(LOG_MAX)}`, '--format=%s'], { cwd: dir, timeoutMs: GREP_MS });
    const refs = await exec('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'], { cwd: dir, timeoutMs: GREP_MS });
    const lines = new Set([...log.stdout.split('\n').filter((l) => !MERGE.test(l)), ...refs.stdout.split('\n').map((l) => l.replace(/^origin\//, ''))]);
    for (const text of lines) if (text.trim() !== '') out.push({ repos: [repo], text });
  });
  return out;
}

/** Per ticket key, the repos whose branch names or commit subjects name it. */
export function ticketRepoMap(history: PastWork[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const h of history) {
    for (const key of ticketKeys(h.text)) {
      const at = out.get(key) ?? [];
      for (const r of h.repos) if (!at.includes(r)) at.push(r);
      out.set(key, at);
    }
  }
  return out;
}

/** a -> b -> the share of the tickets that ran in a that also ran in b. */
export function repoPairs(tickets: Map<string, string[]>): Map<string, Map<string, number>> {
  const alone = new Map<string, number>();
  const both = new Map<string, Map<string, number>>();
  for (const at of tickets.values()) {
    for (const a of at) {
      alone.set(a, (alone.get(a) ?? 0) + 1);
      for (const b of at) if (a !== b) both.set(a, (both.get(a) ?? new Map<string, number>()).set(b, (both.get(a)?.get(b) ?? 0) + 1));
    }
  }
  for (const [a, row] of both) for (const [b, n] of row) row.set(b, n / alone.get(a)!);
  return both;
}

async function pool<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const run = async (): Promise<void> => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, run));
}

// Many -i patterns in one grep are slow out of proportion in a large repo, so the plain words go four at a time.
const PLAIN_BATCH = 4;

/** Per code term, the repos whose tracked files hold it as a whole word or as a file name. */
export async function codeEvidence(exec: Exec, repos: { repo: string; dir: string }[], words: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (words.length === 0) return out;
  const files = words.filter((w) => w.includes('.'));
  const stem = (w: string): string => (w.includes('.') ? w.slice(0, w.lastIndexOf('.')) : w);
  const idents = [...new Set(words.map(stem).filter((w) => w.length >= 6))];
  const plain = idents.filter((w) => /^[a-z]+$/.test(w));
  const exact = idents.filter((w) => !plain.includes(w));
  const batches: { flags: string[]; words: string[] }[] = exact.length > 0 ? [{ flags: [], words: exact }] : [];
  for (let i = 0; i < plain.length; i += PLAIN_BATCH) batches.push({ flags: ['-i'], words: plain.slice(i, i + PLAIN_BATCH) });
  await pool(repos, async ({ repo, dir }) => {
    const found = new Set<string>();
    for (const batch of batches) {
      const grep = await exec('git', ['grep', '-I', ...batch.flags, '-o', '-h', '-w', '-F', ...batch.words.flatMap((w) => ['-e', w]), '--', '.', ...NOT_CODE], { cwd: dir, timeoutMs: GREP_MS });
      for (const line of grep.stdout.split('\n')) if (line !== '') found.add(batch.flags.length > 0 ? line.toLowerCase() : line);
    }
    if (files.length > 0) {
      const ls = await exec('git', ['ls-files', '--', ...files.map((f) => `:(glob)**/${f}`)], { cwd: dir, timeoutMs: GREP_MS });
      for (const line of ls.stdout.split('\n')) if (line !== '') found.add(line.slice(line.lastIndexOf('/') + 1));
    }
    for (const word of words) {
      if (!found.has(word) && !found.has(stem(word))) continue;
      out.set(word, [...(out.get(word) ?? []), repo]);
    }
  });
  for (const [word, at] of out) {
    if (at.length > repos.length / 3) out.delete(word);
    else out.set(word, at.sort());
  }
  return out;
}
