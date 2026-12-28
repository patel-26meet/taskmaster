import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Dispatch, DispatchRun, SessionSummary } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerDispatchRoutes } from '../../src/api/dispatch';
import { registerSessionReplyRoute } from '../../src/api/session-reply';
import type { Config } from '../../src/config';
import { RepoBases } from '../../src/dispatch/bases';
import type { Exec } from '../../src/dispatch/exec';
import { RepoGroupStore } from '../../src/dispatch/groups';
import { DispatchStore } from '../../src/dispatch/store';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-dispatch-api-');
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

const BOARD = 'http://localhost:5173';
const config = {
  boardUrl: BOARD, workspaceRoot: '/w',
  dispatch: { settleMs: 0, turnProofTimeoutMs: 120_000, permissionMode: 'plan', useWorktree: false },
} as unknown as Config;

const START = { title: 'Fix it', repo: 'Backend/x', brief: 'do the thing', route: 'auto' };

function summary(over: Partial<SessionSummary> = {}): SessionSummary {
  return { sessionId: 's1', agentsId: 'aaaa1111', cwd: '/w/Backend/x', repo: 'Backend/x', kind: 'background', state: 'idle', waitingFor: null, ...over } as SessionSummary;
}

async function rig() {
  const dir = tempDir();
  const ledger = new Ledger(join(dir, 'ledger'));
  const store = new DispatchStore({ dir: join(dir, 'dispatch'), ledger });
  const clock = { t: 1000 };
  const names = ['Backend/x', 'Backend/y', 'Backend/z', 'a1', 'a2', 'a3', 'a4', 'Frontend/new'];
  const repos = vi.fn(() => names.map((repo) => ({ repo, dir: `/w/${repo}` })));
  const groups = new RepoGroupStore({ dir: join(dir, 'groups'), ledger });
  const bases = new RepoBases({ file: join(dir, 'bases.json'), ledger });
  for (const n of names.filter((n) => n !== 'Frontend/new')) bases.set(n, 'master');
  const git = { remote: 'origin\n', remoteBranches: 'origin/HEAD\norigin/master\norigin/develop\n', local: 'main\nfix\n' };
  const exec = vi.fn<Exec>(async (_file, args) => {
    const sub = args[0] === '-C' ? args.slice(2) : args;
    if (sub[0] === 'check-ref-format') return { stdout: '', stderr: 'bad', code: /[\s~^:?*[\\]|\.\./.test(sub[2] ?? '') ? 1 : 0 };
    if (sub[0] === 'remote') return { stdout: git.remote, stderr: '', code: 0 };
    if (sub[0] === 'branch' && sub[1] === '-r') return { stdout: git.remoteBranches, stderr: '', code: 0 };
    if (sub[0] === 'branch') return { stdout: git.local, stderr: '', code: 0 };
    return { stdout: '', stderr: 'unexpected', code: 1 };
  });
  const dispatcher = {
    start: vi.fn(async (input: { title: string }) => store.create({ ...(input as object), model: null, effort: null, permissionMode: 'plan', useWorktree: false, repoDir: '/w/Backend/x' } as never)),
    reply: vi.fn(async (id: string) => ({ dispatch: store.get(id)!, failed: null as string | null })),
    stop: vi.fn(async (id: string) => store.get(id)!),
  };
  const sessions = new Map<string, SessionSummary>();
  const hooks = new Map<string, { promptAt: number | null; stopAt: number | null }>();
  const bus = new EventEmitter();
  const sessionApi = { get: (id: string) => sessions.get(id), list: () => [...sessions.values()], hookTimes: (id: string) => hooks.get(id), on: bus.on.bind(bus), off: bus.off.bind(bus) };
  const claude = { reply: vi.fn(async (_t: unknown, _text: string) => ({ agentsId: 'aaaa1111', resumedAt: 1 })) };
  const hub = { type: vi.fn(async (_key: string, _target: unknown, _text: string) => undefined) };
  const app = Fastify({ logger: false });
  apps.push(app);
  registerDispatchRoutes(app, { dispatcher: dispatcher as never, store, config, repos, groups, bases, exec, now: () => clock.t });
  registerSessionReplyRoute(app, { sessions: sessionApi as never, claude, hub, dispatches: store, dispatchOf: (id, agentsId) => store.bySession(id, agentsId)?.id ?? null, ledger, config });
  await app.ready();
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method, url, payload: payload as object | undefined, headers });
    return { status: res.statusCode, body: res.body === '' ? null : (JSON.parse(res.body) as any) };
  };
  const made = (over: Partial<Dispatch> = {}): Dispatch => store.update(store.create({ title: 'T', repo: 'Backend/x', brief: 'b', route: 'auto', model: null, effort: null, permissionMode: 'plan', useWorktree: false, repoDir: '/w/Backend/x' }).id, over);
  return { app, dir, ledger, store, clock, repos, groups, bases, exec, git, dispatcher, sessions, hooks, bus, claude, hub, call, made };
}

