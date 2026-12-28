import type { Dispatch, SessionSummary } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { listRows, resolveTarget, termKey, type TargetDeps } from '../../src/term/targets';

const NOW = 10 * 24 * 3600 * 1000;
const DAY = 24 * 3600 * 1000;

const session = (over: Partial<SessionSummary>): SessionSummary => ({
  sessionId: 's1', agentsId: 'aaaa1111', cwd: '/w/x', repo: 'x', kind: 'background', alive: true, name: 'n', title: 'T', model: 'haiku',
  waitingFor: null, ticket: null, updatedAt: NOW, ...over,
} as SessionSummary);

const dispatch = (over: Partial<Dispatch>): Dispatch => ({
  id: 'D1', title: 'Fix', brief: 'b', repo: 'x', branch: 'fix', ticket: 'AS-1', model: null, updatedAt: NOW,
  runs: [{ n: 1, engine: 'claude', sessionId: 's1', agentsId: 'aaaa1111', endedAt: null }], ...over,
} as Dispatch);

function deps(ds: Dispatch[], ss: SessionSummary[], closed?: string[], worker?: TargetDeps['sessions']['worker']): TargetDeps {
  return {
    now: () => NOW,
    ...(closed === undefined ? {} : { closed: { has: (key: string) => closed.includes(key) } }),
    dispatches: {
      get: (id) => ds.find((d) => d.id === id), list: () => ds,
      bySession: (sid) => ds.find((d) => d.runs.some((r) => r.sessionId === sid)),
    },
    sessions: { get: (id) => ss.find((s) => s.sessionId === id), list: () => ss, ...(worker === undefined ? {} : { worker }) },
  };
}

describe('a retired session whose worker lingers', () => {
  const alive = (sid: string | null, aid: string | null) => (sid === 's1' || aid === 'aaaa1111' ? { sessionId: 's1', agentsId: 'aaaa1111', cwd: '/w/x/wt' } : undefined);
  const old = { startedAt: NOW - DAY, outcome: null };
  const retired = dispatch({ runs: [{ n: 1, engine: 'claude', sessionId: 's1', agentsId: 'aaaa1111', endedAt: null, ...old }] as Dispatch['runs'] });

  it('is a live row and resolves to an attach target in the worker cwd', () => {
    const d = deps([retired], [], undefined, alive);
    expect(listRows(d).map((r) => [r.id, r.state])).toEqual([['D1', 'live']]);
    const r = resolveTarget('D1', d);
    if ('error' in r) throw new Error('should resolve');
    expect(r.target).toEqual({ kind: 'claude', agentsId: 'aaaa1111', cwd: '/w/x/wt' });
  });

  it('is ended when the worker is gone', () => {
    const d = deps([retired], [], undefined, () => undefined);
    expect(listRows(d).map((r) => r.state)).toEqual(['ended']);
    expect(resolveTarget('D1', d)).toEqual({ error: 'ended; pick it in Terminals to reopen it', status: 409 });
  });
});

