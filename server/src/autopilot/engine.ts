import { join } from 'node:path';
import {
  TITLE_MAX, type AutopilotAnswer, type AutopilotCard, type AutopilotCheck, type AutopilotRun, type AutopilotView, type DecisionRequest,
  type Dispatch, type SessionSummary, type TicketEvent, type TurnFacts,
} from '@taskmaster/shared';
import type { Dispatcher } from '../dispatch/dispatcher';
import type { Exec } from '../dispatch/exec';
import { truncateLarge, type Ledger } from '../store/ledger';
import { buildBrief, fixText, NUDGE, releaseText, reviewBrief, sendBackText } from './brief';
import { type CheckDeps, preChecks } from './checks';
import { criteriaLines, listItems, successCriteria } from './gatefile';
import type { AutopilotStore } from './store';

export const IDLE_GRACE_MS = 60_000;
export const STALL_MS = 30 * 60_000;
export const UNANSWERED_MS = 10 * 60_000;

const WORKING = new Set<AutopilotRun['stage']>(['building', 'reviewing', 'fixing', 'needsYou']);
const CODE_REVIEW = 'Code Review in Progress';
const NO_CRITERIA = 'criteria check did not finish';
const TEXT_MAX = 20_000;
const GIT_TIMEOUT_MS = 15_000;
const PR_LOOKBACK_MS = 30 * 24 * 3_600_000;
const RUNNING: Dispatch['status'][] = ['starting', 'running', 'waiting'];

export interface AutopilotDeps {
  store: AutopilotStore;
  dispatcher: Pick<Dispatcher, 'start' | 'reply' | 'stop'>;
  dispatches: { get(id: string): Dispatch | undefined };
  sessions: { get(id: string): SessionSummary | undefined; inboxView(id: string): { turn: TurnFacts | null } | undefined };
  decisions: { pending(): DecisionRequest[] };
  events: (key: string, since: number) => TicketEvent[];
  checks: CheckDeps; ledger: Pick<Ledger, 'append'>; exec: Exec;
  config: { autopilot: { holdBeforePush: boolean } }; cli: string;
  lastAssistant?: (sessionId: string) => string | null;
  notify?: (run: AutopilotRun) => void;
  now?: () => number;
}

type Resume = NonNullable<AutopilotRun['resumeStage']>;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const newest = (rows: TicketEvent[]): TicketEvent | undefined => rows.reduce<TicketEvent | undefined>((a, b) => (a === undefined || b.at >= a.at ? b : a), undefined);

export class Autopilot {
  readonly #d: AutopilotDeps;
  readonly #now: () => number;
  readonly #tails = new Map<string, Promise<void>>();
  readonly #busy = new Map<string, Promise<void>>();
  readonly #starting = new Set<string>();
  readonly #waitSeen = new Map<string, number>();
  readonly #criteriaCount = new Map<string, number>();

  constructor(deps: AutopilotDeps) {
    this.#d = deps;
    this.#now = deps.now ?? Date.now;
  }

  // Public ---------------------------------------------------------------------------------------------------------------