describe('POST /api/dispatch', () => {
  it('starts a dispatch with the config defaults and answers 201', async () => {
    const r = await rig();
    const res = await r.call('POST', '/api/dispatch', { ...START, title: '  Fix it  ', brief: ' do the thing ' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ title: 'Fix it', repo: 'Backend/x', brief: 'do the thing', status: 'starting' });
    expect(r.dispatcher.start).toHaveBeenCalledWith({
      title: 'Fix it', repo: 'Backend/x', brief: 'do the thing', route: 'auto', model: null, effort: null, permissionMode: 'plan', useWorktree: false,
      branch: 'feat/fix-it', extraRepos: [], reuseBranch: false,
    });
  });

  it('answers 201 with a failed dispatch when the start failed', async () => {
    const r = await rig();
    r.dispatcher.start.mockImplementationOnce(async (input) => {
      const d = r.store.create({ ...(input as object), model: null, effort: null, permissionMode: 'plan', useWorktree: false, repoDir: '/w/Backend/x' } as never);
      return r.store.update(d.id, { status: 'failed', error: 'Workspace not trusted: /w/Backend/x' });
    });
    const res = await r.call('POST', '/api/dispatch', START);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: 'failed', error: 'Workspace not trusted: /w/Backend/x' });
  });

  const bad: [string, Record<string, unknown>][] = [
    ['unknown repo', { repo: 'Backend/nope' }],
    ['no repo', { repo: undefined }],
    ['a title that starts with a dash', { title: '-p' }],
    ['a model that starts with a dash', { model: '--dangerously-skip-permissions' }],
    ['a title that is not a string', { title: 5 }],
    ['long title', { title: 'x'.repeat(81) }],
    ['brief that is not text', { brief: 5 }],
    ['long brief', { brief: 'x'.repeat(20_001) }],
    ['parent-dir repo', { repo: '../x' }],
    ['absolute repo', { repo: '/etc' }],
    ['bad route', { route: 'both' }],
    ['bad permission mode', { permissionMode: 'yolo' }],
    ['bad effort', { effort: 'extreme' }],
    ['bad model', { model: 'has space' }],
    ['long model', { model: 'm'.repeat(65) }],
    ['non-boolean worktree', { useWorktree: 'yes' }],
  ];
  it.each(bad)('rejects %s with 400 and does not start', async (_name, over) => {
    const r = await rig();
    const res = await r.call('POST', '/api/dispatch', { ...START, ...over });
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(r.dispatcher.start).not.toHaveBeenCalled();
  });

  it('accepts a blank brief and starts with it empty', async () => {
    const r = await rig();
    const res = await r.call('POST', '/api/dispatch', { ...START, brief: ' \n ' });
    expect(res.status).toBe(201);
    expect(r.dispatcher.start).toHaveBeenCalledWith(expect.objectContaining({ brief: '' }));
  });

  it('accepts a model, an effort and the longest title and brief', async () => {
    const r = await rig();
    const res = await r.call('POST', '/api/dispatch', { ...START, title: 'x'.repeat(80), brief: 'y'.repeat(20_000), model: 'claude-opus-5[1m]', effort: 'xhigh', permissionMode: 'auto', useWorktree: true });
    expect(res.status).toBe(201);
    expect(r.dispatcher.start).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-opus-5[1m]', effort: 'xhigh', permissionMode: 'auto', useWorktree: true }));
  });

  it.each([['blank', '   '], ['missing', undefined], ['null', null]])('AUTO-TITLE: a %s title starts with title null', async (_name, title) => {
    const r = await rig();
    const res = await r.call('POST', '/api/dispatch', { ...START, title });
    expect(res.status).toBe(201);
    expect(r.dispatcher.start).toHaveBeenCalledWith(expect.objectContaining({ title: null }));
  });

  it('AUTO-TITLE: the cursor route also takes a blank title', async () => {
    const r = await rig();
    expect((await r.call('POST', '/api/dispatch', { ...START, title: '', route: 'cursor' })).status).toBe(201);
    expect(r.dispatcher.start).toHaveBeenCalledWith(expect.objectContaining({ title: null, route: 'cursor' }));
  });

  it('rejects a body that is not an object', async () => {
    const r = await rig();
    expect((await r.call('POST', '/api/dispatch', [1])).status).toBe(400);
    expect(r.dispatcher.start).not.toHaveBeenCalled();
  });
});

