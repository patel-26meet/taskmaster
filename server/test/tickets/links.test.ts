import type { Dispatch, SessionSummary } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { Ledger } from '../../src/store/ledger';
import { ticketLinks, ticketOfBranch, ticketOfSession } from '../../src/tickets/links';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-links-');

describe('ticketOfBranch', () => {
  it.each([
    ['feature/as-657', 'AS-657'],
    ['AS-657-x', 'AS-657'],
    ['bugfix-AS-657', 'AS-657'],
    ['fix/AS-12-and-AS-13', 'AS-12'],
    ['AS-6570', 'AS-6570'],
    ['CLASS-12', null],
    ['AS-', null],
    ['main', null],
    [null, null],
  ])('%s -> %s', (branch, key) => {
    expect(ticketOfBranch(branch)).toBe(key);
  });

  it('AS-6570 is not AS-657', () => {
    expect(ticketOfBranch('feature/AS-6570')).not.toBe('AS-657');
  });
});

const dispatch = (id: string, ticket: string | null, createdAt: number, repo = 'Backend/x', extra: string[] = [], sessionId: string | null = null, branch: string | null = null, worktree: string | null = branch === null ? null : '/wt'): Dispatch =>
  ({ id, ticket, createdAt, repo, branch, worktree, extraRepos: extra.map((r) => ({ repo: r })), runs: sessionId === null ? [] : [{ sessionId, agentsId: null }] }) as unknown as Dispatch;
const session = (sessionId: string, cwd: string): SessionSummary => ({ sessionId, cwd, agentsId: null }) as SessionSummary;

function rig(dispatches: Dispatch[], sessions: SessionSummary[], branches: Record<string, string | null> = {}) {
  const ledger = new Ledger(tempDir());
  const deps = {
    dispatches: {
      list: () => [...dispatches].sort((a, b) => b.createdAt - a.createdAt),
      bySession: (id: string) => dispatches.find((d) => d.runs.some((r) => r.sessionId === id)),
    },
    sessions: { list: () => sessions },
    ledger,
    branchAt: (cwd: string) => branches[cwd] ?? null,
  };
  return { ledger, deps };
}

describe('ticketOfSession', () => {
  it('prefers the dispatch that owns the session, then the branch', () => {
    const r = rig([dispatch('d1', 'AS-1', 1, 'Backend/x', [], 's1')], [], { '/a': 'feature/AS-2' });
    expect(ticketOfSession(session('s1', '/a'), r.deps)).toBe('AS-1');
    expect(ticketOfSession(session('s2', '/a'), r.deps)).toBe('AS-2');
    expect(ticketOfSession(session('s3', '/none'), r.deps)).toBeNull();
  });
});

describe('ticketLinks', () => {
  it('links dispatches by ticket and sessions by owner or branch, and ignores AS-6570', () => {
    const r = rig(
      [dispatch('d1', 'AS-657', 1, 'Backend/x', ['Frontend/y'], 's1'), dispatch('d2', 'AS-657', 5, 'Backend/z', ['Frontend/y', 'Backend/q']), dispatch('d3', 'AS-9', 9)],
      [session('s1', '/own'), session('s2', '/b'), session('s3', '/c'), session('s4', '/d')],
      { '/b': 'feature/as-657', '/c': 'AS-6570', '/d': 'bugfix-AS-657' },
    );
    const links = ticketLinks('AS-657', r.deps);
    expect(links.dispatches).toEqual(['d2', 'd1']);
    expect(links.sessions.sort()).toEqual(['s1', 's2', 's4']);
    expect(links.lastRepos).toEqual(['Backend/z', 'Frontend/y', 'Backend/q']);
  });

  it('names the branch of the newest dispatch that has one, else a linked session branch', () => {
    const withBranch = rig([dispatch('d1', 'AS-1', 1, 'Backend/x', [], null, 'feat/as-1-old'), dispatch('d2', 'AS-1', 5, 'Backend/x', [], null, 'feat/as-1-new'), dispatch('d3', 'AS-1', 9)], []);
    expect(ticketLinks('AS-1', withBranch.deps).branch).toBe('feat/as-1-new');
    const bySession = rig([dispatch('d1', 'AS-2', 1)], [session('s1', '/a'), session('s2', '/b')], { '/a': 'feature/AS-2-real', '/b': 'main' });
    expect(ticketLinks('AS-2', bySession.deps).branch).toBe('feature/AS-2-real');
    expect(ticketLinks('AS-3', rig([], []).deps).branch).toBeNull();
  });

  it('ignores a dispatch whose worktree was never made, and a branch that does not name the ticket', () => {
    const failed = dispatch('d1', 'AS-4', 5, 'Backend/x', [], null, 'feat/as-4-never', null);
    const plain = dispatch('d2', 'AS-4', 4, 'Backend/x', [], null, 'main', '/repo');
    const older = dispatch('d3', 'AS-4', 1, 'Backend/x', [], null, 'feat/as-4-made');
    expect(ticketLinks('AS-4', rig([failed, plain, older], []).deps).branch).toBe('feat/as-4-made');
    const onlyBad = rig([failed, plain], [session('s1', '/a')], { '/a': 'feature/AS-4-real' });
    expect(ticketLinks('AS-4', onlyBad.deps).branch).toBe('feature/AS-4-real');
    expect(ticketLinks('AS-4', rig([failed, plain], []).deps).branch).toBeNull();
  });

  it('has no repos when no dispatch carries the ticket', () => {
    expect(ticketLinks('AS-1', rig([], []).deps)).toEqual({ dispatches: [], sessions: [], events: [], lastRepos: [], branch: null });
  });

  it('reads the ticket events of the key, newest first', () => {
    const r = rig([], []);
    const row = (kind: string, key: string, value: string, at: number) =>
      r.ledger.append({ at, event: `ticket.${kind}`, sessionId: 'sx', repo: null, agentId: null, agentType: null, cliVersion: null, payload: { key, value, sessionId: 'sx', cwd: '/c' } });
    row('spec', 'AS-657', 'docs/spec.md', 1000);
    row('pr', 'AS-657', 'https://x/pr/1', 2000);
    row('pr', 'AS-9', 'other', 3000);
    expect(ticketLinks('AS-657', r.deps).events).toEqual([
      { at: 2000, kind: 'pr', value: 'https://x/pr/1', sessionId: 'sx', cwd: '/c' },
      { at: 1000, kind: 'spec', value: 'docs/spec.md', sessionId: 'sx', cwd: '/c' },
    ]);
  });

  it('returns evidence and gate rows, a gate with its file and text', () => {
    const r = rig([], []);
    const add = (event: string, at: number, extra: object) =>
      r.ledger.append({ at, event, sessionId: 'sx', repo: null, agentId: null, agentType: null, cliVersion: null, payload: { key: 'AS-657', sessionId: 'sx', cwd: '/c', ...extra } });
    add('ticket.evidence', 1000, { value: 'https://x/a' });
    add('ticket.gate', 2000, { value: 'findings', file: '/c/f.md', text: '- one' });
    expect(ticketLinks('AS-657', r.deps).events).toEqual([
      { at: 2000, kind: 'gate', value: 'findings', sessionId: 'sx', cwd: '/c', file: '/c/f.md', text: '- one' },
      { at: 1000, kind: 'evidence', value: 'https://x/a', sessionId: 'sx', cwd: '/c' },
    ]);
  });
});
