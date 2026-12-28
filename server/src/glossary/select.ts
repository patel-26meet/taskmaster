import { createHash } from 'node:crypto';
import type { GlossaryEntry, GlossarySelection, LedgerRow } from '@taskmaster/shared';
import { renderEntryLine } from '@taskmaster/shared';
import type { Config } from '../config';
import { repoFromCwd } from '../config';
import { atStart } from './render';
import { isHarnessText } from '../sources/transcript';
import type { GlossaryStore } from '../store/glossary';
import type { Ledger } from '../store/ledger';
import { isRecord, textOrNull } from '../util/values';
import type { Judge } from './jev';
import { selectionState } from './jev';
import { isSecretLike } from './secrets';

export interface SelectInput { sessionId: string; agentId: string | null; agentType: string | null; cwd: string; prompt: string | null; mode: 'prompt' | 'subagent'; }
export interface SelectResult { text: string; picked: string[]; source: GlossarySelection['source']; ms: number; }

const MAX_JEV_MS = 750;   // the hook waits 1.0 s for the server
const LATE_FALLBACK_MS = 2000;
const BRIEF_MAX_AGE_MS = 60_000;
const MAX_SELECTIONS = 500;
const MAX_BRIEFS = 50;
const HEADING = '## Terms for this prompt';

interface Brief { at: number; type: string; prompt: string; claimed: boolean; }

const epochKey = (sessionId: string, agentId: string | null): string => `${sessionId}\0${agentId ?? ''}`;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const unit = (value: unknown, fallback: number): number => (typeof value === 'number' && value >= 0 && value <= 1 ? value : fallback);
const escape = (word: string): string => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function wordIn(word: string, text: string): boolean {
  return word !== '' && new RegExp(`(?<![\\p{L}\\p{N}_])${escape(word)}(?![\\p{L}\\p{N}_])`, 'iu').test(text);
}

function appearsIn(entry: GlossaryEntry, text: string): boolean {
  return [entry.term, ...entry.aliases, ...entry.names.map((name) => name.name)].some((word) => wordIn(word, text));
}

export class GlossarySelector {
  readonly #deps: { glossary: GlossaryStore; judge: Judge | null; ledger: Ledger; config: Config['glossarySelect']; workspaceRoot: string; now: () => number; scopesOf: (sessionId: string, cwd: string) => string[] };
  readonly #given = new Map<string, Set<string>>();
  readonly #source = new Map<string, string>();
  readonly #briefs = new Map<string, Brief[]>();
  readonly #selections = new Map<string, GlossarySelection>();

  constructor(deps: { glossary: GlossaryStore; judge: Judge | null; ledger: Ledger; config: Config['glossarySelect']; workspaceRoot: string; now?: () => number; scopesOf?: (sessionId: string, cwd: string) => string[] }) {
    this.#deps = { ...deps, now: deps.now ?? Date.now, scopesOf: deps.scopesOf ?? (() => []) };
  }

  startEpoch(sessionId: string, agentId: string | null, given: string[], source?: string): void {
    const key = epochKey(sessionId, agentId);
    this.#source.set(key, source ?? 'startup');
    const kept = source === 'resume' ? this.#given.get(key) : undefined;
    this.#given.set(key, new Set([...(kept ?? []), ...given]));
  }

