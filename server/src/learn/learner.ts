import { EventEmitter } from 'node:events';
import type { GlossaryEntry, GlossaryProposal, LearnRun, LearnSummary, Lesson, Observation } from '@taskmaster/shared';
import type { Config } from '../config';
import type { GlossaryStore } from '../store/glossary';
import type { Ledger } from '../store/ledger';
import { isSecretLikeStrict } from '../glossary/secrets';
import { clip, oneLine } from '../util/values';
import { QUOTE, collect, memoryProject, type Candidate } from './collect';
import { takeRunLock } from './lock';
import { FAILURE_REASON, verdicts, WORDING_MAX, type LearnModel, type Verdict } from './model';
import { repoNames, type RepoNames } from './repos';
import type { LessonStore } from './store';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_OPEN_LESSONS = 60;
const EXPIRES = 30 * DAY;
const RERUN_AFTER = 20 * HOUR;
const TICK_MS = 5 * 60_000;
const FIRST_TICK_MS = 60_000;

export interface LearnerDeps {
  ledger: Ledger; glossary: GlossaryStore; store: LessonStore; model: LearnModel; claudeHome: string;
  config: Config['learn'];
  workspaceRoot: string;
  /** Where `run.lock` is kept: a pass takes it, and a process that finds it held by a live pid does not run. */
  lockDir?: string;
  now?: () => number;
}

export interface LearnRan extends LearnRun { files: string[]; }

/** Who said a lesson: a session, or the project of a memory file. */
const originOf = (observation: Observation): string => observation.sessionId ?? `memory:${memoryProject(observation.ref) ?? observation.ref}`;

export class Learner extends EventEmitter<{ ran: [LearnRan]; started: [] }> {
  readonly #deps: LearnerDeps;
  readonly #now: () => number;
  #running = false;
  #abort: AbortController | null = null;
  #timers: NodeJS.Timeout[] = [];

