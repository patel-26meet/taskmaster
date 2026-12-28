import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultBranch, dispatchTitle, kebab, sessionNameOf, type Dispatch, type DispatchEngine, type DispatchRun, type DispatchStart, type FallbackReason, type NotificationKind, type SessionSummary, type TranscriptRow } from '@taskmaster/shared';
import { ulid } from 'ulid';
import type { Bus } from '../bus';
import type { Config } from '../config';
import type { GlossarySelector } from '../glossary/select';
import { renderBlock } from '../glossary/render';
import { specificity } from '../glossary/scope';
import { kbHintFor } from '../kb/hint';
import type { GlossaryStore } from '../store/glossary';
import type { KbStore } from '../store/kb';
import type { SessionStore } from '../store/sessions';
import { branchAt as realBranchAt } from '../sources/turn';
import type { ClaudeRunner } from './claude';
import { claudePlainResumeArgs, claudeResumeArgs, claudeStartArgs } from './claude';
import type { CursorRunner } from './cursor';
import { cursorAddDirs, cursorTerminalArgs, readCursorLog } from './cursor';
import type { Exec } from './exec';
import { isAlive, killGroup, realExec } from './exec';
import { branchRule, claudeAfterCursorNote, claudeStartBrief, extraRepoPrefix, cursorTurnPrompt, handoffPrompt } from './prompt';
import { classifyFailure, readyForReply, turnOver } from './router';
import type { TerminalHub } from '../term/hub';
import { resolveClaudeRun, runSummary, termKey } from '../term/targets';
import type { RepoBases } from './bases';
import type { DispatchStore } from './store';
import { WORKTREE_DIR, ensureWorktrees, excludeWorktrees } from './worktree';

export interface DispatcherDeps {
  store: DispatchStore; sessions: Pick<SessionStore, 'get' | 'list' | 'refreshSessions'> & Partial<Pick<SessionStore, 'worker'>>; claude: ClaudeRunner; cursor: CursorRunner;
  hub: Pick<TerminalHub, 'type' | 'retarget' | 'close'>;
  selector: Pick<GlossarySelector, 'select'>; glossary: Pick<GlossaryStore, 'render' | 'list'>; kb: Pick<KbStore, 'index'>;
  config: Config; bus: Bus; notify: (kind: NotificationKind, d: Dispatch, text: string, title: string) => void; now?: () => number;
  bases: Pick<RepoBases, 'get'>;
  ticketOf?: (s: SessionSummary) => string | null;
  exec?: Exec; worktree?: { ensureWorktrees: typeof ensureWorktrees; excludeWorktrees: typeof excludeWorktrees };
  hookTimes?: (sessionId: string) => { promptAt: number | null; stopAt: number | null };
  hookRows?: (sessionId: string, since: number, until: number) => { promptAt: number | null; stopAt: number | null };
  alive?: (pid: number) => boolean; kill?: (pid: number, signal: 'SIGTERM') => void; exists?: (path: string) => boolean;
  branchAt?: (cwd: string) => string | null; lastAssistant?: (sessionId: string) => string | null;
  hasTranscript?: (sessionId: string) => boolean;
}

