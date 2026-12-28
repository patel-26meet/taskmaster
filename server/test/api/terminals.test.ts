import { existsSync, readFileSync } from 'node:fs';
import type { Dispatch, SessionSummary } from '@taskmaster/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { registerTerminalRoutes } from '../../src/api/terminals';
import type { Config } from '../../src/config';
import { ClosedTerminals } from '../../src/term/closed';
import { TerminalHub } from '../../src/term/hub';
import type { Pty } from '../../src/term/pty';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-terminals-api-');
const apps: FastifyInstance[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

const NOW = 1_800_000_000_000;
const session = (over: Partial<SessionSummary>): SessionSummary => ({
  sessionId: 's1', agentsId: 'aaaa1111', cwd: '/w/x', repo: 'x', kind: 'background', alive: true, name: 'n', title: 'T', model: null,
  waitingFor: null, ticket: null, updatedAt: NOW, ...over,
} as SessionSummary);
const dispatch: Dispatch = {
  id: 'D1', title: 'Fix', brief: 'b', repo: 'x', branch: 'fix', ticket: 'AS-1', model: null, updatedAt: NOW,
  runs: [{ n: 1, engine: 'claude', sessionId: 's1', agentsId: 'aaaa1111', endedAt: null }],
} as Dispatch;

class FakePty implements Pty {
  writes: string[] = []; resizes: string[] = []; killed = false;
  private exit: Array<(c: number) => void> = [];
  onData(): void { /* none */ }
  onExit(cb: (c: number) => void): void { this.exit.push(cb); }
  write(s: string): void { this.writes.push(s); }
  resize(c: number, r: number): void { this.resizes.push(`${c}x${r}`); }
  kill(): void { this.killed = true; }
  end(code: number): void { this.exit.forEach((cb) => cb(code)); }
}

async function rig(
  sessions: SessionSummary[], dispatches: Dispatch[] = [], resume: (id: string) => Promise<Dispatch> = async () => ({ id: 'D9' } as Dispatch),
  stop: (id: string) => Promise<void> = async () => undefined,
  worker?: (sid: string | null, aid: string | null) => { sessionId: string; agentsId: string; cwd: string } | undefined,
) {
  const dataDir = tempDir();
  const closed = new ClosedTerminals({ file: `${dataDir}/terminals-closed.json` });
  const claude = { stop: vi.fn(stop) };
  const dispatcherStop = vi.fn(async (id: string) => { await stop(id); return dispatch; });
  const ptys: FakePty[] = [];
  const sizes: string[] = [];
  const hub = new TerminalHub({ idleMs: 5, spawn: (_file, _args, o) => { const p = new FakePty(); ptys.push(p); sizes.push(`${o.cols}x${o.rows}`); return p; } });
  const app = Fastify();
  apps.push(app);
  registerTerminalRoutes(app, {
    hub, dispatcher: { resume, stop: dispatcherStop }, closed, claude, config: { boardUrl: 'http://localhost:5173', dataDir } as Config, now: () => NOW,
    dispatches: { get: (id) => dispatches.find((d) => d.id === id), list: () => dispatches, bySession: (sid) => dispatches.find((d) => d.runs.some((r) => r.sessionId === sid)) },
    sessions: { get: (id) => sessions.find((s) => s.sessionId === id), list: () => sessions, ...(worker === undefined ? {} : { worker }) },
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as { port: number }).port;
  return { app, ptys, sizes, dataDir, port, closed, claude, dispatcherStop };
}

const open = (port: number, id: string): Promise<{ ws: WebSocket; msgs: unknown[]; closed: Promise<number> }> => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/${id}/ws`);
  const msgs: unknown[] = [];
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
  ws.on('open', () => resolve({ ws, msgs, closed }));
  ws.on('error', reject);
});
const until = async (f: () => boolean): Promise<void> => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); expect(f()).toBe(true); };

describe('terminal routes', () => {
  it('lists dispatches, background sessions, vscode and ended rows', async () => {
    const { app } = await rig([
      session({ sessionId: 's1' }), session({ sessionId: 'bg', agentsId: 'bbbb2222' }),
      session({ sessionId: 'vs', kind: 'interactive', agentsId: null }), session({ sessionId: 'old', alive: false }),
    ], [dispatch]);
    const rows = (await app.inject('/api/terminals')).json() as Array<{ id: string; state: string }>;
    expect(rows.map((r) => [r.id, r.state])).toEqual([['D1', 'live'], ['bg', 'live'], ['vs', 'vscode'], ['old', 'ended']]);
  });

  it('a VS Code session refuses with its reason', async () => {
    const { port } = await rig([session({ sessionId: 'vs', kind: 'interactive', agentsId: null })]);
    const { msgs, closed } = await open(port, 'vs');
    expect(await closed).toBe(4409);
    expect(msgs).toEqual([{ t: 'error', text: 'running in another terminal; it opens here once it ends there' }]);
  });

  it('the size in the url is the size the terminal is spawned at', async () => {
    const { port, sizes } = await rig([session({})]);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/s1/ws?cols=150&rows=45`);
    await until(() => sizes.length === 1);
    expect(sizes).toEqual(['150x45']);
    ws.close();
  });

  it('an unknown id closes with 4404', async () => {
    const { port } = await rig([]);
    expect(await (await open(port, 'nope')).closed).toBe(4404);
  });

  it('a foreign Origin is refused before the upgrade', async () => {
    const { port, ptys } = await rig([session({})]);
    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/s1/ws`, { origin: 'http://evil.example' });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => reject(new Error('upgraded')));
      ws.on('error', () => undefined);
    });
    expect(status).toBe(403);
    expect(ptys).toHaveLength(0);
  });

  it('ws input reaches hub.input, size reaches hub.resize, close leaves', async () => {
    const { port, ptys } = await rig([session({})]);
    const { ws } = await open(port, 's1');
    await until(() => ptys.length === 1);
    ws.send('not json');
    ws.send(JSON.stringify({ t: 'in', d: 'ls\r' }));
    ws.send(JSON.stringify({ t: 'size', cols: 0, rows: 24 }));
    ws.send(JSON.stringify({ t: 'size', cols: 120, rows: 40 }));
    await until(() => ptys[0]!.resizes.includes('120x40'));
    expect(ptys[0]!.writes).toEqual(['ls\r']);
    expect(ptys[0]!.resizes).not.toContain('0x24');
    ws.close();
    await until(() => ptys[0]!.killed);
  });

  it('session ends while open: client gets exit', async () => {
    const { port, ptys } = await rig([session({})]);
    const { msgs } = await open(port, 's1');
    await until(() => ptys.length === 1);
    ptys[0]!.end(0);
    await until(() => msgs.some((m) => (m as { t: string }).t === 'exit'));
    expect(msgs).toContainEqual({ t: 'exit', code: 0 });
  });

  it('image upload saves under data/term-paste and returns the path', async () => {
    const { app, dataDir } = await rig([session({})]);
    const res = await app.inject({ method: 'POST', url: '/api/terminals/s1/image', headers: { 'content-type': 'image/png' }, payload: Buffer.from([1, 2, 3]) });
    expect(res.statusCode).toBe(200);
    const { path } = res.json() as { path: string };
    expect(path.startsWith(`${dataDir}/term-paste/s1/`)).toBe(true);
    expect(path.endsWith('.png')).toBe(true);
    expect(existsSync(path) && [...readFileSync(path)]).toEqual([1, 2, 3]);
  });

  it('refuses a 12 MB body with 413 and text/plain with 415', async () => {
    const { app } = await rig([session({})]);
    const big = await app.inject({ method: 'POST', url: '/api/terminals/s1/image', headers: { 'content-type': 'image/png' }, payload: Buffer.alloc(12 * 1024 * 1024) });
    expect(big.statusCode).toBe(413);
    const text = await app.inject({ method: 'POST', url: '/api/terminals/s1/image', headers: { 'content-type': 'text/plain' }, payload: 'hi' });
    expect(text.statusCode).toBe(415);
  });
});

describe('POST /api/terminals/:id/open', () => {
  const post = (r: { port: number }, id: string) => fetch(`http://127.0.0.1:${r.port}/api/terminals/${id}/open`, { method: 'POST' });

  it('open on a live session is refused', async () => {
    const resume = vi.fn(async () => ({ id: 'D9' } as Dispatch));
    const r = await rig([session({ alive: true })], [], resume);
    const res = await post(r, 's1');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'still running' });
    expect(resume).not.toHaveBeenCalled();
  });

  it('open resumes with no extra flags and makes a dispatch marked resumedFrom', async () => {
    const resume = vi.fn(async (id: string) => ({ id: 'D9', resumedFrom: id } as Dispatch));
    const r = await rig([session({ alive: false })], [], resume);
    const res = await post(r, 's1');
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ dispatchId: 'D9' });
    expect(resume).toHaveBeenCalledWith('s1');
  });

  it.each([
    ['still running', 409], ['the cursor run 2 of this dispatch is still open; stop it first', 409], ['resume made a copy', 409],
    ['reply to continue in Cursor', 409], ['could not start claude', 502],
  ])('a resume error %j answers %i', async (text, status) => {
    const r = await rig([session({ alive: false })], [], async () => { throw new Error(text); });
    const res = await post(r, 's1');
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: text });
  });

  it('a dispatch whose last run is cursor says to reply, and one with no session id says so', async () => {
    const cursor = { ...dispatch, id: 'D2', runs: [{ n: 1, engine: 'cursor', sessionId: null, agentsId: null, endedAt: null }] } as Dispatch;
    const bare = { ...dispatch, id: 'D3', runs: [{ n: 1, engine: 'claude', sessionId: null, agentsId: 'aaaa1111', endedAt: null }] } as Dispatch;
    const resume = vi.fn(async () => ({ id: 'D9' } as Dispatch));
    const r = await rig([], [cursor, bare], resume);
    const a = await post(r, 'D2');
    expect([a.status, await a.json()]).toEqual([409, { error: 'reply to continue in Cursor' }]);
    expect((await post(r, 'D3')).status).toBe(409);
    expect(resume).not.toHaveBeenCalled();
  });

  it('a session that lives on under the same agents id after /clear is still running', async () => {
    const resume = vi.fn(async () => ({ id: 'D9' } as Dispatch));
    const r = await rig([session({ alive: false }), session({ sessionId: 's2' })], [dispatch], resume);
    expect((await post(r, 'D1')).status).toBe(409);
    expect(resume).not.toHaveBeenCalled();
  });

  it('a dispatch id opens the session its last run names', async () => {
    const resume = vi.fn(async () => ({ id: 'D1' } as Dispatch));
    const r = await rig([session({ alive: false })], [dispatch], resume);
    const res = await post(r, 'D1');
    expect(res.status).toBe(201);
    expect(resume).toHaveBeenCalledWith('s1');
  });

  it('an unknown id is a 404', async () => {
    const r = await rig([]);
    expect((await post(r, 'nope')).status).toBe(404);
  });

  describe('a session retention removed from the store', () => {
    const noWorker = () => undefined;
    const lingering = () => ({ sessionId: 's1', agentsId: 'aaaa1111', cwd: '/w/x' });

    it('resumes through its dispatch when the worker is dead', async () => {
      const resume = vi.fn(async () => ({ id: 'D1' } as Dispatch));
      const r = await rig([], [dispatch], resume, undefined, noWorker);
      expect((await post(r, 'D1')).status).toBe(201);
      expect(resume).toHaveBeenCalledWith('s1');
    });

    it('is still running while the worker lives', async () => {
      const resume = vi.fn(async () => ({ id: 'D1' } as Dispatch));
      const r = await rig([], [dispatch], resume, undefined, lingering);
      const res = await post(r, 'D1');
      expect([res.status, await res.json()]).toEqual([409, { error: 'still running' }]);
      expect(resume).not.toHaveBeenCalled();
    });

    it('is found by its session id too, and an id nobody owns stays 404', async () => {
      const resume = vi.fn(async () => ({ id: 'D1' } as Dispatch));
      const r = await rig([], [dispatch], resume, undefined, noWorker);
      expect((await post(r, 's1')).status).toBe(201);
      expect((await post(r, 'zzz')).status).toBe(404);
    });
  });
});

