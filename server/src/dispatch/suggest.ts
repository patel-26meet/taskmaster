import type { GlossaryEntry, KbIndexEntry, RepoSuggestion } from '@taskmaster/shared';
import { specificity } from '../glossary/scope';
import { wordIn } from '../glossary/select';
import { repoMatches, terms } from '../kb/search';

// Which repos a brief is about, from evidence the caller gathered. Pure: no files, no git, no clock.

export interface RepoCandidate { repo: string; linked: boolean }
export interface PastWork { repos: string[]; text: string }
export interface SuggestInput {
  text: string;
  repos: RepoCandidate[];
  glossary: GlossaryEntry[];
  notes: KbIndexEntry[];
  past: PastModel;
  /** Repos this ticket already ran in; and per repo, the share of its parent and sibling tickets that ran there. */
  ticketRepos: string[];
  familyRepos: Map<string, number>;
  /** The parent ticket's text: a subtask often leaves the repo to it. */
  parentText: string;
  /** A code term of the text -> the repos whose tracked files have it. */
  code: Map<string, string[]>;
  /** a -> b -> the share of a's tickets that also ran in b. */
  pairs: Map<string, Map<string, number>>;
}
export interface SuggestResult { ranked: RepoSuggestion[]; picks: string[] }

export const WEIGHTS = { ticket: 20, family: 8, named: 10, namedParent: 6, code: 3, codeMax: 9, term: 2, termMax: 4, note: 1, noteMax: 2, past: 4 };
export type Weights = typeof WEIGHTS;
export const PICK_MIN = 4;
export const EXTRA_MIN = 6;
export const EXTRA_SHARE = 0.5;
export const PAIR_SHARE = 0.3;
export const PAIR_MIN = 0.1;
const PAIR_WEIGHT = 4;
const TITLE_WORDS_MAX = 8;
export const PICKS_MAX = 3;
const NOTE_WORDS = 3;
const CODE_TERMS_MAX = 16;
const PAST_MIN_DOCS = 3;
const PAST_MIN_IDF = 2;
const PAST_SMOOTH = 10;
const PAST_FULL_WORDS = 4;

const FILE = /[\w.-]*\w\.(?:tsx?|jsx?|mjs|py|go|sql|ya?ml|sh|proto|tf)\b/g;
const WORD = /[A-Za-z_][A-Za-z0-9_]{5,}/g;
const isIdentifier = (word: string): boolean => /[a-z0-9]_[a-z0-9]/i.test(word) || /[a-z][A-Z]/.test(word);

const flat = (text: string): string => ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
const baseOf = (repo: string): string => repo.slice(repo.lastIndexOf('/') + 1);

/** File names and snake_case or camelCase identifiers of a text, in order of first appearance: what a code search can tell repos apart by. */
export function codeTerms(text: string, title = ''): string[] {
  const out = new Set<string>();
  for (const word of [...terms(title)].filter((w) => /^[a-z]{6,}$/.test(w)).slice(0, TITLE_WORDS_MAX)) out.add(word);
  const bare = text.replace(/https?:\/\/\S+/g, ' ');
  for (const file of bare.match(FILE) ?? []) out.add(baseOf(file));
  for (const word of bare.replace(FILE, ' ').match(WORD) ?? []) if (isIdentifier(word)) out.add(word);
  return [...out].slice(0, CODE_TERMS_MAX + TITLE_WORDS_MAX);
}

/** The repos a text names by path or by folder name; a longer name is read first, so `app-sep` is never also `app`. */
export function namedRepos(text: string, repos: RepoCandidate[]): string[] {
  let rest = flat(text);
  const found: string[] = [];
  const mainBases = new Set(repos.filter((r) => !r.linked).map((r) => baseOf(r.repo)));
  const names = repos.flatMap((r) => [
    { repo: r.repo, name: flat(r.repo) },
    ...(r.linked && mainBases.has(baseOf(r.repo)) ? [] : [{ repo: r.repo, name: flat(baseOf(r.repo)) }]),
  ]).filter((n) => n.name.trim().length >= 4).sort((a, b) => b.name.length - a.name.length);
  for (const { repo, name } of names) {
    if (!rest.includes(name)) continue;
    rest = rest.split(name).join('  ');
    if (!found.includes(repo)) found.push(repo);
  }
  return found;
}

function appears(entry: GlossaryEntry, text: string): boolean {
  return [entry.term, ...entry.aliases, ...entry.names.map((n) => n.name)].some((word) => wordIn(word, text));
}

export interface PastModel { docs: number; size: Map<string, number>; words: Map<string, Map<string, number>> }

/** Counts, per word, the past texts of each repo that have it. Built once and kept: the corpus is every commit subject of every repo. */
export function pastModel(past: PastWork[], repos: readonly string[]): PastModel {
  const model: PastModel = { docs: 0, size: new Map(), words: new Map() };
  for (const p of past) {
    const at = p.repos.filter((r) => repos.includes(r));
    if (at.length === 0) continue;
    model.docs += 1;
    for (const r of at) model.size.set(r, (model.size.get(r) ?? 0) + 1);
    for (const word of terms(p.text)) {
      const counts = model.words.get(word) ?? new Map<string, number>();
      for (const r of at) counts.set(r, (counts.get(r) ?? 0) + 1);
      model.words.set(word, counts);
    }
  }
  return model;
}

