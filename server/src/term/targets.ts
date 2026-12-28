import type { Dispatch, DispatchRun, SessionSummary, TerminalRow } from '@taskmaster/shared';
import type { DispatchStore } from '../dispatch/store';
import type { SessionStore } from '../store/sessions';
import type { ClosedTerminals } from './closed';
import type { TermTarget } from './hub';

export interface TargetDeps {
  dispatches: Pick<DispatchStore, 'get' | 'list' | 'bySession'>;
  sessions: Pick<SessionStore, 'get' | 'list'> & Partial<Pick<SessionStore, 'worker'>>;
  closed?: Pick<ClosedTerminals, 'has'>;
  now?: () => number;
}

export type Resolved = { target: TermTarget; row: TerminalRow } | { error: string; status: 404 | 409 };

const ENDED_WINDOW_MS = 7 * 24 * 3600 * 1000;
const TITLE_MAX = 80;

export const termKey = (row: TerminalRow): string => row.dispatchId ?? row.sessionId ?? row.id;

const dispatchTitle = (d: Dispatch): string => {
  const text = d.title ?? d.brief;
  if (text.trim() === '') return d.branch === null ? d.repo : `${d.repo} · ${d.branch}`;
  return text.length > TITLE_MAX ? `${text.slice(0, TITLE_MAX)}…` : text;
};

/** The summary of a run's session: its own session id while alive, else the live session under the same agents id (after /clear). */
export function runSummary(run: DispatchRun, sessions: Pick<SessionStore, 'get' | 'list'>): SessionSummary | undefined {
  const own = run.sessionId === null ? undefined : sessions.get(run.sessionId);
  if (own?.alive === true || run.agentsId === null) return own;
  const same = sessions.list({ all: true }).filter((s) => s.agentsId === run.agentsId);
  return same.find((s) => s.alive) ?? own ?? same[0];
}

const START_GRACE_MS = 60_000;

// A claude run just started has no summary for a few seconds; it counts as live meanwhile.
function justStarted(run: DispatchRun, now: number): boolean {
  return run.engine === 'claude' && run.outcome === null && run.agentsId !== null && now - run.startedAt < START_GRACE_MS;
}

const workerOf = (run: DispatchRun, deps: TargetDeps): ReturnType<SessionStore['worker']> => deps.sessions.worker?.(run.sessionId, run.agentsId);

// Retention may drop a finished session while its background worker lingers: the worker keeps the run live.
function claudeLive(run: DispatchRun, session: SessionSummary | undefined, deps: TargetDeps): boolean {
  if (run.agentsId === null) return false;
  return session === undefined ? justStarted(run, (deps.now ?? Date.now)()) || workerOf(run, deps) !== undefined : session.alive;
}

function dispatchRow(d: Dispatch, deps: TargetDeps): TerminalRow {
  const run = d.runs.at(-1);
  const session = run === undefined ? undefined : runSummary(run, deps.sessions);
  const live = run === undefined ? false : run.engine === 'cursor' ? run.endedAt === null : claudeLive(run, session, deps);
  return {
    id: d.id, title: dispatchTitle(d), repo: d.repo, branch: d.branch, ticket: d.ticket, model: session?.model ?? d.model,
    engine: run?.engine ?? 'claude', dispatchId: d.id, sessionId: session?.sessionId ?? run?.sessionId ?? null,
    state: live ? 'live' : 'ended', waitingFor: live ? session?.waitingFor ?? null : null, updatedAt: d.updatedAt,
  };
}

const VSCODE_TEXT = 'running in another terminal; it opens here once it ends there';
const NOT_ATTACHABLE_TEXT = 'not attachable yet';

function sessionRow(s: SessionSummary, dispatchId: string | null): TerminalRow {
  const interactive = s.kind === 'interactive';
  const note = s.alive && (interactive || s.agentsId === null) ? { note: interactive ? VSCODE_TEXT : NOT_ATTACHABLE_TEXT } : {};
  return {
    ...note,
    id: s.sessionId, title: s.title ?? s.name, repo: s.repo, branch: null, ticket: s.ticket, model: s.model,
    engine: 'claude', dispatchId, sessionId: s.sessionId,
    state: !s.alive ? 'ended' : s.kind === 'interactive' || s.agentsId === null ? 'vscode' : 'live',
    waitingFor: s.alive ? s.waitingFor : null, updatedAt: s.updatedAt,
  };
}

export function listRows(deps: TargetDeps): TerminalRow[] {
  const now = (deps.now ?? Date.now)();
  const rows = deps.dispatches.list().map((d) => dispatchRow(d, deps));
  const owned = new Set(rows.flatMap((r) => (r.sessionId === null ? [] : [r.sessionId])));
  for (const s of deps.sessions.list({ all: true })) {
    if (owned.has(s.sessionId) || deps.dispatches.bySession(s.sessionId, s.agentsId) !== undefined) continue;
    if (!s.alive && now - s.updatedAt > ENDED_WINDOW_MS) continue;
    rows.push(sessionRow(s, null));
  }
  return rows.filter((r) => r.state === 'live' || deps.closed?.has(termKey(r)) !== true);
}

export function resolveTarget(id: string, deps: TargetDeps): Resolved {
  const dispatch = deps.dispatches.get(id);
  if (dispatch !== undefined) return resolveDispatch(dispatch, deps);
  const s = deps.sessions.get(id);
  if (s === undefined) return { error: 'not found', status: 404 };
  const owner = deps.dispatches.bySession(s.sessionId, s.agentsId);
  if (owner !== undefined && owner.runs.at(-1)?.engine === 'claude') return resolveDispatch(owner, deps);
  const row = sessionRow(s, owner?.id ?? null);
  if (!s.alive) return { error: 'ended; pick it in Terminals to reopen it', status: 409 };
  if (s.kind === 'interactive') return { error: VSCODE_TEXT, status: 409 };
  if (s.agentsId === null) return { error: NOT_ATTACHABLE_TEXT, status: 409 };
  return { target: { kind: 'claude', agentsId: s.agentsId, cwd: s.cwd }, row };
}

function resolveDispatch(d: Dispatch, deps: TargetDeps): Resolved {
  const row = dispatchRow(d, deps);
  const run = d.runs.at(-1);
  if (run === undefined) return { error: 'not started yet', status: 409 };
  if (run.engine === 'cursor') {
    if (run.tmux === undefined) return { error: 'this cursor run has no terminal', status: 409 };
    if (run.outcome !== null) return { error: 'ended; pick it in Terminals to reopen it', status: 409 };
    return { target: { kind: 'cursor', tmux: run.tmux, cwd: d.worktree ?? d.repoDir }, row };
  }
  return resolveClaudeRun(d, run, deps);
}

/** The claude terminal of one run of a dispatch, which need not be its last run. */
export function resolveClaudeRun(d: Dispatch, run: DispatchRun, deps: TargetDeps): Resolved {
  const row = dispatchRow(d, deps);
  const session = runSummary(run, deps.sessions);
  if (run.agentsId === null || !claudeLive(run, session, deps)) return { error: 'ended; pick it in Terminals to reopen it', status: 409 };
  if (session?.kind === 'interactive') return { error: VSCODE_TEXT, status: 409 };
  return { target: { kind: 'claude', agentsId: run.agentsId, cwd: session?.cwd ?? workerOf(run, deps)?.cwd ?? d.worktree ?? d.repoDir }, row };
}
