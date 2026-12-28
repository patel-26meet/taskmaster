import type { Dispatch, SessionSummary, TicketDetail, TicketEvent, TicketLinks } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { type CheckDeps, preChecks } from '../../src/autopilot/checks';
import type { Exec } from '../../src/dispatch/exec';

const KEY = 'AS-657';
const WS = '/ws';
const SPEC_TEXT = '# Spec\n## Success Criteria\n- one\n- two\n## Notes\n';

const detail = (over: Partial<TicketDetail> = {}): TicketDetail => ({
  key: KEY, type: 'Story', summary: 's', status: 'Analysed', assignee: 'Meet', mine: true, epic: null, subtasks: [],
  description: 'text', descriptionDoc: null, parent: null, url: 'u', ...over,
});
const specEvent = (value: string, at = 1): TicketEvent => ({ at, kind: 'spec', value, sessionId: 's1', cwd: '/ws/Backend/api/.wt/AS-657' });
const dispatch = (over: Partial<Dispatch> = {}): Dispatch => ({
  id: 'd1', repo: 'Backend/api', repoDir: '/ws/Backend/api', worktree: '/ws/Backend/api/.wt/AS-657', branch: 'feat/AS-657-x',
  extraRepos: [], runs: [], status: 'idle', ...over,
}) as Dispatch;
const session = (over: Partial<SessionSummary> = {}): SessionSummary => ({ sessionId: 's1', name: 'plan', alive: false, state: 'done', ...over }) as SessionSummary;

interface Setup { links?: Partial<TicketLinks>; detail?: () => Promise<TicketDetail>; exec?: Exec; bases?: Record<string, string>; sessions?: SessionSummary[]; dispatches?: Dispatch[] }

function deps(s: Setup = {}): CheckDeps & { gitCalls: string[][] } {
  const gitCalls: string[][] = [];
  const exec: Exec = s.exec ?? (async (_f, args) => {
    gitCalls.push(args);
    return args.includes('feat/AS-657-x:docs/spec.md') ? { stdout: SPEC_TEXT, stderr: '', code: 0 } : { stdout: '', stderr: 'fatal', code: 128 };
  });
  const dispatches = s.dispatches ?? [dispatch()];
  const sessions = s.sessions ?? [session()];
  const bases = s.bases ?? { 'Backend/api': 'main' };
  return {
    gitCalls,
    detail: s.detail ?? (async () => detail()),
    links: () => ({ dispatches: dispatches.map((d) => d.id), sessions: sessions.map((x) => x.sessionId), events: [specEvent('/ws/Backend/api/.wt/AS-657/docs/spec.md')], lastRepos: ['Backend/api'], branch: 'feat/AS-657-x', ...s.links }),
    dispatches: { get: (id) => dispatches.find((d) => d.id === id) },
    sessions: { get: (id) => sessions.find((x) => x.sessionId === id) },
    bases: { get: (repo) => bases[repo] ?? null },
    exec, workspaceRoot: WS,
  };
}