const NO_CURSOR_WORKTREE = 'cursor needs a worktree';
export const NO_CONVERSATION = 'no saved conversation to reopen';
const NO_CURSOR = 'cursor-agent not installed';
const READ_OVERLAP_MS = 2000;
const withoutPrompt = (argv: string[]): string[] => (argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Cursor rows carry at 0 when the log line had no timestamp; the run's start orders them. */
export function stampRows(rows: TranscriptRow[], startedAt: number): TranscriptRow[] {
  return rows.map((r) => (r.at === 0 ? { ...r, at: startedAt } : r));
}

function readText(file: string | null): string {
  if (file === null) return '';
  try { return readFileSync(file, 'utf8'); } catch { return ''; }
}

export class Dispatcher {
  readonly #d: Required<Pick<DispatcherDeps, 'exec' | 'worktree' | 'hookTimes' | 'hookRows' | 'alive' | 'kill' | 'exists' | 'branchAt' | 'lastAssistant' | 'now'>> & DispatcherDeps;
  readonly #tails = new Map<string, Promise<void>>();
  readonly #pending = new Map<string, number>();
  readonly #background = new Set<Promise<void>>();
  readonly #ledgerProof = new Map<string, { key: string; until: number; promptAt: number | null; stopAt: number | null }>();

  constructor(deps: DispatcherDeps) {
    this.#d = {
      ...deps,
      now: deps.now ?? Date.now, exec: deps.exec ?? realExec, worktree: deps.worktree ?? { ensureWorktrees, excludeWorktrees },
      alive: deps.alive ?? isAlive, hookTimes: deps.hookTimes ?? (() => ({ promptAt: null, stopAt: null })), hookRows: deps.hookRows ?? (() => ({ promptAt: null, stopAt: null })),
      kill: deps.kill ?? ((pid, signal) => killGroup(pid, signal)),
      exists: deps.exists ?? existsSync, branchAt: deps.branchAt ?? realBranchAt, lastAssistant: deps.lastAssistant ?? (() => null),
    };
  }

  // Public ---------------------------------------------------------------------------------------------------------------

  async start(input: DispatchStart): Promise<Dispatch> {
    const { config, store } = this.#d;
    const useWorktree = input.useWorktree ?? config.dispatch.useWorktree;
    const repoDir = join(config.workspaceRoot, input.repo);
    const d = store.create({
      title: input.title ?? null, repo: input.repo, brief: input.brief, route: input.route, model: input.model ?? null, effort: input.effort ?? null,
      permissionMode: input.permissionMode ?? config.dispatch.permissionMode, useWorktree,
      repoDir, branch: useWorktree ? (input.branch ?? defaultBranch(input.title, input.brief)) : this.#d.branchAt(repoDir),
      ticket: input.ticket ?? null,
      extraRepos: (input.extraRepos ?? []).map((repo) => ({ repo, repoDir: join(config.workspaceRoot, repo), worktree: null, branch: null })),
    });
    const reuse = input.reuseBranch === true;
    await this.#serial(d.id, () => (d.route === 'cursor' ? this.#startCursor(d, reuse) : this.#startClaude(d, reuse)));
    return this.#get(d.id);
  }

  /** Resumes an ended session in its own cwd: a new run of the dispatch that owns it, else a new dispatch marked resumedFrom. */
  async resume(sessionId: string): Promise<Dispatch> {
    try {
      return await this.#resume(sessionId);
    } catch (e) {
      this.#d.store.note('dispatch.resumeRefused', sessionId, { sessionId, error: message(e) });
      throw e;
    }
  }

  async #resume(sessionId: string): Promise<Dispatch> {
    const known = this.#d.sessions.get(sessionId);
    const owner = this.#d.store.bySession(sessionId, known?.agentsId ?? null);
    const lastRun = owner?.runs.findLast((r) => r.engine === 'claude' && r.sessionId === sessionId);
    if (known === undefined && (owner === undefined || lastRun === undefined)) throw new Error('not found');
    // Retention dropped the session: the dispatch's own data stands in for its summary.
    const s = known ?? ({ sessionId, agentsId: lastRun?.agentsId ?? null, cwd: owner?.cwd ?? owner?.worktree ?? owner?.repoDir, title: owner?.title ?? null, name: '', repo: owner?.repo } as unknown as SessionSummary);
    return this.#serial(owner?.id ?? s.sessionId, async () => {
      const { config, store } = this.#d;
      if (this.#d.sessions.get(s.sessionId)?.alive === true || this.#d.sessions.worker?.(s.sessionId, s.agentsId) !== undefined) throw new Error('still running');
      const open = owner === undefined ? undefined : this.#get(owner.id).runs.at(-1);
      if (open !== undefined && open.outcome === null && open.sessionId !== s.sessionId) throw new Error(`the ${open.engine} run ${String(open.n)} of this dispatch is still open; stop it first`);
      // Claude turns an id it has no conversation for into an empty job, which a second try then starts fresh.
      if (this.#d.hasTranscript?.(s.sessionId) === false) throw new Error(NO_CONVERSATION);
      const started = await this.#d.claude.resume(s.sessionId, s.cwd, s.agentsId);
      await this.#d.sessions.refreshSessions();
      const at = this.#d.now();
      const run = (n: number): DispatchRun => ({
        n, engine: 'claude', startedAt: at, endedAt: null, sessionId: started.sessionId, agentsId: started.agentsId,
        chatId: null, pid: null, logFile: null, outcome: null, reason: null,
      });
      let next: Dispatch;
      if (owner !== undefined) {
        const fresh = this.#get(owner.id);
        const closed = fresh.runs.map((r) => (r === fresh.runs.at(-1) && r.outcome === null ? { ...r, outcome: 'stopped' as const, endedAt: at } : r));
        next = store.update(owner.id, { runs: [...closed, run(closed.length + 1)], status: 'running', error: null, notified: [] });
      } else {
        const created = store.create({
          title: s.title ?? s.name, repo: s.repo, brief: '', route: 'claude', model: null, effort: null,
          permissionMode: config.dispatch.permissionMode, useWorktree: false, repoDir: join(config.workspaceRoot, s.repo), branch: null,
          ticket: this.#d.ticketOf?.(s) ?? null, resumedFrom: s.sessionId,
        });
        next = store.update(created.id, { cwd: s.cwd, runs: [run(1)] });
      }
      store.log('dispatch.spawned', next, { engine: 'claude', argv: claudePlainResumeArgs(s.sessionId), cwd: s.cwd, agentsId: started.agentsId, resumedFrom: owner === undefined ? s.sessionId : null });
      return next;
    });
  }

  /** `failed` is the reason when the entries this call sent could not be; a queued entry is no failure. */
  async reply(id: string, text: string, opts: { engine?: DispatchEngine; interrupt?: boolean; source: 'reply' | 'inbox' | 'autopilot' }): Promise<{ dispatch: Dispatch; failed: string | null }> {
    let failed: string | null = null;
    await this.#serial(id, async () => {
      const d = this.#get(id);
      const last = d.runs.at(-1);
      if (last === undefined) throw new Error('dispatch has no run yet');
      const engine = opts.engine ?? last.engine;
      const entry = { id: ulid(this.#d.now()), at: this.#d.now(), text, engine, source: opts.source, sentAt: null };
      const earlier = d.queue.some((q) => q.sentAt === null && q.failed === undefined);
      const next = this.#d.store.update(id, { queue: [...d.queue, entry] });
      const now = opts.interrupt === true || engine !== last.engine || next.status === 'stopped' || next.status === 'failed' || (!earlier && this.#canSend(next));
      if (now) failed = await this.#send(id, next.queue.filter((q) => q.sentAt === null && q.failed === undefined).map((q) => q.id), engine, opts.source);
    });
    return { dispatch: this.#get(id), failed };
  }

  async stop(id: string): Promise<Dispatch> {
    await this.#serial(id, async () => {
      const d = this.#get(id);
      const run = d.runs.at(-1);
      if (run !== undefined && run.engine === 'claude' && run.agentsId !== null) {
        try { await this.#d.claude.stop(run.agentsId); } catch (e) { this.#d.store.log('dispatch.failed', d, { error: `claude stop failed: ${message(e)}` }); }
      }
      if (run !== undefined && run.engine === 'cursor' && run.outcome === null && run.pid !== null) this.#d.kill(run.pid, 'SIGTERM');
      if (run !== undefined && run.engine === 'cursor' && run.tmux !== undefined) await this.#endTerminal(d.id, run.tmux);
      const runs = d.runs.map((r) => (r === run && r.outcome === null ? { ...r, outcome: 'stopped' as const, endedAt: this.#d.now() } : r));
      const next = this.#d.store.update(id, { runs, status: 'stopped' });
      this.#d.store.log('dispatch.stopped', next, { run: run?.n ?? null, engine: run?.engine ?? null });
    });
    return this.#get(id);
  }

  async #killTmux(id: string, tmux: string): Promise<void> {
    try { await this.#d.cursor.kill(tmux); } catch (e) { this.#d.store.log('dispatch.failed', this.#get(id), { error: `tmux kill failed: ${message(e)}` }); }
  }

  async #endTerminal(id: string, tmux: string): Promise<void> {
    await this.#killTmux(id, tmux);
    this.#d.hub.close(id);
  }

  recover(): void {
    for (const d of this.#d.store.list()) {
      this.#serial(d.id, () => this.#pollCursor(d.id)).catch((e: unknown) => console.error(`taskmaster: dispatch ${d.id} recover failed: ${message(e)}`));
    }
  }

  tick(): void {
    for (const d of this.#d.store.list()) {
      if (d.status === 'stopped' || d.status === 'failed' || (this.#pending.get(d.id) ?? 0) > 0) continue;
      this.#serial(d.id, () => this.#step(d.id)).catch((e: unknown) => console.error(`taskmaster: dispatch ${d.id} tick failed: ${message(e)}`));
    }
  }

  async settled(): Promise<void> {
    while (this.#tails.size > 0 || this.#background.size > 0) await Promise.all([...this.#tails.values(), ...this.#background]);
  }

  // Plumbing -------------------------------------------------------------------------------------------------------------

  #get(id: string): Dispatch {
    const d = this.#d.store.get(id);
    if (d === undefined) throw new Error(`no dispatch ${id}`);
    return d;
  }

  #serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(id) ?? Promise.resolve();
    this.#pending.set(id, (this.#pending.get(id) ?? 0) + 1);
    const run = prev.then(fn);
    const tail: Promise<void> = run.then(() => undefined, () => undefined).finally(() => {
      const left = (this.#pending.get(id) ?? 1) - 1;
      if (left <= 0) { this.#pending.delete(id); if (this.#tails.get(id) === tail) this.#tails.delete(id); } else this.#pending.set(id, left);
    });
    this.#tails.set(id, tail);
    return run;
  }

  #notify(id: string, kind: NotificationKind, text: string): void {
    const d = this.#get(id);
    if (d.notified.includes(kind)) return;
    const next = this.#d.store.update(id, { notified: [...d.notified, kind] });
    try { this.#d.notify(kind, next, text, this.#title(next)); } catch (e) { console.error(`taskmaster: notify ${kind} failed: ${message(e)}`); }
  }

  #fail(id: string, error: string, payload: Record<string, unknown> = {}, stopClaude = true): void {
    const d = this.#get(id);
    const at = this.#d.now();
    const live = stopClaude ? d.runs.findLast((r) => r.engine === 'claude' && r.outcome === null && r.agentsId !== null) : undefined;
    if (live !== undefined) {
      const job = this.#d.claude.stop(live.agentsId!).catch((e: unknown) => this.#d.store.log('dispatch.failed', d, { error: `claude stop failed: ${message(e)}` }));
      const tracked: Promise<void> = job.finally(() => this.#background.delete(tracked));
      this.#background.add(tracked);
    }
    const runs = d.runs.map((r, i) => (i === d.runs.length - 1 && r.outcome === null ? { ...r, outcome: 'failed' as const, endedAt: at, reason: error } : r));
    const next = this.#d.store.update(id, { runs, status: 'failed', error });
    this.#d.store.log('dispatch.failed', next, { error, ...payload });
    this.#notify(id, 'dispatchFailed', `${this.#title(d)}: ${error}`);
  }

  #title(d: Dispatch): string {
    const sessionId = d.runs.findLast((r) => r.engine === 'claude' && r.sessionId !== null)?.sessionId ?? null;
    return dispatchTitle(d, sessionId === null ? null : sessionNameOf(this.#d.sessions.get(sessionId))).text;
  }

  async #block(d: Dispatch): Promise<string> {
    const block = this.#d.glossary.render(d.repo, kbHintFor(this.#d.kb as KbStore, d.repo)).block;
    const trees = this.#worktrees(d);
    const rule = d.branch === null || trees.length === 0 ? '' : branchRule(d.branch, trees.map((t) => t.worktree));
    return [block, d.extraPrefix, rule].filter((p) => p !== '').join('\n\n');
  }

  #extraPrefix(d: Dispatch): string {
    const repos = d.extraRepos.map((e) => {
      const dir = e.worktree ?? e.repoDir;
      const own = this.#d.glossary.list().filter((entry) => specificity(entry, e.repo) === 3);
      const file = (['CLAUDE.md', 'AGENTS.md'] as const).find((name) => this.#d.exists(join(dir, name))) ?? null;
      return { block: renderBlock(own, e.repo, kbHintFor(this.#d.kb as KbStore, e.repo)).block, worktree: dir, rulesFile: file };
    });
    return extraRepoPrefix(repos);
  }

  #withPrefix(id: string): Dispatch {
    const d = this.#get(id);
    return d.extraPrefix !== '' || d.extraRepos.length === 0 ? d : this.#d.store.update(id, { extraPrefix: this.#extraPrefix(d) });
  }

  #worktrees(d: Dispatch): { repo: string; worktree: string }[] {
    if (d.worktree === null) return [];
    return [{ repo: d.repo, worktree: d.worktree }, ...d.extraRepos.flatMap((e) => (e.worktree === null ? [] : [{ repo: e.repo, worktree: e.worktree }]))];
  }

  #checkDrift(id: string): void {
    const d = this.#get(id);
    if (d.branch === null) return;
    const started: { repo: string; branch: string | null }[] = [];
    let drift = d.drift;
    for (const { repo, worktree } of this.#worktrees(d)) {
      // a cleaned-up worktree is not drift; clear any stored entry
      const gone = !this.#d.exists(worktree);
      const at = gone ? null : this.#d.branchAt(worktree);
      const branch = at === null || at.startsWith('detached@') ? null : at;
      const known = drift.find((x) => x.repo === repo);
      if (gone) {
        if (known === undefined) continue;
        drift = drift.filter((x) => x.repo !== repo);
        this.#d.store.log('dispatch.branchDrift', d, { repo, expected: d.branch, resolved: true });
      } else if (at === d.branch) {
        if (known === undefined) continue;
        drift = drift.filter((x) => x.repo !== repo);
        this.#d.store.log('dispatch.branchDrift', d, { repo, expected: d.branch, resolved: true });
      } else if (known === undefined) {
        drift = [...drift, { repo, branch }];
        started.push({ repo, branch });
        this.#d.store.log('dispatch.branchDrift', d, { repo, branch, expected: d.branch });
      } else if (known.branch !== branch) {
        drift = drift.map((x) => (x.repo === repo ? { repo, branch } : x));
        this.#d.store.log('dispatch.branchDrift', d, { repo, branch, expected: d.branch });
      }
    }
    if (drift === d.drift && started.length === 0) return;
    const next = this.#d.store.update(id, { drift });
    for (const { repo, branch } of started) {
      const title = this.#title(next);
      try { this.#d.notify('dispatchBranchDrift', next, `${title}: ${repo} is on ${branch ?? 'no branch'}, not ${d.branch}`, title); } catch (e) { console.error(`taskmaster: notify dispatchBranchDrift failed: ${message(e)}`); }
    }
  }

  async #terms(d: Dispatch, text: string): Promise<string> {
    return (await this.#d.selector.select({ sessionId: `dispatch:${d.id}`, agentId: null, agentType: null, cwd: d.repoDir, prompt: text, mode: 'prompt' })).text;
  }

  #lastMessage(d: Dispatch): string | null {
    for (const run of d.runs.toReversed()) {
      if (run.engine === 'claude') {
        const text = run.sessionId === null ? null : this.#d.lastAssistant(run.sessionId);
        if (text !== null) return text;
      } else {
        const text = readCursorLog(`${readText(run.logFile)}\n`).rows.filter((r) => r.role === 'assistant' && r.text !== '').at(-1)?.text;
        if (text !== undefined) return text;
      }
    }
    return null;
  }

  // Start ----------------------------------------------------------------------------------------------------------------

  /** Null when ready; makes the worktree of every repo on the one branch. */
  async #prepare(d: Dispatch, reuse: boolean): Promise<string | null> {
    if (!d.useWorktree) return null;
    const branch = d.branch ?? defaultBranch(d.title, d.brief);
    const repos = [{ repo: d.repo, repoDir: d.repoDir }, ...d.extraRepos.map((e) => ({ repo: e.repo, repoDir: e.repoDir }))];
    const bases: Record<string, string> = {};
    for (const { repo } of repos) {
      const base = this.#d.bases.get(repo);
      if (base === null) return `no prod branch known for ${repo}`;
      bases[repo] = base;
    }
    let made: Awaited<ReturnType<typeof ensureWorktrees>>;
    try {
      made = await this.#d.worktree.ensureWorktrees(this.#d.exec, repos, branch, bases, reuse);
    } catch (e) {
      return message(e);
    }
    const main = made[0]!.cwd;
    if (main === null) return `no worktree made for ${d.repo}`;
    for (const { repoDir, cwd } of made) {
      if (cwd === null) continue;
      try { await this.#d.worktree.excludeWorktrees(this.#d.exec, repoDir); } catch (e) { console.error(`taskmaster: excluding worktrees failed: ${message(e)}`); }
    }
    this.#d.store.update(d.id, { worktree: main, branch, branchMade: made.filter((m) => m.created).map((m) => m.repo), worktreesReused: made.filter((m) => m.reused).map((m) => m.repo), extraRepos: d.extraRepos.map((e, i) => ({ ...e, worktree: made[i + 1]!.cwd, branch: made[i + 1]!.cwd === null ? null : branch })) });
    return null;
  }

  async #startClaude(d: Dispatch, reuse: boolean): Promise<void> {
    this.#d.store.log('dispatch.routed', d, { engine: 'claude', reason: 'default' });
    const error = await this.#prepare(d, reuse);
    if (error !== null) {
      this.#fail(d.id, error);
      return;
    }
    const ready = this.#withPrefix(d.id);
    let started: Awaited<ReturnType<ClaudeRunner['start']>>;
    const turnAt = this.#d.now();
    const trees = this.#worktrees(ready);
    const rule = ready.branch === null || trees.length === 0 ? null : branchRule(ready.branch, trees.map((t) => t.worktree));
    const sentBrief = claudeStartBrief({ rule, prefix: ready.extraPrefix, brief: ready.brief });
    try {
      started = await this.#d.claude.start({ ...ready, brief: sentBrief });
    } catch (e) {
      await this.#unprepare(d.id);
      this.#fail(d.id, message(e));
      return;
    }
    await this.#d.sessions.refreshSessions();
    const run: DispatchRun = {
      n: 1, engine: 'claude', startedAt: turnAt, ...(ready.brief === '' ? {} : { turnAt }), endedAt: null, sessionId: started.sessionId, agentsId: started.agentsId,
      chatId: null, pid: null, logFile: null, outcome: null, reason: null,
    };
    const next = this.#d.store.update(d.id, { runs: [run] });
    this.#d.store.log('dispatch.spawned', next, { engine: 'claude', argv: withoutPrompt(claudeStartArgs(ready)), cwd: ready.worktree ?? ready.repoDir, extraRepos: ready.extraRepos, agentsId: started.agentsId });
    this.#d.store.log('dispatch.prompt', next, { source: 'start', engine: 'claude', text: sentBrief });
  }

  async #startCursor(d: Dispatch, reuse: boolean): Promise<void> {
    if (!d.useWorktree) return this.#fail(d.id, NO_CURSOR_WORKTREE);
    if (!(await this.#d.cursor.installed())) return this.#fail(d.id, NO_CURSOR);
    const failed = await this.#prepare(d, reuse);
    if (failed !== null) return this.#fail(d.id, failed);
    this.#withPrefix(d.id);
    const fresh = this.#d.store.update(d.id, { cwd: this.#get(d.id).worktree });
    this.#d.store.log('dispatch.routed', fresh, { engine: 'cursor', reason: 'picked' });
    const prompt = cursorTurnPrompt({ block: await this.#block(fresh), terms: await this.#terms(fresh, d.brief), text: d.brief, note: null });
    const error = await this.#launchCursor(d.id, prompt, null, 'start', d.brief);
    if (error !== null) {
      await this.#unprepare(d.id);
      this.#fail(d.id, error);
    }
  }

  /** Undoes #prepare so a retry of the same branch starts clean. */
  async #unprepare(id: string): Promise<void> {
    const d = this.#get(id);
    if (!d.useWorktree || d.worktree === null) return;
    const trees = [{ repo: d.repo, repoDir: d.repoDir, worktree: d.worktree }, ...d.extraRepos.flatMap((e) => (e.worktree === null ? [] : [{ repo: e.repo, repoDir: e.repoDir, worktree: e.worktree }]))];
    const git = (dir: string, args: string[]) => this.#d.exec('git', ['-C', dir, ...args], { cwd: dir, timeoutMs: 30_000 }).catch(() => undefined);
    for (const t of trees.toReversed()) if (!d.worktreesReused.includes(t.repo)) await git(t.repoDir, ['worktree', 'remove', '-f', '-f', t.worktree]);
    for (const t of trees.toReversed()) if (d.branch !== null && d.branchMade.includes(t.repo)) await git(t.repoDir, ['branch', '-D', d.branch]);
    this.#d.store.update(id, { worktree: null, cwd: d.cwd === d.worktree ? null : d.cwd, branchMade: [], worktreesReused: [], extraRepos: d.extraRepos.map((e) => ({ ...e, worktree: null })) });
  }

  /** Null when started, else the error; the caller decides whether that fails the dispatch. */
  async #launchCursor(id: string, prompt: string, chatId: string | null, source: string, text: string): Promise<string | null> {
    const d = this.#get(id);
    const n = d.runs.length + 1;
    let started: { tmux: string };
    try {
      started = await this.#d.cursor.startTerminal(d, n, prompt, chatId);
    } catch (e) {
      return message(e);
    }
    const run: DispatchRun = {
      n, engine: 'cursor', startedAt: this.#d.now(), turnAt: this.#d.now(), endedAt: null, sessionId: null, agentsId: null, chatId,
      pid: null, logFile: null, tmux: started.tmux, outcome: null, reason: null,
    };
    const next = this.#d.store.update(id, { runs: [...d.runs, run], status: 'running', error: null });
    const argv = cursorTerminalArgs({ bin: this.#d.config.router.cursorBin, name: started.tmux, cwd: d.worktree ?? '', model: this.#d.config.router.cursorModel, chatId, addDirs: cursorAddDirs(d) });
    this.#d.store.log('dispatch.spawned', next, { engine: 'cursor', argv, cwd: d.worktree, extraRepos: d.extraRepos, tmux: started.tmux });
    this.#d.store.log('dispatch.prompt', next, { source, engine: 'cursor', text });
    return null;
  }

  // Following a run ------------------------------------------------------------------------------------------------------

  async #step(id: string): Promise<void> {
    const d = this.#get(id);
    if (d.status === 'stopped' || d.status === 'failed') return;
    this.#checkDrift(id);
    const last = d.runs.at(-1);
    if (last === undefined) return;
    if (last.engine === 'cursor') await this.#pollCursor(id);
    else if (last.outcome === null && (await this.#followClaude(id))) return;
    await this.#drain(id);
  }

  #summaryOf(run: DispatchRun): SessionSummary | undefined {
    return runSummary(run, this.#d.sessions);
  }

  /** Persists what the dispatcher learns about the turn of the last send: its start, a busy session, or the give-up after the timeout. */
  #noteTurn(d: Dispatch, summary: SessionSummary | undefined): Dispatch {
    const last = d.runs.at(-1)!;
    if (last.turnAt === undefined || last.turnAssumed === true || last.turnEndedAt !== undefined) return d;
    if (summary === undefined && last.seenAt == null) return d;
    const patch: Partial<DispatchRun> = {};
    const seen = this.#turnSeen(d.id, last);
    if (seen !== undefined && last.turnSeenAt === undefined) patch.turnSeenAt = seen;
    if (summary !== undefined && seen !== undefined && summary.state === 'working' && last.turnBusyAt === undefined) patch.turnBusyAt = this.#d.now();
    const timeout = this.#d.config.dispatch.turnProofTimeoutMs;
    const over = summary === undefined || readyForReply(summary);
    const closed = seen !== undefined && (summary === undefined ? this.#stopSince(d.id, { ...last, ...patch }, seen) : summary.state !== 'working' && this.#turnEnded(d.id, { ...last, ...patch }, summary));
    if (seen === undefined && over && this.#d.now() >= last.turnAt + timeout) {
      patch.turnAssumed = true;
      this.#d.store.log('dispatch.turnAssumed', d, { run: last.n, reason: 'no turn proof' });
    } else if (closed) {
      patch.turnEndedAt = this.#d.now();
    } else if (seen !== undefined && over && this.#d.now() >= seen + timeout) {
      patch.turnAssumed = true;
      this.#d.store.log('dispatch.turnAssumed', d, { run: last.n, reason: 'no end proof' });
    }
    if (Object.keys(patch).length === 0) return d;
    return this.#d.store.update(d.id, { runs: d.runs.map((r, i) => (i === d.runs.length - 1 ? { ...r, ...patch } : r)) });
  }

  #stopSince(id: string, run: DispatchRun, seen: number): boolean {
    const { stopAt } = this.#hooksOf(id, run);
    return stopAt !== null && stopAt >= seen;
  }

  /** Returns true when the router acted, so the queue waits for the next tick. */
  async #followClaude(id: string): Promise<boolean> {
    let d = this.#get(id);
    const run = d.runs.at(-1)!;
    const summary = this.#summaryOf(run);
    // A dispatch saved before seenAt existed got its cwd from the first summary found.
    if (run.seenAt == null && (summary !== undefined || d.cwd !== null)) {
      d = this.#d.store.update(id, { runs: d.runs.map((r) => (r === run ? { ...r, seenAt: this.#d.now() } : r)) });
    }
    if (summary !== undefined) {
      const seen = d.runs.at(-1)!;
      if (seen.sessionId !== summary.sessionId) {
        d = this.#d.store.update(id, { runs: d.runs.map((r) => (r === seen ? { ...r, sessionId: summary.sessionId } : r)) });
        if (seen.sessionId !== null) this.#d.store.log('dispatch.rebound', d, { run: seen.n, from: seen.sessionId, to: summary.sessionId, agentsId: summary.agentsId });
      }
      if (d.cwd === null) d = this.#d.store.update(id, { cwd: d.worktree ?? summary.cwd });
    }
    d = this.#noteTurn(d, summary);
    const failure = classifyFailure({
      run: d.runs.at(-1)!, first: d.runs.length === 1, summary, now: this.#d.now(), earlyFailureMs: this.#d.config.router.earlyFailureSeconds * 1000,
    });
    if (failure !== null) {
      await this.#onFailure(id, failure);
      return true;
    }
    const gone = summary === undefined && d.runs.at(-1)!.seenAt != null;
    const status = gone ? 'idle' : summary === undefined ? 'starting'
      : summary.state === 'waiting' || summary.waitingFor === 'permission' || summary.waitingFor === 'question' ? 'waiting'
        : turnOver(summary) ? 'idle' : 'running';
    if (status !== d.status) this.#d.store.update(id, { status });
    return false;
  }

  async #onFailure(id: string, failure: { reason: FallbackReason; evidence: string }): Promise<void> {
    const d = this.#get(id);
    if (d.route !== 'auto' || d.fellBack) {
      this.#fail(id, failure.evidence, { reason: failure.reason, evidence: failure.evidence });
      return;
    }
    const run = d.runs.at(-1)!;
    const stopClaude = async (): Promise<void> => {
      if (run.agentsId === null) return;
      try { await this.#d.claude.stop(run.agentsId); } catch (e) { this.#d.store.log('dispatch.failed', d, { error: `claude stop failed: ${message(e)}` }); }
    };
    const refusal = await this.#cursorRefusal(d);
    if (refusal !== null) {
      await stopClaude();
      this.#fail(id, refusal, { reason: failure.reason, evidence: failure.evidence }, false);
      return;
    }
    this.#d.store.log('dispatch.fallback', this.#get(id), { from: 'claude', to: 'cursor', reason: failure.reason, evidence: failure.evidence });
    this.#d.store.log('dispatch.routed', this.#get(id), { engine: 'cursor', reason: 'fallback' });
    const fresh = this.#d.store.update(id, {
      fellBack: true, runs: d.runs.map((r) => (r === run ? { ...r, outcome: 'fellBack' as const, endedAt: this.#d.now(), reason: failure.reason } : r)),
    });
    const prompt = handoffPrompt({ block: await this.#block(fresh), terms: await this.#terms(fresh, fresh.brief), reason: failure.reason, brief: fresh.brief, lastMessage: this.#lastMessage(fresh) });
    const error = await this.#launchCursor(id, prompt, null, 'fallback', fresh.brief);
    if (error !== null) {
      await stopClaude();
      this.#fail(id, error);
      return;
    }
    this.#retargetToCursor(id, failure.reason);
    await stopClaude();
    this.#notify(id, 'dispatchFallback', `${this.#title(d)}: Claude stopped (${failure.reason}), Cursor took over`);
  }

  #retargetToCursor(id: string, reason: string): void {
    const d = this.#get(id);
    const run = d.runs.at(-1);
    if (run?.tmux === undefined) return;
    this.#d.hub.retarget(id, { kind: 'cursor', tmux: run.tmux, cwd: d.worktree ?? d.repoDir }, reason);
  }

  /** Why Cursor cannot take this dispatch, or null; makes the worktree when Claude never made one. */
  async #cursorRefusal(d: Dispatch): Promise<string | null> {
    return (await this.#cursorPrecheck(d)) ?? (await this.#cursorWorktree(d));
  }

  async #cursorPrecheck(d: Dispatch): Promise<string | null> {
    if (!d.useWorktree) return NO_CURSOR_WORKTREE;
    return (await this.#d.cursor.installed()) ? null : NO_CURSOR;
  }

  async #cursorWorktree(d: Dispatch): Promise<string | null> {
    if (d.worktree !== null) {
      if (d.cwd === null) this.#d.store.update(d.id, { cwd: d.worktree });
      return null;
    }
    const branch = d.branch ?? defaultBranch(d.title, d.brief);
    const planned = WORKTREE_DIR(d.repoDir, kebab(branch));
    if (this.#d.exists(planned)) {
      this.#d.store.update(d.id, { worktree: planned, cwd: planned });
      return null;
    }
    const error = await this.#prepare({ ...d, branch }, false);
    if (error === null) this.#d.store.update(d.id, { cwd: this.#get(d.id).worktree });
    return error;
  }

  /** A tmux run is followed by its session alone: alive is running, gone is a finished run. */
  async #pollTerminal(id: string, tmux: string): Promise<void> {
    const alive = await this.#d.cursor.alive(tmux);
    const d = this.#get(id);
    const run = d.runs.at(-1);
    if (run === undefined || run.tmux !== tmux || run.outcome !== null) return;
    const chatId = run.chatId ?? this.#d.cursor.chatIdFor(d.worktree ?? d.repoDir, run.startedAt);
    if (alive) {
      if (chatId !== run.chatId || d.status !== 'running') this.#d.store.update(id, { runs: d.runs.map((r) => (r === run ? { ...r, chatId } : r)), status: 'running' });
      return;
    }
    this.#d.store.update(id, { runs: d.runs.map((r) => (r === run ? { ...r, chatId, endedAt: this.#d.now(), outcome: 'ok' as const } : r)), status: 'idle' });
  }

  async #pollCursor(id: string): Promise<void> {
    const d = this.#d.store.get(id);
    const run = d?.runs.at(-1);
    if (d === undefined || run === undefined || run.engine !== 'cursor' || run.outcome !== null) return;
    if (run.tmux !== undefined) return this.#pollTerminal(id, run.tmux);
    const dead = !this.#d.alive(run.pid ?? 0);
    const offset = run.logBytes ?? 0;
    let text = Buffer.from(readText(run.logFile)).subarray(offset).toString('utf8');
    if (dead && text !== '' && !text.endsWith('\n')) text += '\n';
    const fresh = readCursorLog(text);
    for (const line of fresh.lines) this.#d.store.log('dispatch.cursor', d, { run: run.n, line });
    const chatId = run.chatId ?? fresh.chatId;
    const patch = { ...run, chatId, logBytes: offset + fresh.bytes };
    if (!dead) {
      if (patch.chatId !== run.chatId || patch.logBytes !== offset) this.#d.store.update(id, { runs: d.runs.map((r) => (r === run ? patch : r)) });
      return;
    }
    const whole = readText(run.logFile);
    const log = readCursorLog(whole.endsWith('\n') || whole === '' ? whole : `${whole}\n`);
    patch.chatId = run.chatId ?? log.chatId;
    patch.endedAt = this.#d.now();
    if (log.result?.ok === true) {
      this.#d.store.update(id, { runs: d.runs.map((r) => (r === run ? { ...patch, outcome: 'ok' as const } : r)), status: 'idle' });
      return;
    }
    const reason = (log.result !== null ? log.result.text : null) ?? log.errorText ?? 'cursor exited without a result';
    this.#d.store.update(id, { runs: d.runs.map((r) => (r === run ? patch : r)) });
    this.#fail(id, reason, { run: run.n, reason });
  }

  // Replies --------------------------------------------------------------------------------------------------------------

  #canSend(d: Dispatch): boolean {
    const last = d.runs.at(-1);
    if (last === undefined) return false;
    if (last.engine === 'cursor') return last.outcome !== null || last.tmux !== undefined;
    if (last.sessionId === null) return false;
    const summary = this.#summaryOf(last);
    if (summary === undefined) {
      if (last.seenAt == null) return false;
      const seen = this.#turnSeen(d.id, last);
      return last.turnAt === undefined || last.turnEndedAt !== undefined || last.turnAssumed === true || (seen !== undefined && this.#stopSince(d.id, last, seen));
    }
    const ready = readyForReply(summary);
    return ready && (last.turnAt === undefined || this.#turnEnded(d.id, last, summary));
  }

  /** Ended: a main-agent Stop at or after the turn start, or the session seen busy and then over with newer activity, or the timeout's assumption. */
  #turnEnded(id: string, run: DispatchRun, summary: SessionSummary): boolean {
    if (run.turnAssumed === true || run.turnEndedAt !== undefined) return true;
    const seen = this.#turnSeen(id, run);
    if (seen === undefined) return false;
    const { stopAt } = this.#hooksOf(id, run);
    if (stopAt !== null && stopAt >= seen) return true;
    return run.turnBusyAt !== undefined && turnOver(summary) && summary.updatedAt > run.turnBusyAt;
  }

  #hooksOf(id: string, run: DispatchRun): { promptAt: number | null; stopAt: number | null } {
    const hooks = this.#d.hookTimes(run.sessionId!);
    if (hooks.promptAt !== null || hooks.stopAt !== null || run.turnAt === undefined) return hooks;
    return this.#ledgerHooks(id, run, run.turnAt);
  }

  // Each read starts 2 s before the last one ended, for rows appended late; reads stop at the timeout until the turn is seen,
  // and for good once a Stop at or after the seen start is found.
  #ledgerHooks(id: string, run: DispatchRun, turnAt: number): { promptAt: number | null; stopAt: number | null } {
    const key = `${String(run.n)}:${String(turnAt)}`;
    let proof = this.#ledgerProof.get(id);
    if (proof === undefined || proof.key !== key) {
      proof = { key, until: turnAt - 1, promptAt: null, stopAt: null };
      this.#ledgerProof.set(id, proof);
    }
    const ended = run.turnSeenAt !== undefined && proof.stopAt !== null && proof.stopAt >= run.turnSeenAt;
    const seen = run.turnSeenAt !== undefined || proof.promptAt !== null || proof.stopAt !== null;
    const until = seen ? this.#d.now() : Math.min(this.#d.now(), turnAt + this.#d.config.dispatch.turnProofTimeoutMs);
    if (!ended && until > proof.until) {
      const rows = this.#d.hookRows(run.sessionId!, Math.max(turnAt, proof.until - READ_OVERLAP_MS), until);
      if (rows.promptAt !== null && (proof.promptAt === null || rows.promptAt < proof.promptAt)) proof.promptAt = rows.promptAt;
      if (rows.stopAt !== null && (proof.stopAt === null || rows.stopAt > proof.stopAt)) proof.stopAt = rows.stopAt;
      proof.until = until;
    }
    return { promptAt: proof.promptAt, stopAt: proof.stopAt };
  }

  /** When the turn of the last send was seen to start: the saved time, else a prompt or Stop hook at or after turnAt. */
  #turnSeen(id: string, run: DispatchRun): number | undefined {
    if (run.turnSeenAt !== undefined) return run.turnSeenAt;
    if (run.turnAt === undefined || run.sessionId === null) return undefined;
    const { promptAt, stopAt } = this.#hooksOf(id, run);
    if (promptAt !== null && promptAt >= run.turnAt) return promptAt;
    return stopAt !== null && stopAt >= run.turnAt ? stopAt : undefined;
  }

  async #drain(id: string): Promise<void> {
    const d = this.#get(id);
    if (d.status === 'stopped' || d.status === 'failed') return;
    const entry = d.queue.find((q) => q.sentAt === null && q.failed === undefined);
    if (entry === undefined || !this.#canSend(d)) return;
    await this.#send(id, [entry.id], d.runs.at(-1)!.engine, 'queued');
  }

  #replyFailed(id: string, replyIds: string[], reason: string): void {
    const d = this.#get(id);
    const next = this.#d.store.update(id, { queue: d.queue.map((q) => (replyIds.includes(q.id) ? { ...q, failed: reason } : q)) });
    this.#d.store.log('dispatch.failed', next, { replyIds, reason });
  }

  /** Null when sent, else the reason the entries were marked failed. */
  async #send(id: string, ids: string[], engine: DispatchEngine, source: string): Promise<string | null> {
    const d = this.#get(id);
    const entries = d.queue.filter((q) => ids.includes(q.id));
    if (entries.length === 0 || d.runs.length === 0) return null;
    const text = entries.map((q) => q.text).join('\n\n');
    if (engine !== d.runs.at(-1)!.engine) this.#d.store.log('dispatch.routed', d, { engine, reason: 'picked' });
    const sent = await (engine === 'claude' ? this.#sendClaude(d, text) : this.#sendCursor(d, text));
    if (sent !== true) {
      this.#replyFailed(id, ids, sent);
      return sent;
    }
    const now = this.#d.now();
    const cur = this.#get(id);
    this.#d.store.update(id, { queue: cur.queue.map((q) => (ids.includes(q.id) ? { ...q, sentAt: now } : q)), status: 'running', error: null });
    this.#d.store.log('dispatch.prompt', this.#get(id), { source, engine, text });
    return null;
  }

  /** True when sent, else the reason it could not be. */
  async #sendClaude(d: Dispatch, text: string): Promise<true | string> {
    const last = d.runs.at(-1)!;
    const claudeRun = d.runs.findLast((r) => r.engine === 'claude' && r.sessionId !== null && r.agentsId !== null);
    if (claudeRun === undefined) return 'no claude session to resume';
    let body = text;
    if (last.engine === 'cursor') {
      body = `${claudeAfterCursorNote(this.#lastMessage({ ...d, runs: [last] }))}\n\n${text}`;
      if (last.outcome === null && last.pid !== null) this.#d.kill(last.pid, 'SIGTERM');
    }
    let result: { agentsId: string; resumedAt: number };
    let typedKey: string | null = null;
    const cwd = d.cwd ?? d.worktree ?? d.repoDir;
    try {
      const resolved = this.#claudeLive(d, claudeRun);
      if (resolved !== null && 'error' in resolved) return resolved.error;
      if (last.tmux !== undefined) {
        if (resolved === null) this.#d.hub.close(d.id);
        else this.#d.hub.retarget(d.id, resolved.target, 'claude');
        await this.#killTmux(d.id, last.tmux);
      }
      if (resolved !== null) {
        typedKey = termKey(resolved.row);
        await this.#d.hub.type(typedKey, resolved.target, body);
        result = { agentsId: claudeRun.agentsId!, resumedAt: this.#d.now() };
      } else {
        result = await this.#d.claude.reply({ agentsId: claudeRun.agentsId!, sessionId: claudeRun.sessionId!, cwd }, body);
      }
    } catch (e) {
      return message(e);
    }
    this.#ledgerProof.delete(d.id);
    const now = this.#d.now();
    const fresh = this.#get(d.id);
    let runs: DispatchRun[];
    if (last.engine === 'claude') {
      runs = fresh.runs.map((r) => (r === fresh.runs.at(-1) ? { ...r, agentsId: result.agentsId, turnAt: result.resumedAt, turnSeenAt: undefined, turnBusyAt: undefined, turnAssumed: undefined, turnEndedAt: undefined, outcome: null, endedAt: null, reason: null } : r));
    } else {
      const ended = fresh.runs.map((r) => (r === fresh.runs.at(-1) && r.outcome === null ? { ...r, outcome: 'stopped' as const, endedAt: now } : r));
      runs = [...ended, { n: ended.length + 1, engine: 'claude', startedAt: result.resumedAt, turnAt: result.resumedAt, endedAt: null, sessionId: claudeRun.sessionId, agentsId: result.agentsId, chatId: null, pid: null, logFile: null, outcome: null, reason: null }];
    }
    const next = this.#d.store.update(d.id, { runs });
    if (typedKey !== null) this.#d.store.log('dispatch.typed', next, { agentsId: result.agentsId, key: typedKey });
    else this.#d.store.log('dispatch.spawned', next, { engine: 'claude', argv: claudeResumeArgs(claudeRun.sessionId!, '').slice(0, -2), cwd, agentsId: result.agentsId, extraRepos: d.extraRepos });
    return true;
  }

  /** The terminal of a run whose claude session is alive under its agents id (even after /clear), null when it is not. */
  #claudeLive(d: Dispatch, run: DispatchRun): ReturnType<typeof resolveClaudeRun> | null {
    if (this.#summaryOf(run)?.alive !== true) return null;
    return resolveClaudeRun(d, run, { dispatches: this.#d.store, sessions: this.#d.sessions, now: this.#d.now });
  }

  async #sendCursor(d: Dispatch, text: string): Promise<true | string> {
    const refused = await this.#cursorPrecheck(d);
    if (refused !== null) return refused;
    const last = d.runs.at(-1)!;
    const now = this.#d.now();
    if (last.engine === 'cursor' && last.outcome === null && last.tmux !== undefined) {
      if (await this.#d.cursor.alive(last.tmux)) {
        try {
          await this.#d.hub.type(d.id, { kind: 'cursor', tmux: last.tmux, cwd: d.worktree ?? d.repoDir }, text);
        } catch (e) {
          return message(e);
        }
        this.#d.store.log('dispatch.typed', this.#get(d.id), { tmux: last.tmux, key: d.id });
        return true;
      }
      this.#d.store.update(d.id, { runs: d.runs.map((r) => (r === last ? { ...r, outcome: 'ok' as const, endedAt: now } : r)) });
    }
    if (last.engine === 'cursor' && last.outcome === null && last.pid !== null) this.#d.kill(last.pid, 'SIGTERM');
    let outcome: 'ok' | 'stopped' = 'stopped';
    let stopClaude: string | null = null;
    if (last.engine === 'claude' && last.outcome === null) {
      const summary = this.#summaryOf(last);
      if (summary !== undefined && turnOver(summary)) outcome = 'ok';
      else stopClaude = last.agentsId;
    }
    this.#d.store.update(d.id, { runs: this.#get(d.id).runs.map((r, i, all) => (i === all.length - 1 && r.outcome === null ? { ...r, outcome, endedAt: now } : r)) });
    let error: string | null;
    try {
      error = await this.#cursorWorktree(this.#get(d.id));
      if (error === null) {
        const fresh = this.#get(d.id);
        const chatId = fresh.runs.findLast((r) => r.engine === 'cursor' && r.chatId !== null)?.chatId ?? null;
        const terms = await this.#terms(fresh, text);
        const prompt = chatId !== null
          ? cursorTurnPrompt({ block: null, terms, text, note: null })
          : `${handoffPrompt({ block: await this.#block(fresh), terms, reason: 'picked', brief: fresh.brief, lastMessage: this.#lastMessage(fresh) })}\n\n${text}`;
        error = await this.#launchCursor(d.id, prompt, chatId, 'reply', text);
        if (error === null) this.#retargetToCursor(d.id, 'moved to Cursor');
      }
    } catch (e) {
      error = message(e);
    }
    if (stopClaude !== null) {
      try { await this.#d.claude.stop(stopClaude); } catch (e) { console.error(`taskmaster: claude stop failed: ${message(e)}`); }
    }
    if (error === null) return true;
    this.#d.store.update(d.id, { status: 'idle', error });
    return error;
  }
}