describe('Origin check', () => {
  it.each([
    ['POST', '/api/dispatch', START],
    ['GET', '/api/dispatch', undefined],
    ['GET', '/api/dispatch/repos', undefined],
    ['GET', '/api/dispatch/repos/Backend/x/branches', undefined],
    ['PUT', '/api/dispatch/bases/Backend/x', { branch: 'master' }],
    ['GET', '/api/dispatch/groups', undefined],
    ['POST', '/api/dispatch/groups', { name: 'g', repos: ['Backend/x'] }],
    ['DELETE', '/api/dispatch/groups/g', undefined],
    ['GET', '/api/dispatch/x', undefined],
    ['POST', '/api/dispatch/x/reply', { text: 'hi' }],
    ['POST', '/api/dispatch/x/stop', undefined],
    ['GET', '/api/dispatch/x/runs/1/rows', undefined],
    ['POST', '/api/sessions/s1/reply', { text: 'hi' }],
  ] as const)('%s %s with a foreign Origin is 403 before any other check', async (method, url, body) => {
    const r = await rig();
    for (const origin of ['http://evil.example', 'http://localhost:4242', 'null']) {
      const res = await r.call(method, url, body === undefined ? undefined : { ...(body as object), repo: 'nope', text: '' }, { origin });
      expect(res.status).toBe(403);
    }
    expect(r.dispatcher.start).not.toHaveBeenCalled();
    expect(r.dispatcher.reply).not.toHaveBeenCalled();
    expect(r.dispatcher.stop).not.toHaveBeenCalled();
    expect(r.claude.reply).not.toHaveBeenCalled();
  });

  it.each(['http://localhost:5174', 'http://127.0.0.1:5173'])('refuses the look-alike origin %s even with a malformed body', async (origin) => {
    const r = await rig();
    for (const url of ['/api/dispatch', '/api/dispatch/x/reply', '/api/sessions/s1/reply']) {
      const res = await r.app.inject({ method: 'POST', url, payload: '{not json', headers: { origin, 'content-type': 'application/json' } });
      expect(res.statusCode).toBe(403);
    }
  });

  it('allows no Origin and the board Origin', async () => {
    const r = await rig();
    expect((await r.call('GET', '/api/dispatch')).status).toBe(200);
    expect((await r.call('GET', '/api/dispatch', undefined, { origin: BOARD })).status).toBe(200);
    expect((await r.call('POST', '/api/dispatch', START, { origin: BOARD })).status).toBe(201);
  });
});

describe('reads', () => {
  it('lists dispatches and gets one, 404 for an unknown id', async () => {
    const r = await rig();
    const d = r.made();
    expect((await r.call('GET', '/api/dispatch')).body).toMatchObject([{ id: d.id }]);
    expect((await r.call('GET', `/api/dispatch/${d.id}`)).body).toMatchObject({ id: d.id });
    const missing = await r.call('GET', '/api/dispatch/nope');
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'not found' });
  });

  it('lists the repos and caches them for 30 s', async () => {
    const r = await rig();
    const body = (await r.call('GET', '/api/dispatch/repos')).body as { repo: string; dir: string; base: string | null }[];
    expect(body).toHaveLength(8);
    expect(body[0]).toEqual({ repo: 'Backend/x', dir: '/w/Backend/x', base: 'master' });
    expect(body.at(-1)).toEqual({ repo: 'Frontend/new', dir: '/w/Frontend/new', base: null });
    r.clock.t += 29_999;
    await r.call('GET', '/api/dispatch/repos');
    expect(r.repos).toHaveBeenCalledTimes(1);
    r.clock.t += 1;
    await r.call('GET', '/api/dispatch/repos');
    expect(r.repos).toHaveBeenCalledTimes(2);
  });
});

