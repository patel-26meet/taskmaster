import type { Dispatch, GlossaryEntry, KbIndex, RepoSuggestRequest, RepoSuggestions, TicketDetail } from '@taskmaster/shared';
import type { Exec } from './exec';
import { codeTerms, pastModel, suggestRepos, type PastModel } from './suggest';
import { candidates, codeEvidence, pastWork, repoHistory, repoOfPath, repoPairs, ticketKeys, ticketRepoMap } from './suggest-evidence';

// Gathers the evidence for one Start form and scores it. Git history is read once per ten minutes; a ticket once per five.

const HISTORY_TTL_MS = 10 * 60_000;
const TICKET_TTL_MS = 5 * 60_000;
const TICKET_WAIT_MS = 10_000;
const RESULT_TTL_MS = 30_000;
const RESULTS_MAX = 20;
const RANKED_MAX = 5;

export interface SuggesterDeps {
  exec: Exec;
  repos: () => { repo: string; dir: string }[];
  glossary: { list(): GlossaryEntry[] };
  kb: { index(): KbIndex };
  dispatches: { list(): Dispatch[] };
  tickets: { detail(key: string): Promise<TicketDetail> };
  now?: () => number;
}

interface History { at: number; model: PastModel; tickets: Map<string, string[]>; pairs: Map<string, Map<string, number>> }

export class RepoSuggester {
  readonly #d: SuggesterDeps;
  readonly #now: () => number;
  #history: Promise<History> | null = null;
  readonly #tickets = new Map<string, { at: number; detail: Promise<TicketDetail | null> }>();
  readonly #results = new Map<string, { at: number; result: Promise<RepoSuggestions> }>();

  constructor(deps: SuggesterDeps) {
    this.#d = deps;
    this.#now = deps.now ?? Date.now;
  }

  suggest(request: RepoSuggestRequest): Promise<RepoSuggestions> {
    const key = JSON.stringify([request.title ?? '', request.brief ?? '', request.ticket ?? '']);
    const cached = this.#results.get(key);
    if (cached !== undefined && this.#now() - cached.at < RESULT_TTL_MS) return cached.result;
    const result = this.#suggest(request).catch((): RepoSuggestions => ({ picks: [], ranked: [] }));
    this.#results.set(key, { at: this.#now(), result });
    if (this.#results.size > RESULTS_MAX) this.#results.delete(this.#results.keys().next().value!);
    return result;
  }

  async #suggest(request: RepoSuggestRequest): Promise<RepoSuggestions> {
    const repos = candidates(this.#d.repos());
    const main = repos.filter((r) => !r.linked);
    const names = repos.map((r) => r.repo);
    const typed = `${request.title ?? ''}\n${request.brief ?? ''}`;
    const key = request.ticket ?? ticketKeys(typed)[0] ?? null;
    const [history, own] = await Promise.all([this.#historyOf(main), key === null ? null : this.#ticket(key)]);
    const parent = own?.parent == null ? null : await this.#ticket(own.parent.key);
    const kin = [...(parent === null ? [] : [parent.key, ...parent.subtasks.map((s) => s.key)]), ...(own?.subtasks.map((s) => s.key) ?? [])].filter((k) => k !== key);
    const ran = (k: string): string[] => [
      ...(history.tickets.get(k) ?? []),
      ...this.#d.dispatches.list().filter((d) => d.ticket === k).flatMap((d) => [d.repo, ...d.extraRepos.map((e) => e.repo)]).map((r) => repoOfPath(r, names)).filter((r): r is string => r !== null),
    ];
    const known = kin.map(ran).filter((at) => at.length > 0);
    const text = `${typed}\n${own === null ? '' : `${own.summary}\n${own.description}`}`;
    const parentText = parent === null ? '' : `${parent.summary}\n${parent.description}`;
    const { picks, ranked } = suggestRepos({
      text, parentText, repos,
      glossary: this.#d.glossary.list(),
      notes: this.#d.kb.index().notes,
      past: history.model,
      ticketRepos: key === null ? [] : [...new Set(ran(key))],
      familyRepos: new Map(main.map((r) => [r.repo, known.length === 0 ? 0 : known.filter((at) => at.includes(r.repo)).length / known.length])),
      code: await codeEvidence(this.#d.exec, main, codeTerms(`${text}\n${parentText}`, `${request.title ?? ''} ${own?.summary ?? ''}`)),
      pairs: history.pairs,
    });
    return { picks, ranked: ranked.slice(0, RANKED_MAX) };
  }

  async #historyOf(main: { repo: string; dir: string }[]): Promise<History> {
    const held = this.#history === null ? null : await this.#history;
    if (held !== null && this.#now() - held.at < HISTORY_TTL_MS) return held;
    const reading = (async (): Promise<History> => {
      const names = main.map((r) => r.repo);
      const git = await repoHistory(this.#d.exec, main);
      const tickets = ticketRepoMap(git);
      return { at: this.#now(), model: pastModel([...git, ...pastWork(this.#d.dispatches.list(), [], names)], names), tickets, pairs: repoPairs(tickets) };
    })();
    this.#history = reading;
    return reading;
  }

  #ticket(key: string): Promise<TicketDetail | null> {
    const held = this.#tickets.get(key);
    if (held !== undefined && this.#now() - held.at < TICKET_TTL_MS) return held.detail;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((done) => { timer = setTimeout(() => done(null), TICKET_WAIT_MS); timer.unref(); });
    const detail = Promise.race([this.#d.tickets.detail(key).catch(() => null), late]).finally(() => clearTimeout(timer));
    this.#tickets.set(key, { at: this.#now(), detail });
    return detail;
  }
}