describe('targets', () => {
  it('a dispatch and its session share one key, whichever id reaches it', () => {
    const d = deps([dispatch({})], [session({})]);
    const a = resolveTarget('D1', d);
    const b = resolveTarget('s1', d);
    if ('error' in a || 'error' in b) throw new Error('should resolve');
    expect(termKey(a.row)).toBe('D1');
    expect(termKey(b.row)).toBe('D1');
    expect(a.target).toEqual({ kind: 'claude', agentsId: 'aaaa1111', cwd: '/w/x' });
  });

  it('lists the session of a dispatch once', () => {
    expect(listRows(deps([dispatch({})], [session({})])).map((r) => r.id)).toEqual(['D1']);
  });

  it('omits a closed row that ended, keeps a closed one that is live, omits nothing without a closed dep', () => {
    const ended = session({ sessionId: 'old', alive: false });
    const live = session({ sessionId: 'on', agentsId: 'bbbb2222' });
    expect(listRows(deps([], [ended, live], ['old', 'on'])).map((r) => r.id)).toEqual(['on']);
    expect(listRows(deps([], [ended, live])).map((r) => r.id)).toEqual(['old', 'on']);
  });

  it('drops sessions that ended over seven days ago', () => {
    const rows = listRows(deps([], [session({ alive: false, updatedAt: NOW - 8 * DAY }), session({ sessionId: 's2', alive: false, updatedAt: NOW - 6 * DAY })]));
    expect(rows.map((r) => r.id)).toEqual(['s2']);
  });

  it('refuses an unknown id, an ended session and a cursor run without a terminal', () => {
    const d = deps([dispatch({ id: 'D2', runs: [{ n: 1, engine: 'cursor', sessionId: null, agentsId: null, endedAt: null }] as Dispatch['runs'] })], [session({ alive: false })]);
    expect(resolveTarget('nope', d)).toEqual({ error: 'not found', status: 404 });
    expect(resolveTarget('s1', d)).toEqual({ error: 'ended; pick it in Terminals to reopen it', status: 409 });
    expect(resolveTarget('D2', d)).toMatchObject({ status: 409 });
  });

  it('targets resolve a tmux cursor run', () => {
    const run = { n: 2, engine: 'cursor', sessionId: null, agentsId: null, endedAt: null, outcome: null, tmux: 'wb-D3-2' };
    const live = dispatch({ id: 'D3', worktree: '/w/x/.claude/worktrees/fix', runs: [run] as unknown as Dispatch['runs'] });
    const resolved = resolveTarget('D3', deps([live], []));
    if ('error' in resolved) throw new Error(resolved.error);
    expect(resolved.target).toEqual({ kind: 'cursor', tmux: 'wb-D3-2', cwd: '/w/x/.claude/worktrees/fix' });
    expect(resolved.row).toMatchObject({ engine: 'cursor', state: 'live', dispatchId: 'D3' });
    const ended = dispatch({ id: 'D3', runs: [{ ...run, outcome: 'ok', endedAt: 5 }] as unknown as Dispatch['runs'] });
    expect(resolveTarget('D3', deps([ended], []))).toEqual({ error: 'ended; pick it in Terminals to reopen it', status: 409 });
  });

  it('follows the run to the live session under its agents id after /clear', () => {
    const ss = [session({ alive: false }), session({ sessionId: 's2', cwd: '/w/x/new' })];
    const d = deps([dispatch({})], ss);
    const viaDispatch = resolveTarget('D1', d);
    if ('error' in viaDispatch) throw new Error(viaDispatch.error);
    expect(viaDispatch.row).toMatchObject({ state: 'live', sessionId: 's2' });
    expect(viaDispatch.target).toEqual({ kind: 'claude', agentsId: 'aaaa1111', cwd: '/w/x/new' });
    expect(resolveTarget('s1', d)).toEqual(viaDispatch);
    expect(listRows(d).map((r) => [r.id, r.state])).toEqual([['D1', 'live']]);
  });

  it('a claude run that just started and has no summary yet is live in its worktree', () => {
    const run = { n: 1, engine: 'claude', sessionId: null, agentsId: 'aaaa1111', endedAt: null, outcome: null, startedAt: NOW - 3000 };
    const d = deps([dispatch({ worktree: '/w/x/wt', runs: [run] as unknown as Dispatch['runs'] })], []);
    const resolved = resolveTarget('D1', d);
    if ('error' in resolved) throw new Error(resolved.error);
    expect(resolved.target).toEqual({ kind: 'claude', agentsId: 'aaaa1111', cwd: '/w/x/wt' });
    expect(resolved.row.state).toBe('live');
    const old = { ...run, startedAt: NOW - 120_000 };
    expect(resolveTarget('D1', deps([dispatch({ runs: [old] as unknown as Dispatch['runs'] })], []))).toEqual({ error: 'ended; pick it in Terminals to reopen it', status: 409 });
  });

  it('lists a background session with no agents id as vscode with its own note', () => {
    const rows = listRows(deps([], [session({ agentsId: null }), session({ sessionId: 's2', kind: 'interactive' })]));
    expect(rows.map((r) => [r.state, r.note])).toEqual([['vscode', 'not attachable yet'], ['vscode', 'running in another terminal; it opens here once it ends there']]);
    expect(resolveTarget('s1', deps([], [session({ agentsId: null })]))).toEqual({ error: 'not attachable yet', status: 409 });
  });

  it('titles a dispatch with no title and no brief by repo and branch', () => {
    const rows = listRows(deps([dispatch({ title: null, brief: '' })], [session({})]));
    expect(rows[0]?.title).toBe('x · fix');
  });
});