describe('reply and stop', () => {
  it('replies with 202 and the dispatch, passing the options', async () => {
    const r = await rig();
    const d = r.made();
    const res = await r.call('POST', `/api/dispatch/${d.id}/reply`, { text: ' go on ', engine: 'cursor', interrupt: true, source: 'inbox' });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ id: d.id });
    expect(r.dispatcher.reply).toHaveBeenCalledWith(d.id, 'go on', { engine: 'cursor', interrupt: true, source: 'inbox' });
  });

  it('I1: answers 502 with the error when an entry this call sent failed', async () => {
    const r = await rig();
    const d = r.made();
    r.dispatcher.reply.mockImplementationOnce(async (id: string) => ({ dispatch: r.store.get(id)!, failed: 'could not stop' }));
    const res = await r.call('POST', `/api/dispatch/${d.id}/reply`, { text: 'hi' });
    expect(res).toEqual({ status: 502, body: { error: 'could not stop' } });
  });

  it('defaults the source to reply', async () => {
    const r = await rig();
    const d = r.made();
    await r.call('POST', `/api/dispatch/${d.id}/reply`, { text: 'hi' });
    expect(r.dispatcher.reply).toHaveBeenCalledWith(d.id, 'hi', { engine: undefined, interrupt: false, source: 'reply' });
  });

  it.each([
    ['blank text', { text: '  ' }],
    ['long text', { text: 'x'.repeat(20_001) }],
    ['no text', {}],
    ['bad engine', { text: 'hi', engine: 'gpt' }],
    ['bad source', { text: 'hi', source: 'other' }],
    ['bad interrupt', { text: 'hi', interrupt: 'yes' }],
  ])('rejects a reply with %s: 400', async (_name, body) => {
    const r = await rig();
    const d = r.made();
    expect((await r.call('POST', `/api/dispatch/${d.id}/reply`, body)).status).toBe(400);
    expect(r.dispatcher.reply).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown dispatch on reply and stop', async () => {
    const r = await rig();
    expect((await r.call('POST', '/api/dispatch/nope/reply', { text: 'hi' })).status).toBe(404);
    expect((await r.call('POST', '/api/dispatch/nope/stop')).status).toBe(404);
  });

  it('stops with 200 and the dispatch', async () => {
    const r = await rig();
    const d = r.made();
    const res = await r.call('POST', `/api/dispatch/${d.id}/stop`);
    expect(res.status).toBe(200);
    expect(r.dispatcher.stop).toHaveBeenCalledWith(d.id);
  });
});

describe('GET /api/dispatch/:id/runs/:n/rows', () => {
  const run = (over: Partial<DispatchRun>): DispatchRun => ({
    n: 1, engine: 'cursor', startedAt: 5000, endedAt: null, sessionId: null, agentsId: null, chatId: null, pid: 7, logFile: null, outcome: null, reason: null, ...over,
  });

  it('reads the rows of a cursor run from its log, stamping rows with no time', async () => {
    const r = await rig();
    const file = join(r.dir, 'run-1.jsonl');
    writeFileSync(file, '{"type":"assistant","message":{"content":[{"text":"hello"}]},"timestamp_ms":9}\n{"type":"assistant","message":{"content":[{"text":"later"}]}}\n');
    const d = r.made({ runs: [run({ logFile: file })] });
    const res = await r.call('GET', `/api/dispatch/${d.id}/runs/1/rows`);
    expect(res.status).toBe(200);
    expect(res.body.map((row: { text: string; at: number }) => [row.text, row.at])).toEqual([['hello', 9], ['later', 5000]]);
  });

  it('is empty when the log is missing', async () => {
    const r = await rig();
    const d = r.made({ runs: [run({ logFile: join(r.dir, 'none.jsonl') })] });
    expect((await r.call('GET', `/api/dispatch/${d.id}/runs/1/rows`)).body).toEqual([]);
  });

  it('is 404 for a claude run, an unknown run, a bad n and an unknown dispatch', async () => {
    const r = await rig();
    const d = r.made({ runs: [run({ engine: 'claude', sessionId: 's1' })] });
    for (const url of [`/api/dispatch/${d.id}/runs/1/rows`, `/api/dispatch/${d.id}/runs/2/rows`, `/api/dispatch/${d.id}/runs/x/rows`, '/api/dispatch/nope/runs/1/rows']) {
      expect((await r.call('GET', url)).status).toBe(404);
    }
  });
});