  view(key: string, hold?: boolean): AutopilotView {
    const holdDefault = this.#d.config.autopilot.holdBeforePush;
    const run = this.#d.store.get(key);
    if (run !== undefined && run.stage !== 'off') return { run, brief: run.brief, holdDefault };
    const spec = newest(this.#d.checks.links(key).events.filter((e) => e.kind === 'spec'));
    const brief = buildBrief({ key, specPath: spec?.value ?? null, hold: hold ?? holdDefault, cli: this.#d.cli });
    return { run: run ?? null, brief, holdDefault };
  }

  async start(key: string, hold: boolean): Promise<{ run: AutopilotRun } | { checks: AutopilotCheck[] }> {
    const existing = this.#d.store.get(key);
    if ((existing !== undefined && existing.stage !== 'off') || this.#starting.has(key)) throw new Error('already on autopilot');
    this.#starting.add(key);
    try {
      return await this.#serial(key, () => this.#start(key, hold));
    } finally {
      this.#starting.delete(key);
    }
  }

  answer(key: string, answer: AutopilotAnswer): Promise<AutopilotRun> {
    return this.#serial(key, () => this.#answer(key, answer));
  }

  cards(): AutopilotRun[] {
    return this.#d.store.list().filter((r) => r.card !== null);
  }

  tick(): void {
    for (const run of this.#d.store.list()) {
      const key = run.key;
      if (!WORKING.has(run.stage) || this.#busy.has(key)) continue;
      const p = this.#serial(key, () => this.#step(key))
        .catch((e: unknown) => console.error(`taskmaster: autopilot ${key} tick failed: ${message(e)}`))
        .finally(() => { this.#busy.delete(key); });
      this.#busy.set(key, p);
    }
  }

  async settled(): Promise<void> {
    while (this.#tails.size > 0 || this.#busy.size > 0) await Promise.all([...this.#tails.values(), ...this.#busy.values()]);
  }

  // Start ----------------------------------------------------------------------------------------------------------------

  async #start(key: string, hold: boolean): Promise<{ run: AutopilotRun } | { checks: AutopilotCheck[] }> {
    const res = await preChecks(key, this.#d.checks);
    if (!res.ok || res.branch === null) {
      this.#log('autopilot.precheckFailed', { key, checks: res.checks });
      return { checks: res.checks };
    }
    const brief = buildBrief({ key, specPath: res.specPath, hold, cli: this.#d.cli });
    const d = await this.#d.dispatcher.start({
      title: `${key} ${res.title}`.slice(0, TITLE_MAX), repo: res.repos[0]!, extraRepos: res.repos.slice(1), brief,
      route: 'claude', branch: res.branch, reuseBranch: true, ticket: key,
    });
    this.#criteriaCount.set(key, res.criteria);
    const at = this.#now();
    const run = this.#d.store.save({
      key, summary: res.title, hold, released: false, stage: 'building', resumeStage: null, buildDispatchId: d.id, reviewDispatchId: null,
      brief, specPath: res.specPath, branch: res.branch, repos: res.repos, stageAt: at, nudgedAt: null, idleSince: null,
      reviewHeads: null, card: null, startedAt: at, updatedAt: at, endedAt: null,
    });
    this.#log('autopilot.started', { key, hold, dispatchId: d.id, brief });
    return { run };
  }

  async #startReview(run: AutopilotRun, from: string): Promise<AutopilotRun> {
    const build = this.#d.dispatches.get(run.buildDispatchId);
    const reviewHeads = build === undefined ? {} : await this.#heads(build);
    const d = await this.#d.dispatcher.start({
      title: `${run.key} criteria check`, repo: run.repos[0]!, extraRepos: run.repos.slice(1), brief: reviewBrief({ key: run.key, specPath: run.specPath, cli: this.#d.cli }),
      route: 'claude', branch: run.branch, reuseBranch: true, ticket: run.key,
    });
    return this.#move(run, 'reviewing', from, { reviewDispatchId: d.id, reviewHeads });
  }

  // Tick -----------------------------------------------------------------------------------------------------------------

  async #step(key: string): Promise<void> {
    const run = this.#d.store.get(key);
    if (run === undefined || !WORKING.has(run.stage)) return;
    const passive = run.stage === 'needsYou';
    const stage: Resume = passive ? (run.resumeStage ?? 'building') : (run.stage as Resume);
    const d = this.#d.dispatches.get(stage === 'reviewing' && run.reviewDispatchId !== null ? run.reviewDispatchId : run.buildDispatchId);
    if (d === undefined) {
      if (!passive) this.#needsYou(run, 'dispatch missing', null, stage, run.buildDispatchId);
      return;
    }
    if (!passive && this.#trouble(run, d, stage)) return;
    if (stage === 'building') await this.#building(run, d, passive);
    else if (stage === 'reviewing') await this.#reviewing(run, d, passive);
    else this.#fixing(run, d, passive);
  }

  /** Moves the run and returns true when the stage dispatch failed, waits unanswered, or has gone quiet. */
  #trouble(run: AutopilotRun, d: Dispatch, stage: Resume): boolean {
    const now = this.#now();
    const reviewing = stage === 'reviewing';
    const giveUp = (reason: string, text: string | null): void => {
      if (reviewing) this.#noCriteria(run);
      else this.#needsYou(run, reason, text, stage, d.id);
    };
    if (d.status === 'failed' || d.status === 'stopped') { giveUp('dispatch failed', d.error); return true; }
    const session = this.#lastSession(d);
    if (d.status === 'waiting' && session !== undefined && (session.waitingFor === 'permission' || session.waitingFor === 'question')) {
      const ids = this.#ids(d);
      if (this.#d.decisions.pending().some((p) => ids.includes(p.sessionId))) { this.#waitSeen.delete(run.key); return false; }
      const seen = this.#waitSeen.get(run.key) ?? now;
      this.#waitSeen.set(run.key, seen);
      if (now - seen >= UNANSWERED_MS) { this.#waitSeen.delete(run.key); this.#needsYou(run, 'waiting in the terminal', null, stage, d.id); return true; }
      return false;
    }
    this.#waitSeen.delete(run.key);
    if (d.status === 'running' && session !== undefined && now - session.updatedAt > STALL_MS) { giveUp('no activity for 30 minutes', null); return true; }
    return false;
  }

  async #building(run: AutopilotRun, d: Dispatch, passive: boolean): Promise<void> {
    if (!this.#turnOver(d)) return this.#busyAgain(run);
    const rows = this.#gateRows(run, d);
    const of = (kind: string): TicketEvent | undefined => newest(rows.filter((r) => r.value === kind));
    const blocked = this.#blockedOf(rows);
    if (blocked !== undefined) { if (!passive) this.#needsYou(run, 'blocked', blocked.text ?? null, 'building', d.id); return; }
    const ship = of('ship');
    if (run.hold && !run.released && ship !== undefined) {
      if (this.#turnFacts(d)?.pushed === true) { if (!passive) this.#needsYou(run, 'held, but the turn pushed', null, 'building', d.id); return; }
      this.#move(run, 'held', 'ship gate', { card: this.#card('held', d.id, { text: ship.text ?? null }) });
      return;
    }
    if (run.hold && !run.released && of('findings') !== undefined) { if (!passive) this.#needsYou(run, 'held, but the session went past the hold', null, 'building', d.id); return; }
    if (of('findings') !== undefined && await this.#shipped(run, d, passive)) return;
    const why = of('findings') !== undefined ? 'findings gate without the PR, evidence or status rows' : 'stopped before a gate';
    if (!passive) await this.#nudge(run, d, 'building', () => this.#needsYou(run, why, this.#lastText(d), 'building', d.id));
  }

  /** True when the findings gate was acted on; false sends the run on to the nudge. */
  async #shipped(run: AutopilotRun, d: Dispatch, passive: boolean): Promise<boolean> {
    const events = this.#d.events(run.key, run.startedAt - PR_LOOKBACK_MS);
    if (!events.some((e) => e.kind === 'pr') || !events.some((e) => e.kind === 'evidence') || !events.some((e) => e.kind === 'status' && e.value === CODE_REVIEW)) return false;
    let status: string;
    try { status = (await this.#d.checks.detail(run.key)).status; } catch { return true; }
    if (status !== CODE_REVIEW) {
      if (!passive) this.#needsYou(run, `Jira says ${status}`, null, 'building', d.id);
      return true;
    }
    await this.#startReview(run, 'findings gate');
    return true;
  }

  async #reviewing(run: AutopilotRun, d: Dispatch, passive: boolean): Promise<void> {
    if (!this.#turnOver(d)) return this.#busyAgain(run);
    const rows = this.#gateRows(run, d);
    if (newest(rows.filter((r) => r.value === 'blocked')) !== undefined) { this.#noCriteria(run); return; }
    const count = await this.#specCriteria(run);
    const valid = rows.filter((r) => r.value === 'criteria' && (count === null ? criteriaLines(r.text ?? '').length >= 1 : criteriaLines(r.text ?? '').length === count));
    const row = newest(valid);
    if (row !== undefined) {
      const moved = (await this.#headsMoved(run)) || this.#turnFacts(d)?.pushed === true;
      const build = this.#d.dispatches.get(run.buildDispatchId);
      const findings = newest(this.#events(run).filter((e) => e.kind === 'gate' && e.value === 'findings' && build !== undefined && this.#ids(build).includes(e.sessionId ?? '')));
      this.#move(run, 'yourCall', 'criteria gate', {
        card: this.#card('yourCall', run.buildDispatchId, {
          criteria: criteriaLines(row.text ?? ''), reason: moved ? 'the review session committed or pushed' : null,
          findings: listItems(findings?.text ?? ''), findingsText: findings?.text ?? null,
        }),
      });
      return;
    }
    if (!passive) await this.#nudge(run, d, 'reviewing', () => this.#noCriteria(run));
  }

  #fixing(run: AutopilotRun, d: Dispatch, passive: boolean): void {
    if (!this.#turnOver(d) || this.#now() - run.stageAt < IDLE_GRACE_MS) return;
    const blocked = this.#blockedOf(this.#gateRows(run, d));
    if (blocked !== undefined) { if (!passive) this.#needsYou(run, 'blocked', blocked.text ?? null, 'fixing', d.id); return; }
    this.#move(run, 'finished', 'fix turn ended', { card: this.#card('finished', d.id, { text: this.#lastText(d) }) });
  }

  /** One nudge after the grace of idle; when the turn it caused is over too, `giveUp`. */
  async #nudge(run: AutopilotRun, d: Dispatch, stage: Resume, giveUp: () => void): Promise<void> {
    const now = this.#now();
    if (run.idleSince === null) { this.#d.store.save({ ...run, idleSince: now }); return; }
    if (run.nudgedAt === null) {
      if (now - run.idleSince < IDLE_GRACE_MS) return;
      const { failed } = await this.#d.dispatcher.reply(d.id, NUDGE, { source: 'autopilot' });
      const next = this.#d.store.save({ ...run, nudgedAt: now });
      if (failed !== null) this.#needsYou(next, 'could not send the nudge', failed, stage, d.id);
      return;
    }
    if (now - run.nudgedAt >= IDLE_GRACE_MS) giveUp();
  }

  #busyAgain(run: AutopilotRun): void {
    if (run.nudgedAt === null && run.idleSince !== null) this.#d.store.save({ ...run, idleSince: null });
  }

  // Answers --------------------------------------------------------------------------------------------------------------

  async #answer(key: string, answer: AutopilotAnswer): Promise<AutopilotRun> {
    const run = this.#d.store.get(key);
    const card = run?.card ?? null;
    if (run === undefined || run.stage === 'off' || card === null) throw new Error(`${key} has no open card`);
    const misfit = (): Error => new Error(`${answer.action} does not fit the ${card.kind} card`);
    const send = async (text: string): Promise<void> => {
      const { failed } = await this.#d.dispatcher.reply(card.dispatchId, text, { source: 'autopilot' });
      if (failed !== null) throw new Error(`could not send the reply: ${failed}`);
    };
    const text = (value: string): string => {
      if (value.length < 1 || value.length > TEXT_MAX) throw new Error(`the text must be 1 to ${String(TEXT_MAX)} characters`);
      return value;
    };
    let next: AutopilotRun;
    if (card.kind === 'held') {
      if (answer.action === 'release') { await send(releaseText(key)); next = this.#move(run, 'building', 'released', { released: true }); }
      else if (answer.action === 'sendBack') { await send(sendBackText(key, text(answer.note))); next = this.#move(run, 'building', 'sent back'); }
      else if (answer.action === 'takeOver') next = this.#move(run, 'off', 'taken over');
      else throw misfit();
    } else if (card.kind === 'yourCall') {
      if (answer.action === 'fix') {
        const allowed = [...card.findings, ...(card.criteria ?? []).filter((c) => !c.met).map((c) => c.text)];
        if (answer.picked.length === 0 || answer.picked.some((p) => !allowed.includes(p))) throw new Error('pick at least one finding or unmet criterion of the card');
        await this.#stopReview(run);
        await send(fixText(key, answer.picked));
        next = this.#move(run, 'fixing', 'fix picked');
      } else if (answer.action === 'fixNone') next = this.#move(run, 'off', 'fix none');
      else if (answer.action === 'rerunCriteria') { await this.#stopReview(run); next = await this.#startReview(run, 'rerun'); }
      else throw misfit();
    } else if (card.kind === 'needsYou') {
      if (answer.action === 'reply') { await send(text(answer.text)); next = this.#move(run, run.resumeStage ?? 'building', 'answered'); }
      else if (answer.action === 'takeOff') next = this.#move(run, 'off', 'taken off');
      else throw misfit();
    } else if (answer.action === 'dismiss') next = this.#move(run, 'off', 'dismissed');
    else throw misfit();
    this.#log('autopilot.answer', { key, action: answer.action, card: card.kind, ...('note' in answer ? { note: answer.note } : {}), ...('text' in answer ? { text: answer.text } : {}), ...('picked' in answer ? { picked: answer.picked } : {}) });
    return next;
  }

  // Helpers --------------------------------------------------------------------------------------------------------------

  #move(run: AutopilotRun, to: AutopilotRun['stage'], reason: string, patch: Partial<AutopilotRun> = {}): AutopilotRun {
    const at = this.#now();
    const next = this.#d.store.save({
      ...run, resumeStage: null, ...patch, stage: to, stageAt: at, nudgedAt: null, idleSince: null, card: patch.card ?? null,
      endedAt: to === 'off' ? at : run.endedAt,
    });
    this.#log('autopilot.stage', { key: run.key, from: run.stage, to, reason });
    if (next.card !== null) {
      try { this.#d.notify?.(next); } catch (e) { console.error(`taskmaster: autopilot notify failed: ${message(e)}`); }
    }
    return next;
  }

  #card(kind: AutopilotCard['kind'], dispatchId: string, over: Partial<AutopilotCard> = {}): AutopilotCard {
    return { kind, at: this.#now(), dispatchId, reason: null, text: null, criteria: null, findings: [], findingsText: null, ...over };
  }

  #needsYou(run: AutopilotRun, reason: string, text: string | null, resume: Resume, dispatchId: string): void {
    this.#move(run, 'needsYou', reason, { resumeStage: resume, card: this.#card('needsYou', dispatchId, { reason, text }) });
  }

  #noCriteria(run: AutopilotRun): void {
    const build = this.#d.dispatches.get(run.buildDispatchId);
    const findings = newest(this.#events(run).filter((e) => e.kind === 'gate' && e.value === 'findings' && build !== undefined && this.#ids(build).includes(e.sessionId ?? '')));
    this.#move(run, 'yourCall', NO_CRITERIA, {
      card: this.#card('yourCall', run.buildDispatchId, { reason: NO_CRITERIA, findings: listItems(findings?.text ?? ''), findingsText: findings?.text ?? null }),
    });
  }

  #turnOver(d: Dispatch): boolean {
    const last = d.runs.at(-1);
    const proven = last === undefined || last.turnAt === undefined || last.turnEndedAt !== undefined || last.turnAssumed === true;
    const session = this.#lastSession(d);
    const asking = session?.waitingFor === 'permission' || session?.waitingFor === 'question';
    const over = d.status === 'idle' || (d.status === 'waiting' && !asking);
    return over && proven && !d.queue.some((q) => q.sentAt === null && q.failed === undefined);
  }

  #ids(d: Dispatch): string[] {
    return d.runs.flatMap((r) => (r.sessionId === null ? [] : [r.sessionId]));
  }

  #lastSession(d: Dispatch): SessionSummary | undefined {
    const id = d.runs.at(-1)?.sessionId;
    return id === null || id === undefined ? undefined : this.#d.sessions.get(id);
  }

  #turnFacts(d: Dispatch): TurnFacts | null {
    const id = d.runs.at(-1)?.sessionId;
    return id === null || id === undefined ? null : (this.#d.sessions.inboxView(id)?.turn ?? null);
  }

  #lastText(d: Dispatch): string | null {
    const id = d.runs.at(-1)?.sessionId;
    return id === null || id === undefined ? null : (this.#d.lastAssistant?.(id) ?? null);
  }

  #events(run: AutopilotRun): TicketEvent[] {
    return this.#d.events(run.key, run.startedAt);
  }

  /** The newest blocked row, unless a newer ship or findings row came after it. */
  #blockedOf(rows: TicketEvent[]): TicketEvent | undefined {
    const blocked = newest(rows.filter((r) => r.value === 'blocked'));
    return blocked === undefined || rows.some((r) => (r.value === 'ship' || r.value === 'findings') && r.at > blocked.at) ? undefined : blocked;
  }

  async #stopReview(run: AutopilotRun): Promise<void> {
    const rd = run.reviewDispatchId === null ? undefined : this.#d.dispatches.get(run.reviewDispatchId);
    if (rd !== undefined && RUNNING.includes(rd.status)) await this.#d.dispatcher.stop(rd.id);
  }

  #gateRows(run: AutopilotRun, d: Dispatch): TicketEvent[] {
    const ids = this.#ids(d);
    return this.#events(run).filter((e) => e.kind === 'gate' && e.sessionId !== null && ids.includes(e.sessionId) && e.at > run.stageAt);
  }

  #worktrees(d: Dispatch): string[] {
    return [d.worktree, ...d.extraRepos.map((e) => e.worktree)].filter((w): w is string => w !== null);
  }