const failed = (r: Awaited<ReturnType<typeof preChecks>>) => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe('preChecks', () => {
  it('passes when everything is in order, and reads the spec from the branch by its relative path', async () => {
    const d = deps();
    const r = await preChecks(KEY, d);

    expect(r.title).toBe('s');
    expect(r.checks.map((c) => c.name)).toEqual(['jira', 'spec', 'branch', 'repos', 'live']);
    expect(failed(r)).toEqual([]);
    expect(r).toMatchObject({ ok: true, specPath: 'docs/spec.md', criteria: 2, branch: 'feat/AS-657-x', repos: ['Backend/api'] });
    expect(d.gitCalls[0]).toEqual(['-C', '/ws/Backend/api', 'show', 'feat/AS-657-x:docs/spec.md']);
  });

  it('keeps a relative spec path and takes the newest spec event', async () => {
    const r = await preChecks(KEY, deps({ links: { events: [specEvent('old/spec.md', 1), specEvent('docs/spec.md', 5)] } }));
    expect(r.specPath).toBe('docs/spec.md');
  });

  it('tries each repo and takes the first that has the file', async () => {
    const exec: Exec = async (_f, args) => (args[1] === '/ws/Frontend/app' ? { stdout: SPEC_TEXT, stderr: '', code: 0 } : { stdout: '', stderr: '', code: 128 });
    const r = await preChecks(KEY, deps({ exec, links: { lastRepos: ['Backend/api', 'Frontend/app'] }, bases: { 'Backend/api': 'main', 'Frontend/app': 'main' } }));
    expect(r.ok).toBe(true);
  });

  it.each([
    ['wrong status', { detail: async () => detail({ status: 'To Do' }) }, ['jira']],
    ['an Epic', { detail: async () => detail({ type: 'Epic' }) }, ['jira']],
    ['not mine', { detail: async () => detail({ mine: false }) }, ['jira']],
    ['Jira throws', { detail: async () => { throw new Error('acli down'); } }, ['jira']],
    ['spec not on the branch', { exec: async () => ({ stdout: '', stderr: 'fatal', code: 128 }) }, ['spec']],
    ['spec with no criteria', { exec: async () => ({ stdout: '## Success Criteria\n\n## Notes\n- a', stderr: '', code: 0 }) }, ['spec']],
    ['spec outside the worktrees', { links: { events: [specEvent('/elsewhere/spec.md')] } }, ['spec']],
    ['no spec and no heading', { links: { events: [] } }, ['spec']],
    ['no branch', { links: { branch: null } }, ['spec', 'branch']],
    ['no repos', { links: { lastRepos: [] } }, ['spec', 'repos']],
    ['a repo with no base', { bases: {} }, ['repos']],
    ['a working session', { sessions: [session({ alive: true, state: 'working' })] }, ['live']],
    ['a session waiting on a permission', { sessions: [session({ alive: true, state: 'waiting', waitingFor: 'permission' })] }, ['live']],
    ['a dispatch waiting on a question', { dispatches: [dispatch({ status: 'waiting', runs: [{ sessionId: 's1' }] as never })], sessions: [session({ alive: true, state: 'waiting', waitingFor: 'question' })] }, ['live']],
    ['a running dispatch', { dispatches: [dispatch({ status: 'running' })] }, ['live']],
  ] as [string, Setup, string[]][])('fails on %s', async (_name, setup, names) => {
    const r = await preChecks(KEY, deps(setup));

    expect(failed(r)).toEqual(names);
    expect(r.ok).toBe(false);
    expect(r.checks).toHaveLength(5);
  });

  it('names the Jira error and the repo with no base', async () => {
    const r = await preChecks(KEY, deps({ detail: async () => { throw new Error('acli down'); }, bases: {} }));
    expect(r.checks.find((c) => c.name === 'jira')!.detail).toContain('acli down');
    expect(r.checks.find((c) => c.name === 'repos')!.detail).toContain('Backend/api');
    expect(r.summary).toContain('jira: ');
  });

  it('accepts a ticket with no spec event when the description has the heading', async () => {
    const r = await preChecks(KEY, deps({ links: { events: [] }, detail: async () => detail({ description: 'Intro\nSuccess criteria\n- a' }) }));
    expect(r).toMatchObject({ ok: true, specPath: null });
  });

  it('passes with an alive idle session and with a dispatch waiting in prose', async () => {
    const idle = session({ alive: true, state: 'idle' });
    expect(failed(await preChecks(KEY, deps({ sessions: [idle] })))).toEqual([]);
    const waiting = deps({ dispatches: [dispatch({ status: 'waiting', runs: [{ sessionId: 's1' }] as never })], sessions: [session({ alive: true, state: 'waiting', waitingFor: 'reply' })] });
    expect(failed(await preChecks(KEY, waiting))).toEqual([]);
  });

  it('names the busy session in the live detail', async () => {
    const r = await preChecks(KEY, deps({ sessions: [session({ alive: true, state: 'working', name: 'planner' })] }));
    expect(r.checks.find((c) => c.name === 'live')!.detail).toContain('planner');
  });

  it.each([
    ['an absolute path under a subdirectory cwd', '/ws/Backend/api/.wt/AS-657/sub/docs/spec.md'],
    ['a relative path from a subdirectory cwd', 'docs/spec.md'],
  ])('finds the spec from %s', async (_n, value) => {
    const cwd = '/ws/Backend/api/.wt/AS-657/sub';
    const exec: Exec = async (_f, args) => (args.includes('feat/AS-657-x:sub/docs/spec.md') ? { stdout: SPEC_TEXT, stderr: '', code: 0 } : { stdout: '', stderr: 'fatal', code: 128 });
    const r = await preChecks(KEY, deps({ exec, links: { events: [{ ...specEvent(value), cwd }] } }));
    expect(failed(r)).toEqual([]);
    expect(r.specPath).toBe('sub/docs/spec.md');
  });
});