describe('POST /api/sessions/:id/reply', () => {
  it('card reply to a live background session is typed, not resumed', async () => {
    const r = await rig();
    r.sessions.set('s1', summary({ alive: true }));
    const res = await r.call('POST', '/api/sessions/s1/reply', { text: ' yes ' });
    expect(res.status).toBe(202);
    expect(r.hub.type).toHaveBeenCalledWith('s1', { kind: 'claude', agentsId: 'aaaa1111', cwd: '/w/Backend/x' }, 'yes');
    expect(r.claude.reply).not.toHaveBeenCalled();
    expect(r.ledger.query({ event: 'session.replied' }).map((row) => row.payload)).toEqual([expect.objectContaining({ session: 's1', text: 'yes', outcome: 'sent' })]);
  });

  it('a card for the old session id after /clear types into the live one', async () => {
    const r = await rig();
    r.sessions.set('s1', summary({ alive: false }));
    r.sessions.set('s2', summary({ sessionId: 's2', alive: true, cwd: '/w/Backend/x/new' }));
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'yes' })).status).toBe(202);
    expect(r.hub.type).toHaveBeenCalledWith('s2', { kind: 'claude', agentsId: 'aaaa1111', cwd: '/w/Backend/x/new' }, 'yes');
    expect(r.claude.reply).not.toHaveBeenCalled();
  });

  it('answers 502 when typing fails', async () => {
    const r = await rig();
    r.sessions.set('s1', summary({ alive: true }));
    r.hub.type.mockRejectedValueOnce(new Error('no pty'));
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'yes' })).status).toBe(502);
  });

  it('replies to a background session through the runner and ledgers it: 202', async () => {
    const r = await rig();
    r.sessions.set('s1', summary());
    const res = await r.call('POST', '/api/sessions/s1/reply', { text: ' yes ' });
    expect(res.status).toBe(202);
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(r.claude.reply).toHaveBeenCalledWith({ agentsId: 'aaaa1111', sessionId: 's1', cwd: '/w/Backend/x' }, 'yes');
    expect(r.ledger.query({ event: 'session.replied' }).map((row) => row.payload)).toEqual([expect.objectContaining({ session: 's1', text: 'yes', outcome: 'sent' })]);
  });

  it('a session waiting for a reply is ready', async () => {
    const r = await rig();
    r.sessions.set('s1', summary({ state: 'waiting', waitingFor: 'reply' }));
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'yes' })).status).toBe(202);
  });

  it('a session blocked on a prose question is ready', async () => {
    const r = await rig();
    r.sessions.set('s1', summary({ state: 'waiting', waitingFor: 'reply', askLine: 'Which one?' }));
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'yes' })).status).toBe(202);
  });

  it('ledgers the failure and answers 502 when the runner fails', async () => {
    const r = await rig();
    r.sessions.set('s1', summary());
    r.claude.reply.mockRejectedValueOnce(new Error('could not stop'));
    const res = await r.call('POST', '/api/sessions/s1/reply', { text: 'yes' });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'could not stop' });
    expect(r.ledger.query({ event: 'session.replied' })[0]?.payload).toMatchObject({ outcome: 'could not stop' });
  });

  it.each([
    ['unknown', undefined, 404],
    ['interactive', { kind: 'interactive' as const }, 400],
    ['background without an agents id', { agentsId: null }, 400],
    ['working', { state: 'working' as const }, 409],
    ['waiting for a permission', { state: 'waiting' as const, waitingFor: 'permission' as const }, 409],
  ])('%s session: %i and no reply', async (_name, over, status) => {
    const r = await rig();
    if (over !== undefined) r.sessions.set('s1', summary(over));
    const res = await r.call('POST', '/api/sessions/s1/reply', { text: 'yes' });
    expect(res.status).toBe(status);
    expect(r.claude.reply).not.toHaveBeenCalled();
  });

  it('answers 409 while a reply to the same session is running, and frees it afterwards', async () => {
    const r = await rig();
    r.sessions.set('s1', summary());
    let release: () => void = () => undefined;
    r.claude.reply.mockImplementationOnce(() => new Promise((done) => { release = () => done({ agentsId: 'aaaa1111', resumedAt: 1 }); }));
    const first = r.call('POST', '/api/sessions/s1/reply', { text: 'one' });
    await vi.waitFor(() => expect(r.claude.reply).toHaveBeenCalledTimes(1));
    const second = await r.call('POST', '/api/sessions/s1/reply', { text: 'two' });
    expect(second).toEqual({ status: 409, body: { error: 'reply in progress' } });
    release();
    expect((await first).status).toBe(202);
    r.hooks.set('s1', { promptAt: 1, stopAt: null });
    r.bus.emit('session');
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'three' })).status).toBe(202);
    expect(r.claude.reply).toHaveBeenCalledTimes(2);
  });

  it('holds the session after a sent reply until a prompt hook at or after resumedAt', async () => {
    const r = await rig();
    r.sessions.set('s1', summary());
    r.claude.reply.mockResolvedValueOnce({ agentsId: 'aaaa1111', resumedAt: 500 });
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'one' })).status).toBe(202);
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'two' })).body).toEqual({ error: 'reply in progress' });
    r.hooks.set('s1', { promptAt: 499, stopAt: null });
    r.bus.emit('session');
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'two' })).status).toBe(409);
    r.hooks.set('s1', { promptAt: 500, stopAt: null });
    r.bus.emit('session');
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'two' })).status).toBe(202);
  });

  it('releases at once when the hook arrived before the reply returned', async () => {
    const r = await rig();
    r.sessions.set('s1', summary());
    r.hooks.set('s1', { promptAt: 900, stopAt: null });
    r.claude.reply.mockResolvedValueOnce({ agentsId: 'aaaa1111', resumedAt: 500 });
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'one' })).status).toBe(202);
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'two' })).status).toBe(202);
  });

  it('releases a Stop hook at or after resumedAt too', async () => {
    const r = await rig();
    r.sessions.set('s1', summary());
    r.claude.reply.mockResolvedValueOnce({ agentsId: 'aaaa1111', resumedAt: 500 });
    await r.call('POST', '/api/sessions/s1/reply', { text: 'one' });
    r.hooks.set('s1', { promptAt: null, stopAt: 900 });
    r.bus.emit('session');
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'two' })).status).toBe(202);
  });

  it('releases after 30 s with no hook', async () => {
    const r = await rig();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      r.sessions.set('s1', summary());
      await r.call('POST', '/api/sessions/s1/reply', { text: 'one' });
      vi.advanceTimersByTime(29_000);
      expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'two' })).status).toBe(409);
      vi.advanceTimersByTime(2000);
      expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'two' })).status).toBe(202);
    } finally {
      vi.useRealTimers();
    }
  });

  it('frees the session when the runner fails', async () => {
    const r = await rig();
    r.sessions.set('s1', summary());
    r.claude.reply.mockRejectedValueOnce(new Error('boom'));
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'one' })).status).toBe(502);
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'two' })).status).toBe(202);
  });

  it('a working session says so', async () => {
    const r = await rig();
    r.sessions.set('s1', summary({ state: 'working' }));
    expect((await r.call('POST', '/api/sessions/s1/reply', { text: 'yes' })).body).toEqual({ error: 'session is working' });
  });

  it('a dispatched session is 409 and points at the dispatch route', async () => {
    const r = await rig();
    r.sessions.set('s1', summary());
    r.made({ runs: [{ n: 1, engine: 'claude', startedAt: 1, endedAt: null, sessionId: 's1', agentsId: 'aaaa1111', chatId: null, pid: null, logFile: null, outcome: null, reason: null }] });
    const res = await r.call('POST', '/api/sessions/s1/reply', { text: 'yes' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: 'reply through /api/dispatch/:id/reply' });
    expect(r.claude.reply).not.toHaveBeenCalled();
  });

  it('M9: a session a dispatch owns by its agents id is 409, even before the run has a session id', async () => {
    const r = await rig();
    r.sessions.set('s1', summary());
    r.made({ runs: [{ n: 1, engine: 'claude', startedAt: 1, endedAt: null, sessionId: null, agentsId: 'aaaa1111', chatId: null, pid: null, logFile: null, outcome: null, reason: null }] });
    const res = await r.call('POST', '/api/sessions/s1/reply', { text: 'yes' });
    expect(res.status).toBe(409);
    expect(r.claude.reply).not.toHaveBeenCalled();
  });

  it.each([['blank', { text: ' ' }], ['long', { text: 'x'.repeat(20_001) }], ['missing', {}]])('rejects %s text: 400', async (_name, body) => {
    const r = await rig();
    r.sessions.set('s1', summary());
    expect((await r.call('POST', '/api/sessions/s1/reply', body)).status).toBe(400);
    expect(r.claude.reply).not.toHaveBeenCalled();
  });
});