describe('POST /api/terminals/:id/close', () => {
  const close = (r: { port: number }, id: string) => fetch(`http://127.0.0.1:${r.port}/api/terminals/${id}/close`, { method: 'POST' });
  const ids = async (r: { app: FastifyInstance }) => ((await r.app.inject('/api/terminals')).json() as Array<{ id: string }>).map((x) => x.id);

  it('an ended row closes and disappears from the list', async () => {
    const r = await rig([session({ sessionId: 'old', alive: false })]);
    const res = await close(r, 'old');
    expect([res.status, await res.json()]).toEqual([200, { closed: 'old' }]);
    expect(await ids(r)).toEqual([]);
    expect(r.claude.stop).not.toHaveBeenCalled();
  });

  it('a live dispatch row is stopped through the dispatcher, then closed', async () => {
    const r = await rig([session({})], [dispatch]);
    const res = await close(r, 's1');
    expect([res.status, await res.json()]).toEqual([200, { closed: 'D1' }]);
    expect(r.dispatcherStop).toHaveBeenCalledWith('D1');
    expect(r.closed.has('D1')).toBe(true);
  });

  it('a retired dispatch row whose worker lives is stopped, then closed', async () => {
    const r = await rig([], [dispatch], undefined, undefined, () => ({ sessionId: 's1', agentsId: 'aaaa1111', cwd: '/w/x' }));
    expect(await ids(r)).toEqual(['D1']);
    const res = await close(r, 'D1');
    expect([res.status, await res.json()]).toEqual([200, { closed: 'D1' }]);
    expect(r.dispatcherStop).toHaveBeenCalledWith('D1');
  });

  it('a live stray session is stopped by its agents id', async () => {
    const r = await rig([session({ sessionId: 'bg', agentsId: 'bbbb2222' })]);
    expect((await close(r, 'bg')).status).toBe(200);
    expect(r.claude.stop).toHaveBeenCalledWith('bbbb2222');
    expect(r.dispatcherStop).not.toHaveBeenCalled();
  });

  it('a VS Code row is hidden without being stopped', async () => {
    const r = await rig([session({ sessionId: 'vs', kind: 'interactive', agentsId: null })]);
    const res = await close(r, 'vs');
    expect([res.status, await res.json()]).toEqual([200, { closed: 'vs' }]);
    expect(await ids(r)).toEqual([]);
    expect(r.claude.stop).not.toHaveBeenCalled();
  });

  it('an unknown id has nothing to close and is a 200', async () => {
    const r = await rig([]);
    const res = await close(r, 'nope');
    expect([res.status, await res.json()]).toEqual([200, { closed: 'nope' }]);
  });

  it('a stray session claude no longer knows is closed all the same', async () => {
    const gone = async () => { throw new Error("No job matching 'bbbb2222'. Run 'claude agents' to list running sessions."); };
    const r = await rig([session({ sessionId: 'bg', agentsId: 'bbbb2222' })], [], undefined, gone);
    const res = await close(r, 'bg');
    expect([res.status, await res.json()]).toEqual([200, { closed: 'bg' }]);
    expect(r.closed.has('bg')).toBe(true);
  });

  it('a stop that throws is a 502 and the row stays', async () => {
    const r = await rig([session({})], [dispatch], undefined, async () => { throw new Error('boom'); });
    const res = await close(r, 'D1');
    expect([res.status, await res.json()]).toEqual([502, { error: 'boom' }]);
    expect(await ids(r)).toEqual(['D1']);
  });
});