  async #head(worktree: string): Promise<string | null> {
    const r = await this.#d.exec('git', ['-C', worktree, 'rev-parse', 'HEAD'], { cwd: worktree, timeoutMs: GIT_TIMEOUT_MS });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  async #heads(d: Dispatch): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const w of this.#worktrees(d)) {
      const head = await this.#head(w);
      if (head !== null) out[w] = head;
    }
    return out;
  }

  async #headsMoved(run: AutopilotRun): Promise<boolean> {
    for (const [w, was] of Object.entries(run.reviewHeads ?? {})) {
      const now = await this.#head(w);
      if (now !== null && now !== was) return true;
    }
    return false;
  }

  /** The spec's success-criteria count; null when no spec is known or it cannot be read now. */
  async #specCriteria(run: AutopilotRun): Promise<number | null> {
    if (run.specPath === null) return null;
    const cached = this.#criteriaCount.get(run.key);
    if (cached !== undefined) return cached;
    for (const repo of run.repos) {
      const r = await this.#d.exec('git', ['-C', join(this.#d.checks.workspaceRoot, repo), 'show', `${run.branch}:${run.specPath}`], { cwd: this.#d.checks.workspaceRoot, timeoutMs: GIT_TIMEOUT_MS });
      if (r.code !== 0) continue;
      const count = successCriteria(r.stdout).length;
      this.#criteriaCount.set(run.key, count);
      return count;
    }
    return null;
  }

  #log(event: string, payload: Record<string, unknown>): void {
    try {
      this.#d.ledger.append({ event, sessionId: null, repo: null, agentId: null, agentType: null, cliVersion: null, payload: truncateLarge(payload) });
    } catch (e) {
      console.error(`taskmaster: writing ${event} failed: ${message(e)}`);
    }
  }

  #serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.#tails.get(key) ?? Promise.resolve()).then(fn);
    const tail: Promise<void> = run.then(() => undefined, () => undefined).finally(() => {
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    this.#tails.set(key, tail);
    return run;
  }
}