describe('start: branch and extra repos', () => {
  const post = (r: Awaited<ReturnType<typeof rig>>, over: object) => r.call('POST', '/api/dispatch', { ...START, ...over });

  it('derives the branch from the title, else the brief, and stores what the form sent', async () => {
    const r = await rig();
    await post(r, { title: undefined, brief: 'Add the thing\nmore' });
    expect(r.dispatcher.start).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'feat/add-the-thing', reuseBranch: false }));
    await post(r, { branch: 'feat/mine', reuseBranch: true, extraRepos: ['Backend/y'] });
    expect(r.dispatcher.start).toHaveBeenLastCalledWith(expect.objectContaining({ branch: 'feat/mine', reuseBranch: true, extraRepos: ['Backend/y'] }));
    expect(r.exec).toHaveBeenCalledWith('git', ['check-ref-format', '--branch', 'feat/mine'], expect.anything());
  });

  it.each([
    ['an unknown extra repo', { extraRepos: ['nope'] }],
    ['a repeated extra repo', { extraRepos: ['Backend/y', 'Backend/y'] }],
    ['the main repo as an extra', { extraRepos: ['Backend/x'] }],
    ['six extra repos', { extraRepos: ['Backend/y', 'Backend/z', 'a1', 'a2', 'a3', 'a4'] }],
    ['extraRepos that is not a list', { extraRepos: 'Backend/y' }],
    ['a branch git refuses', { branch: 'bad name' }],
    ['a branch starting with a dash', { branch: '-x' }],
    ['a non-string branch', { branch: 3 }],
    ['a non-boolean reuseBranch', { reuseBranch: 'yes' }],
    ['a ticket outside AS-<number>', { ticket: 'AS-12x' }],
    ['a non-string ticket', { ticket: 12 }],
  ])('rejects %s with 400 and does not start', async (_name, over) => {
    const r = await rig();
    const res = await post(r, over);
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(r.dispatcher.start).not.toHaveBeenCalled();
  });

  it('passes a valid ticket to the dispatcher', async () => {
    const r = await rig();
    expect((await post(r, { ticket: 'AS-657' })).status).toBe(201);
    expect(r.dispatcher.start).toHaveBeenLastCalledWith(expect.objectContaining({ ticket: 'AS-657' }));
  });

  it('accepts five extra repos', async () => {
    const r = await rig();
    expect((await post(r, { extraRepos: ['Backend/y', 'Backend/z', 'a1', 'a2', 'a3'] })).status).toBe(201);
  });

  it('blocks the start when the main repo has no prod branch', async () => {
    const r = await rig();
    const res = await post(r, { repo: 'Frontend/new' });
    expect(res).toMatchObject({ status: 400, body: { error: 'no prod branch known for Frontend/new' } });
    expect(r.dispatcher.start).not.toHaveBeenCalled();
  });

  it('blocks the start when a picked repo has no prod branch', async () => {
    const r = await rig();
    const res = await post(r, { extraRepos: ['Frontend/new'] });
    expect(res).toMatchObject({ status: 400, body: { error: 'no prod branch known for Frontend/new' } });
    expect(r.dispatcher.start).not.toHaveBeenCalled();
  });
});