  constructor(deps: LearnerDeps) {
    super();
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    deps.glossary.on('changed', () => this.#settle());
  }

  get running(): boolean {
    return this.#running;
  }

  get enabled(): boolean {
    return this.#deps.config.enabled;
  }

  // The schedule -----------------------------------------------------------------------------------------------------

  start(): void {
    if (!this.#deps.config.enabled || this.#timers.length > 0) return;
    this.#settle();
    const first = setTimeout(() => void this.tick().catch(report), FIRST_TICK_MS);
    const every = setInterval(() => void this.tick().catch(report), TICK_MS);
    first.unref();
    every.unref();
    this.#timers = [first, every];
  }

  stop(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers = [];
    this.#abort?.abort();
  }

  /** Runs the pass when it is due: after the hour of the day, and when the last run is over 20 hours old. Never the first run: that is by hand. True when it ran. */
  async tick(): Promise<boolean> {
    const now = this.#now();
    const last = this.#deps.store.lastRun;
    if (!this.#deps.config.enabled || this.#running || new Date(now).getHours() < this.#deps.config.hour) return false;
    if (last === null || now - last.at < RERUN_AFTER) return false;
    return (await this.run()) !== null;
  }

  /** Starts a run that nobody waits for; false when one is going. */
  trigger(): boolean {
    if (this.#running) return false;
    void this.run().catch(report);
    return true;
  }

  // The pass ---------------------------------------------------------------------------------------------------------

  /** One pass. Null when one is already going, here or in another process. A failed call ends it with `ok: false` and a short fixed reason. */
  async run(): Promise<LearnRan | null> {
    if (this.#running) return null;
    const release = this.#deps.lockDir === undefined ? () => {} : takeRunLock(this.#deps.lockDir);
    if (release === null) return null;
    this.#running = true;
    const abort = new AbortController();
    this.#abort = abort;
    let ran: LearnRan;
    try {
      this.emit('started');
      ran = await this.#pass(abort.signal);
    } finally {
      this.#abort = null;
      this.#running = false;
      release();
    }
    this.emit('ran', ran);
    return ran;
  }

  async #pass(signal: AbortSignal): Promise<LearnRan> {
    const { store, ledger, config } = this.#deps;
    const startedAt = this.#now();
    const counts = { candidates: 0, observed: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    const files: string[] = [];
    let failure: string | null = null;
    try {
      this.#expire(startedAt);
      const candidates = await collect({ ledger, claudeHome: this.#deps.claudeHome, since: store.watermark === 0 ? 0 : store.watermark + 1, skip: (ref) => store.hasRef(ref) });
      counts.candidates = candidates.length;
      for (let from = 0; from < candidates.length; from += config.batchSize) {
        if (signal.aborted) throw new Error('stopped');
        this.#cap();
        const batch = candidates.slice(from, from + config.batchSize);
        counts.observed += await this.#batch(batch, counts, signal);
        store.advance(reach(batch, candidates[from + config.batchSize]));
      }
    } catch (error) {
      failure = reasonOf(error);
    }
    if (failure === null) {
      try {
        this.#propose(startedAt, files);
      } catch (error) {
        failure = reasonOf(error);
      }
    }
    let run: LearnRun = {
      at: startedAt, ok: failure === null, reason: failure, candidates: counts.candidates, observed: counts.observed, proposed: files.length,
      inputTokens: counts.inputTokens, outputTokens: counts.outputTokens, costUsd: counts.costUsd, ms: this.#now() - startedAt,
    };
    try {
      store.finish(run, failure === null ? startedAt : null);
    } catch {
      run = { ...run, ok: false, reason: 'failed' };
    }
    try {
      ledger.append({ event: 'learn.ran', sessionId: null, repo: null, agentId: null, agentType: null, cliVersion: null, payload: { ...run } });
    } catch { /* the run is saved; the row is only its record */ }
    return { ...run, files };
  }

  async #batch(batch: Candidate[], counts: { inputTokens: number; outputTokens: number; costUsd: number }, signal: AbortSignal): Promise<number> {
    const { store, glossary } = this.#deps;
    const rules = glossary.list({ kind: 'rule' }).map((rule) => ({ slug: rule.slug, meaning: rule.meaning }));
    const open = this.#openLessons();
    const answer = await this.#deps.model.ask({ candidates: batch, rules, lessons: open.map((lesson) => ({ id: lesson.id, text: lesson.text, rejected: lesson.status === 'rejected' })) }, signal);
    counts.inputTokens += answer.inputTokens;
    counts.outputTokens += answer.outputTokens;
    counts.costUsd += answer.costUsd;
    const known = { ns: new Set(batch.map((_, index) => index + 1)), slugs: new Set(rules.map((rule) => rule.slug)), lessons: new Set(open.map((lesson) => lesson.id)) };
    let observed = 0;
    for (const verdict of verdicts(answer.output, known)) {
      const candidate = batch[verdict.n - 1];
      if (candidate === undefined || store.hasRef(candidate.ref)) continue;
      const lesson = this.#lessonFor(verdict, rules);
      if (lesson === null) continue;
      const observation = this.#observation(candidate, verdict);
      if (!store.observe(lesson.id, observation)) continue;
      observed += 1;
      this.#deps.ledger.append({
        event: 'learn.observed', sessionId: candidate.sessionId, repo: candidate.repo, agentId: null, agentType: null, cliVersion: null,
        payload: { lessonId: lesson.id, slug: lesson.slug, ref: candidate.ref, source: candidate.source, sessionId: candidate.sessionId, repo: candidate.repo },
      });
    }
    return observed;
  }

  #lessonFor(verdict: Verdict, rules: { slug: string; meaning: string }[]): Lesson | null {
    const { store } = this.#deps;
    if (verdict.match === 'lesson') return store.get(verdict.ref ?? '');
    if (verdict.match === 'rule') {
      const slug = verdict.ref ?? '';
      return store.bySlug(slug) ?? store.create(clip(rules.find((rule) => rule.slug === slug)?.meaning ?? slug, WORDING_MAX), 'covered', slug);
    }
    const wording = verdict.wording ?? '';
    return store.list().find((lesson) => lesson.text.toLowerCase() === wording.toLowerCase()) ?? store.create(wording, 'watching', null);
  }

  #observation(candidate: Candidate, verdict: Verdict): Observation {
    return {
      at: candidate.at, sessionId: candidate.sessionId, repo: candidate.repo, source: candidate.source, ref: candidate.ref,
      quote: quoteOf(candidate.text), standing: verdict.standing && candidate.source !== 'memory', contradicts: verdict.contradicts,
    };
  }

  /** Watching and proposed lessons, and every rejected one so that a repeat of it is not made new. */
  #openLessons(): Lesson[] {
    return this.#deps.store.list()
      .filter((lesson) => lesson.status === 'watching' || lesson.status === 'proposed' || lesson.status === 'rejected')
      .sort((a, b) => b.observations.length - a.observations.length || b.updatedAt - a.updatedAt);
  }

  /** At most 60 watching lessons: the oldest ones with a single observation that are not ready to propose are removed. */
  #cap(): void {
    const watching = this.#deps.store.list().filter((lesson) => lesson.status === 'watching');
    const excess = watching.length - MAX_OPEN_LESSONS;
    if (excess <= 0) return;
    const oldest = watching.filter((lesson) => lesson.observations.length <= 1 && !this.#ready(lesson))
      .sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : 1));
    for (const lesson of oldest.slice(0, excess)) this.#deps.store.remove(lesson.id);
  }

  /** A watching lesson with one observation, older than 30 days, is dropped, unless it is ready to propose or was stated as standing. */
  #expire(now: number): void {
    for (const lesson of this.#deps.store.list()) {
      if (lesson.status !== 'watching' || lesson.observations.length !== 1 || this.#ready(lesson) || lesson.observations.some((observation) => observation.standing)) continue;
      if (now - (lesson.observations[0] as Observation).at > EXPIRES) this.#deps.store.remove(lesson.id);
    }
  }

  // Proposals --------------------------------------------------------------------------------------------------------

  #learnedOpen(): GlossaryProposal[] {
    return this.#deps.glossary.proposals().filter((proposal) => proposal.lesson !== undefined);
  }

  #ready(lesson: Lesson): boolean {
    return lesson.status === 'watching' && lesson.slug === null
      && (new Set(lesson.observations.map(originOf)).size >= 2 || lesson.observations.some((observation) => observation.standing));
  }

  #propose(now: number, files: string[]): void {
    const room = this.#deps.config.maxOpenProposals - this.#learnedOpen().length;
    if (room <= 0) return;
    const names = repoNames(this.#deps.workspaceRoot);
    const ready = this.#deps.store.list().filter((lesson) => this.#ready(lesson))
      .sort((a, b) => b.observations.length - a.observations.length || (a.id < b.id ? -1 : 1))
      .slice(0, room);
    for (const lesson of ready) {
      const proposal = this.#deps.glossary.propose({
        slug: this.#slugFor(lesson.text), kind: 'rule', term: clip(lesson.text, 60), aliases: [], names: [], meaning: lesson.text, not: null, examples: [], detail: null,
        scope: scopeOf(lesson, names), priority: 0, related: [], sources: [], createdAt: 0, updatedAt: 0, updatedBy: 'learner',
        proposedBy: { sessionId: null, repo: null, agentType: 'learner', model: this.#deps.config.model },
        evidence: evidenceOf(lesson, names), lesson: lesson.id,
      }, now);
      this.#deps.store.patch(lesson.id, { status: 'proposed', proposal: proposal.file, proposedAt: proposal.proposedAt });
      this.#deps.ledger.append({ event: 'learn.proposed', sessionId: null, repo: null, agentId: null, agentType: null, cliVersion: null, payload: { lessonId: lesson.id, file: proposal.file } });
      files.push(proposal.file);
    }
  }

  #slugFor(text: string): string {
    const base = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').split('-').slice(0, 6).join('-').slice(0, 40).replace(/-+$/, '') || 'learned-rule';
    const taken = (slug: string): boolean => this.#deps.glossary.get(slug) !== null || this.#deps.glossary.proposals().some((proposal) => proposal.slug === slug);
    let slug = base;
    for (let n = 2; taken(slug); n += 1) slug = `${base}-${String(n)}`;
    return slug;
  }

  // What Meet decided ------------------------------------------------------------------------------------------------

  /** A learned proposal that is no longer open: the ledger says whether it was approved or rejected; if neither, its file was removed by hand or by git and the lesson watches again. */
  #settle(): void {
    const { store, glossary } = this.#deps;
    const open = new Set(glossary.proposals().map((proposal) => proposal.file));
    for (const lesson of store.list()) {
      if (lesson.status !== 'proposed' || lesson.proposal === null || open.has(lesson.proposal)) continue;
      const decision = this.#decision(lesson.proposal);
      if (decision === null) store.patch(lesson.id, { status: 'watching', proposal: null });
      else store.patch(lesson.id, { status: decision.approved ? 'approved' : 'rejected', slug: decision.approved ? decision.slug : lesson.slug, proposal: null });
    }
  }

  #decision(file: string): { approved: boolean; slug: string } | null {
    for (const [event, approved] of [['glossary.approved', true], ['glossary.rejected', false]] as const) {
      for (const row of this.#deps.ledger.scan({ event })) {
        if (row.payload.file === file) return { approved, slug: typeof row.payload.slug === 'string' ? row.payload.slug : '' };
      }
    }
    return null;
  }

  /** "Not a rule": the lesson is remembered as rejected, and its open proposal is dropped. Later matches are still counted. */
  reject(id: string): Lesson {
    const lesson = this.#need(id);
    const file = lesson.proposal;
    this.#deps.store.patch(id, { status: 'rejected', proposal: null });
    if (file !== null && this.#deps.glossary.proposals().some((proposal) => proposal.file === file)) this.#deps.glossary.reject(file, 'learner', 'not a rule');
    this.#deps.ledger.append({ event: 'learn.rejected', sessionId: null, repo: null, agentId: null, agentType: null, cliVersion: null, payload: { lessonId: id } });
    return this.#deps.store.get(id) as Lesson;
  }

  /** Undoes "not a rule": the lesson watches again and is proposed again once it is ready. */
  restore(id: string): Lesson {
    const lesson = this.#deps.store.get(id);
    if (lesson === null) throw new LessonError('not found', 404);
    if (lesson.status !== 'rejected') throw new LessonError(`the lesson is ${lesson.status}`, 409);
    this.#deps.store.patch(id, { status: 'watching', slug: null, proposal: null });
    this.#deps.ledger.append({ event: 'learn.restored', sessionId: null, repo: null, agentId: null, agentType: null, cliVersion: null, payload: { lessonId: id } });
    return this.#deps.store.get(id) as Lesson;
  }

  /** Turns the lesson's proposal into one on an existing rule's slug (approving it updates that entry). `meaning` defaults to the rule's text and the lesson's. */
  merge(id: string, slug: string, meaning?: string): GlossaryProposal {
    const lesson = this.#need(id);
    const target: GlossaryEntry | null = this.#deps.glossary.get(slug);
    if (target === null) throw new Error(`no glossary entry "${slug}"`);
    const text = oneLine(meaning ?? `${target.meaning} ${lesson.text}`);
    const file = lesson.proposal;
    this.#deps.store.patch(id, { status: 'watching', proposal: null });
    if (file !== null && this.#deps.glossary.proposals().some((proposal) => proposal.file === file)) this.#deps.glossary.reject(file, 'learner', `merged into ${slug}`);
    const { status: _status, ...fields } = target;
    const names = repoNames(this.#deps.workspaceRoot);
    const own = scopeOf(lesson, names);
    const scope = target.scope.includes('*') || own.includes('*') ? ['*'] : [...new Set([...target.scope, ...own])];
    const proposal = this.#deps.glossary.propose({
      ...fields, meaning: text, scope, updatedBy: 'learner',
      proposedBy: { sessionId: null, repo: null, agentType: 'learner', model: this.#deps.config.model },
      evidence: `Merge into ${slug}. ${evidenceOf(lesson, names)}`, lesson: id,
    });
    this.#deps.store.patch(id, { status: 'proposed', slug, proposal: proposal.file, proposedAt: proposal.proposedAt });
    return proposal;
  }

  #need(id: string): Lesson {
    const lesson = this.#deps.store.get(id);
    if (lesson === null) throw new LessonError('not found', 404);
    if (lesson.status !== 'watching' && lesson.status !== 'proposed') throw new LessonError(`the lesson is ${lesson.status}`, 409);
    return lesson;
  }

  summary(since: number = this.#now() - DAY): LearnSummary {
    const lessons = this.#deps.store.list();
    return {
      since,
      newProposals: this.#deps.ledger.query({ event: 'learn.proposed', since, limit: 1000 }).length,
      saidAgain: lessons.filter((lesson) => lesson.slug !== null).reduce((sum, lesson) => sum + lesson.observations.filter((observation) => observation.at >= since).length, 0),
      open: this.#learnedOpen().length,
      lastRun: this.#deps.store.lastRun,
    };
  }
}