  /** Feeds one ledger row: injected blocks, Agent briefs, and the selection rows a restart reads back. `full` is the payload before the ledger cut any field. */
  observe(row: LedgerRow, full?: Record<string, unknown>): void {
    const payload = full ?? row.payload;
    if (row.event === 'hook.PreToolUse' && payload.tool_name === 'Agent' && row.sessionId !== null && isRecord(payload.tool_input)) {
      const prompt = textOrNull(payload.tool_input.prompt);
      if (prompt === null) return;
      const list = this.#briefs.get(row.sessionId) ?? [];
      list.push({ at: row.at, type: textOrNull(payload.tool_input.subagent_type) ?? 'general-purpose', prompt, claimed: false });
      this.#briefs.set(row.sessionId, list.slice(-MAX_BRIEFS));
    } else if (row.event === 'glossary.injected' && row.sessionId !== null) {
      const slugs = Array.isArray(payload.slugs) ? payload.slugs.filter((slug): slug is string => typeof slug === 'string') : [];
      this.startEpoch(row.sessionId, row.agentId, slugs, textOrNull(payload.source) ?? undefined);
    } else if (row.event === 'glossary.selected') {
      if (payload.source === 'fallback') this.#undeliverLate(row, payload);
      this.#remember(row);
      if (payload.mode === 'subagent' && row.sessionId !== null) {
        const taken = (this.#briefs.get(row.sessionId) ?? []).find((brief) => !brief.claimed && sha256(brief.prompt) === payload.promptSha256);
        if (taken !== undefined) taken.claimed = true;
      }
    } else if (row.event === 'glossary.missed') {
      const selection = this.#selections.get(textOrNull(payload.selectionId) ?? '');
      const slug = textOrNull(payload.slug);
      if (selection !== undefined && slug !== null && !selection.missed.includes(slug)) selection.missed.push(slug);
    }
  }

  #undeliverLate(row: LedgerRow, payload: Record<string, unknown>): void {
    const late = [...this.#selections.values()].find((selection) =>
      selection.source !== 'fallback' && selection.delivered !== false && selection.sessionId === row.sessionId && selection.agentId === row.agentId
      && selection.promptSha256 === payload.promptSha256 && Math.abs(row.at - selection.at) <= LATE_FALLBACK_MS);
    if (late === undefined || row.sessionId === null) return;
    late.delivered = false;
    const kept = new Set(Array.isArray(payload.picked) ? payload.picked : []);
    const given = this.#given.get(epochKey(row.sessionId, row.agentId));
    for (const slug of late.picked) if (!kept.has(slug)) given?.delete(slug);
  }