describe('repos, branches and bases', () => {
  it('GET repos carries each repo base, or null', async () => {
    const r = await rig();
    const res = await r.call('GET', '/api/dispatch/repos');
    expect(res.body).toContainEqual({ repo: 'Backend/x', dir: '/w/Backend/x', base: 'master' });
    expect(res.body).toContainEqual({ repo: 'Frontend/new', dir: '/w/Frontend/new', base: null });
  });

  it('lists origin branches without the prefix and HEAD, or local ones when the repo has no origin', async () => {
    const r = await rig();
    expect((await r.call('GET', '/api/dispatch/repos/Backend/x/branches')).body).toEqual(['master', 'develop']);
    expect(r.exec).toHaveBeenCalledWith('git', ['-C', '/w/Backend/x', 'branch', '-r', '--format=%(refname:short)'], expect.anything());
    r.git.remote = '';
    expect((await r.call('GET', '/api/dispatch/repos/Backend/x/branches')).body).toEqual(['main', 'fix']);
    expect((await r.call('GET', '/api/dispatch/repos/nope/branches')).status).toBe(404);
  });

  it('PUT a base accepts only a branch of that repo, saves it and answers 204', async () => {
    const r = await rig();
    expect((await r.call('PUT', '/api/dispatch/bases/Frontend/new', { branch: 'develop' })).status).toBe(204);
    expect(r.bases.get('Frontend/new')).toBe('develop');
    expect((await r.call('PUT', '/api/dispatch/bases/Frontend/new', { branch: 'nope' })).status).toBe(400);
    expect((await r.call('PUT', '/api/dispatch/bases/Frontend/new', {})).status).toBe(400);
    expect((await r.call('PUT', '/api/dispatch/bases/unknown', { branch: 'develop' })).status).toBe(404);
    expect(r.bases.get('Frontend/new')).toBe('develop');
  });
});