export class LessonError extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
  }
}

/** The repos a lesson was seen in, under one name each; `*` only with 2 or more real repos. A lesson seen nowhere that maps is scoped to the workspace root, no wider. */
export function scopeOf(lesson: Lesson, names: RepoNames): string[] {
  const seen = new Set(lesson.observations.flatMap((observation) => {
    const repo = observation.source === 'memory' ? names.project(observation.ref) : names.repo(observation.repo);
    return repo === null ? [] : [repo];
  }));
  const real = [...seen].filter((repo) => repo !== '.');
  if (real.length >= 2) return ['*'];
  return seen.size === 0 ? ['.'] : [...seen].sort();
}

/** Counts and dates only: the proposal file is in git and must not hold Meet's words. */
export function evidenceOf(lesson: Lesson, names: RepoNames): string {
  if (lesson.observations.length === 0) return 'No observations yet.';
  const times = lesson.observations.map((observation) => observation.at);
  const day = (at: number): string => new Date(at).toISOString().slice(0, 10);
  const origins = new Set(lesson.observations.map(originOf)).size;
  const repos = new Set(lesson.observations.flatMap((observation) => {
    const repo = observation.source === 'memory' ? names.project(observation.ref) : names.repo(observation.repo);
    return repo === null ? [] : [repo];
  })).size;
  const stood = lesson.observations.some((observation) => observation.standing) ? ' Stated as a standing rule.' : '';
  return `Seen ${String(lesson.observations.length)} times in ${String(origins)} places across ${String(repos)} repos, from ${day(Math.min(...times))} to ${day(Math.max(...times))}.${stood}`;
}

const report = (error: unknown): void => console.error(`taskmaster: the learner failed: ${error instanceof Error ? reasonOf(error) : 'failed'}`);

/** The reason a run shows: one of the model's fixed reasons, else "failed". Never the text of an error. */
const reasonOf = (error: unknown): string => (error instanceof Error && FAILURE_REASON.test(error.message) ? error.message : 'failed');

const quoteOf = (text: string): string => {
  const quote = clip(oneLine(text), QUOTE);
  return isSecretLikeStrict(quote) ? '' : quote;
};

/** The watermark a batch reaches: its last time, one less when the next batch starts at the same time. */
const reach = (batch: Candidate[], next: Candidate | undefined): number => {
  const last = (batch[batch.length - 1] as Candidate).at;
  return next !== undefined && next.at === last ? last - 1 : last;
};