  rebuild(rows: Iterable<LedgerRow>): void {
    const ordered = [...rows].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const row of ordered) this.observe(row);
  }

  selections(limit: number): GlossarySelection[] {
    return [...this.#selections.values()].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1)).slice(0, Math.max(0, limit));
  }

  markMissed(id: string, slug: string): boolean {
    const selection = this.#selections.get(id);
    if (selection === undefined) return false;
    if (selection.missed.includes(slug)) return true;
    selection.missed.push(slug);
    this.#deps.ledger.append({ event: 'glossary.missed', at: this.#deps.now(), sessionId: selection.sessionId, repo: selection.repo, agentId: selection.agentId, agentType: null, cliVersion: null, payload: { selectionId: id, slug } });
    return true;
  }

  async select(input: SelectInput): Promise<SelectResult> {
    const { glossary, judge, config, workspaceRoot, now } = this.#deps;
    const started = now();
    const repo = repoFromCwd(input.cwd, workspaceRoot);
    const text = input.mode === 'subagent' ? this.#claimBrief(input) : input.prompt;
    const key = epochKey(input.sessionId, input.agentId);
    if (!this.#given.has(key)) this.#given.set(key, new Set(glossary.render(repo, null).included));   // the start block of an epoch not seen
    const given = this.#given.get(key) ?? new Set<string>();
    const extra = this.#deps.scopesOf(input.sessionId, input.cwd).filter((scope) => scope !== repo);
    const seen = new Set<string>();
    const epoch = this.#source.get(key);
    const inPrefix = input.sessionId.startsWith('dispatch:') || (input.agentId === null && (epoch === undefined || epoch === 'startup' || epoch === 'resume'));
    const wide = extra.flatMap((scope) => glossary.list({ repo: scope, kind: 'term' })).filter((entry) => !inPrefix || !atStart(entry));
    const candidates = [...glossary.list({ repo, kind: 'term' }), ...wide]
      .filter((entry) => !given.has(entry.slug) && !seen.has(entry.slug) && seen.add(entry.slug));
    const literal = text === null ? [] : candidates.filter((entry) => appearsIn(entry, text));

    let picked = literal;
    let source: GlossarySelection['source'] = literal.length > 0 ? 'literal' : 'skipped';
    let scores: Record<string, number> = {};
    let inputTokens: number | null = null;
    const askable = text !== null && text !== '' && !isHarnessText(text) && !isSecretLike(text) && candidates.length > 0;
    if (askable && config.enabled) source = 'literal';   // no key, a late or a bad answer: the literal match stands
    if (askable && judge !== null && config.enabled) {
      try {
        const answer = await this.#ask(judge, repo, text, candidates);
        scores = answer.probs;
        inputTokens = answer.inputTokens;
        const bySlug = new Set(literal.map((entry) => entry.slug));
        picked = candidates.filter((entry) => bySlug.has(entry.slug) || (scores[entry.slug] ?? 0) >= config.threshold);
        source = 'jev';
      } catch {
        scores = {};
      }
    }

    const ms = now() - started;
    const row = this.#deps.ledger.append({
      event: 'glossary.selected', at: now(), sessionId: input.sessionId, repo, agentId: input.agentId, agentType: input.agentType, cliVersion: null,
      payload: {
        promptSha256: sha256(text ?? ''), source, picked: picked.map((entry) => entry.slug), scores, ms, inputTokens, mode: input.mode,
        threshold: config.threshold, nearMiss: config.nearMiss,
      },
    });
    this.#remember(row);
    const slugs = picked.map((entry) => entry.slug);
    const block = picked.length === 0 ? '' : [HEADING, ...picked.map((entry) => renderEntryLine(entry, repo))].join('\n');
    return { text: block, picked: slugs, source, ms };
  }

  async #ask(judge: Judge, repo: string | null, text: string, candidates: GlossaryEntry[]): Promise<{ probs: Record<string, number>; inputTokens: number | null }> {
    const timeoutMs = Math.min(this.#deps.config.jevTimeoutMs, MAX_JEV_MS);
    const { state, questions } = selectionState(repo, text, candidates);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('jev timed out')), timeoutMs);
    });
    try {
      const answer = await Promise.race([judge.noul(state, questions, timeoutMs), late]);
      for (const slug of Object.keys(questions)) {
        const value = answer.probs[slug];
        if (typeof value !== 'number' || !(value >= 0 && value <= 1)) throw new Error('invalid answer');
      }
      return answer;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The newest unclaimed Agent brief of the same kind in the session, at most a minute old; null when there is none. */
  #claimBrief(input: SelectInput): string | null {
    const type = input.agentType ?? 'general-purpose';
    const list = this.#briefs.get(input.sessionId) ?? [];
    const brief = list.filter((item) => !item.claimed && item.type === type && this.#deps.now() - item.at <= BRIEF_MAX_AGE_MS).sort((a, b) => b.at - a.at)[0];
    if (brief === undefined) return null;
    brief.claimed = true;
    return brief.prompt;
  }

  #remember(row: LedgerRow): void {
    if (this.#selections.has(row.id) || row.sessionId === null) return;
    const { payload } = row;
    const source = payload.source;
    this.#selections.set(row.id, {
      id: row.id, at: row.at, sessionId: row.sessionId, agentId: row.agentId, repo: row.repo, promptSha256: textOrNull(payload.promptSha256) ?? '',
      source: source === 'jev' || source === 'literal' || source === 'fallback' ? source : 'skipped',
      picked: Array.isArray(payload.picked) ? payload.picked.filter((slug): slug is string => typeof slug === 'string') : [],
      scores: isRecord(payload.scores) ? Object.fromEntries(Object.entries(payload.scores).filter(([, v]) => typeof v === 'number' && v >= 0 && v <= 1) as [string, number][]) : {},
      ms: typeof payload.ms === 'number' ? payload.ms : 0, inputTokens: typeof payload.inputTokens === 'number' ? payload.inputTokens : null, missed: [],
      threshold: unit(payload.threshold, this.#deps.config.threshold), nearMiss: unit(payload.nearMiss, this.#deps.config.nearMiss),
    });
    if (this.#selections.size > MAX_SELECTIONS) {
      const oldest = [...this.#selections.values()].sort((a, b) => a.at - b.at)[0];
      if (oldest !== undefined) this.#selections.delete(oldest.id);
    }
    const slugs = Array.isArray(payload.picked) ? payload.picked.filter((slug): slug is string => typeof slug === 'string') : [];
    if (slugs.length > 0) {
      const key = epochKey(row.sessionId, row.agentId);
      this.#given.set(key, new Set([...(this.#given.get(key) ?? []), ...slugs]));
    }
  }
}