describe('groups routes', () => {
  it('lists, creates, replaces and deletes', async () => {
    const r = await rig();
    expect((await r.call('GET', '/api/dispatch/groups')).body).toEqual([]);
    const made = await r.call('POST', '/api/dispatch/groups', { name: 'Fe Be', repos: ['Backend/x', 'Backend/y'] });
    expect(made).toMatchObject({ status: 201, body: { slug: 'fe-be', repos: ['Backend/x', 'Backend/y'] } });
    expect((await r.call('POST', '/api/dispatch/groups', { name: 'fe be', repos: ['Backend/z'] })).status).toBe(201);
    expect((await r.call('GET', '/api/dispatch/groups')).body).toEqual([{ slug: 'fe-be', name: 'fe be', repos: ['Backend/z'] }]);
    expect((await r.call('DELETE', '/api/dispatch/groups/fe-be')).status).toBe(204);
    expect((await r.call('DELETE', '/api/dispatch/groups/fe-be')).status).toBe(404);
  });

  it.each([
    ['an unknown repo', { name: 'g', repos: ['nope'] }],
    ['no repos', { name: 'g', repos: [] }],
    ['a repeated repo', { name: 'g', repos: ['a1', 'a1'] }],
    ['no name', { repos: ['a1'] }],
    ['a name too long', { name: 'x'.repeat(41), repos: ['a1'] }],
  ])('POST with %s is 400 with an error', async (_n, body) => {
    const r = await rig();
    const res = await r.call('POST', '/api/dispatch/groups', body);
    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    expect(r.groups.list()).toEqual([]);
  });
});

describe('POST /api/dispatch/suggest', () => {
  type Suggest = (request: { title?: string; brief?: string; ticket?: string }) => Promise<{ picks: string[]; ranked: [] }>;
  async function suggestRig(suggest?: Suggest) {
    const app = Fastify({ logger: false });
    apps.push(app);
    registerDispatchRoutes(app, { dispatcher: {} as never, store: {} as never, config, groups: {} as never, bases: {} as never, exec: vi.fn<Exec>(), repos: () => [], suggest });
    await app.ready();
    return async (payload: unknown, headers: Record<string, string> = {}) => {
      const res = await app.inject({ method: 'POST', url: '/api/dispatch/suggest', payload: payload as object, headers });
      return { status: res.statusCode, body: JSON.parse(res.body) as unknown };
    };
  }
  const picksX = (): ReturnType<typeof vi.fn<Suggest>> => vi.fn<Suggest>(async () => ({ picks: ['Backend/x'], ranked: [] }));

  it('passes the title, brief and ticket on and answers with the picks', async () => {
    const suggest = picksX();
    const post = await suggestRig(suggest);
    expect(await post({ title: 'AS-7 fix', brief: 'do it', ticket: 'AS-7' })).toEqual({ status: 200, body: { picks: ['Backend/x'], ranked: [] } });
    expect(suggest).toHaveBeenCalledWith({ title: 'AS-7 fix', brief: 'do it', ticket: 'AS-7' });
  });

  it('answers with no picks for an empty form, and when nothing can suggest', async () => {
    const suggest = picksX();
    expect(await (await suggestRig(suggest))({ title: ' ', brief: '' })).toEqual({ status: 200, body: { picks: [], ranked: [] } });
    expect(suggest).not.toHaveBeenCalled();
    expect(await (await suggestRig())({ brief: 'do it' })).toEqual({ status: 200, body: { picks: [], ranked: [] } });
  });

  it('rejects a brief that is not text, a malformed ticket and another origin', async () => {
    const post = await suggestRig(picksX());
    expect((await post({ brief: 5 })).status).toBe(400);
    expect((await post({ brief: 'x', ticket: 'nope' })).status).toBe(400);
    expect((await post({ brief: 'x' }, { origin: 'http://evil.example' })).status).toBe(403);
  });
});