/** Per repo, 0 to 1: how far the rare words of the text belong to that repo's past work rather than to the others'. */
export function pastShares(text: string, model: PastModel): Map<string, { share: number; words: string[] }> {
  const sums = new Map<string, { total: number; words: [string, number][] }>();
  let weightSum = 0;
  let known = 0;
  for (const word of terms(text)) {
    const counts = model.words.get(word);
    if (counts === undefined) continue;
    const having = Math.max(...counts.values());
    const idf = Math.log(model.docs / [...counts.values()].reduce((a, n) => a + n, 0));
    if (having < PAST_MIN_DOCS || idf < PAST_MIN_IDF) continue;
    const rate = new Map<string, number>();
    let all = 0;
    for (const [r, n] of counts) { const v = n < PAST_MIN_DOCS ? 0 : n / (model.size.get(r)! + PAST_SMOOTH); rate.set(r, v); all += v; }
    known += 1;
    weightSum += idf;
    for (const [r, v] of rate) {
      if (v === 0) continue;
      const s = sums.get(r) ?? { total: 0, words: [] };
      s.total += idf * (v / all);
      s.words.push([word, idf * (v / all)]);
      sums.set(r, s);
    }
  }
  const out = new Map<string, { share: number; words: string[] }>();
  const confidence = Math.min(1, known / PAST_FULL_WORDS);
  for (const [r, s] of sums) {
    out.set(r, { share: (s.total / weightSum) * confidence, words: s.words.sort((x, y) => y[1] - x[1]).slice(0, 3).map(([w]) => w) });
  }
  return out;
}

export function suggestRepos(input: SuggestInput, weights: Weights = WEIGHTS): SuggestResult {
  const named = namedRepos(input.text, input.repos);
  const namedByParent = namedRepos(input.parentText, input.repos);
  const open = input.repos.filter((r) => !r.linked || named.includes(r.repo) || input.ticketRepos.includes(r.repo));
  const past = pastShares(input.text, input.past);
  const words = [...terms(input.text)];
  const hitNotes = input.notes.filter((n) => n.status === 'active' && new Set([...terms(n.title), ...n.tags.flatMap((t) => [...terms(t)])].filter((w) => words.includes(w))).size >= NOTE_WORDS);
  const ranked = open.map(({ repo }): RepoSuggestion => {
    const why: string[] = [];
    let score = 0;
    if (input.ticketRepos.includes(repo)) { score += weights.ticket; why.push('this ticket ran here before'); }
    else if ((input.familyRepos.get(repo) ?? 0) > 0) { score += weights.family * input.familyRepos.get(repo)!; why.push('its parent or sibling tickets ran here'); }
    if (named.includes(repo)) { score += weights.named; why.push('named in the text'); }
    else if (namedByParent.includes(repo)) { score += weights.namedParent; why.push('named in the parent ticket'); }
    const code = [...input.code].filter(([, at]) => at.includes(repo));
    if (code.length > 0) {
      score += Math.min(weights.codeMax, code.reduce((sum, [, at]) => sum + weights.code / at.length, 0));
      why.push(`code has ${code.sort((a, b) => a[1].length - b[1].length).slice(0, 3).map(([t]) => t).join(', ')}`);
    }
    const entries = input.glossary.filter((e) => e.status === 'active' && e.kind !== 'rule' && specificity(e, repo) === 3 && appears(e, input.text));
    if (entries.length > 0) {
      score += Math.min(weights.termMax, entries.length * weights.term);
      why.push(`glossary: ${entries.slice(0, 3).map((e) => e.term).join(', ')}`);
    }
    const notes = hitNotes.filter((n) => repoMatches(n.repos.filter((r) => r !== '*' && r !== 'workspace'), repo));
    if (notes.length > 0) { score += Math.min(weights.noteMax, notes.length * weights.note); why.push(`${String(notes.length)} knowledge-base note${notes.length === 1 ? '' : 's'}`); }
    const share = past.get(repo);
    if (share !== undefined && share.share > 0) { score += weights.past * share.share; why.push(`past work: ${share.words.join(', ')}`); }
    return { repo, score: Math.round(score * 100) / 100, why };
  }).filter((r) => r.score > 0).sort((a, b) => b.score - a.score || (a.repo < b.repo ? -1 : 1));
  const top = ranked[0];
  if (top === undefined || top.score < PICK_MIN) return { ranked, picks: [] };
  const extras = ranked.filter((r) => {
    if (r === top) return false;
    const pair = input.pairs.get(top.repo)?.get(r.repo) ?? 0;
    const score = r.score + PAIR_WEIGHT * pair;
    return score >= EXTRA_MIN && score >= top.score * (pair >= PAIR_MIN ? PAIR_SHARE : EXTRA_SHARE);
  });
  const picks = [top, ...extras].slice(0, PICKS_MAX).map((r) => r.repo);
  return { ranked, picks };
}
