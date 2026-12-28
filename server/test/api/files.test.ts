import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Dispatch, SessionFile, SessionFileText, SessionSummary } from '@taskmaster/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerFileRoutes } from '../../src/api/files';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-files-api-');
const apps: FastifyInstance[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

const call = (name: string, file_path: string, id: string, timestamp: string) =>
  JSON.stringify({ type: 'assistant', timestamp, message: { content: [{ type: 'tool_use', id, name, input: { file_path } }] } });
const session = (over: Partial<SessionSummary>): SessionSummary => ({ sessionId: 's1', agentsId: 'aaaa1111', transcriptPath: null, ...over } as SessionSummary);
const dispatch = { id: 'D1', ticket: null, runs: [{ sessionId: 's1', agentsId: 'aaaa1111' }, { sessionId: null, agentsId: null }] } as unknown as Dispatch;

function rig(sessions: SessionSummary[], dispatches: Dispatch[] = []) {
  const root = tempDir();
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const projects = join(root, 'claude', 'projects');
  for (const dir of [home, workspace, join(projects, 'proj')]) mkdirSync(dir, { recursive: true });
  const app = Fastify();
  apps.push(app);
  registerFileRoutes(app, {
    projectsDir: projects, workspaceRoot: workspace, homeDir: home,
    dispatches: { get: (id) => dispatches.find((d) => d.id === id), bySession: (sid) => dispatches.find((d) => d.runs.some((r) => r.sessionId === sid)), list: () => dispatches },
    sessions: { get: (id) => sessions.find((s) => s.sessionId === id), list: () => sessions },
  });
  const transcript = (sid: string, lines: string[]): string => {
    const path = join(projects, 'proj', `${sid}.jsonl`);
    writeFileSync(path, lines.join('\n'));
    return path;
  };
  return { app, root, home, workspace, projects, transcript };
}

const files = async (app: FastifyInstance, id: string): Promise<SessionFile[]> => (await app.inject(`/api/terminals/${id}/files`)).json();
const read = (app: FastifyInstance, id: string, path: string) => app.inject({ method: 'GET', url: `/api/terminals/${id}/file`, query: { path } });

describe('file routes', () => {
  it('lists by dispatch id and by session id, newest first, with every shown form', async () => {
    const r = rig([session({}), session({ sessionId: 's2', agentsId: 'aaaa1111' })], [dispatch]);
    const inWorkspace = join(r.workspace, 'repo', 'docs', 'plan.md');
    const inHome = join(r.home, '.claude', 'plans', 'p.md');
    const elsewhere = join(r.root, 'other', 'x.md');
    for (const p of [inWorkspace, inHome]) { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, '# hi'); }
    r.transcript('s1', [call('Write', inWorkspace, 'a', '2026-11-12T06:00:00.000Z'), call('Edit', inWorkspace, 'b', '2026-11-12T08:00:00.000Z'), call('Write', elsewhere, 'c', '2026-11-12T07:00:00.000Z')]);
    r.transcript('s2', [call('Write', inHome, 'd', '2026-11-12T09:00:00.000Z')]);
    const byDispatch = await files(r.app, 'D1');
    expect(byDispatch).toEqual([
      { path: inHome, name: 'p.md', shown: '~/.claude/plans/p.md', writes: 1, lastAt: Date.parse('2026-11-12T09:00:00.000Z'), exists: true },
      { path: inWorkspace, name: 'plan.md', shown: 'repo/docs/plan.md', writes: 2, lastAt: Date.parse('2026-11-12T08:00:00.000Z'), exists: true },
      { path: elsewhere, name: 'x.md', shown: elsewhere, writes: 1, lastAt: Date.parse('2026-11-12T07:00:00.000Z'), exists: false },
    ]);
    expect(await files(r.app, 's1')).toEqual(byDispatch);
  });

  it('finds a transcript of a session the store has retired, and ignores a store path outside projects', async () => {
    const r = rig([session({ sessionId: 'gone', agentsId: null, transcriptPath: '/etc/passwd' })]);
    r.transcript('gone', [call('Write', '/x/a.md', 'a', '2026-11-12T06:00:00.000Z')]);
    r.transcript('retired', [call('Write', '/x/b.md', 'b', '2026-11-12T06:00:00.000Z')]);
    expect((await files(r.app, 'gone')).map((f) => f.path)).toEqual(['/x/a.md']);
    expect((await files(r.app, 'retired')).map((f) => f.path)).toEqual(['/x/b.md']);
  });

  it('shares the files of every dispatch of one ticket, and of no other', async () => {
    const of = (id: string, ticket: string | null, sessionId: string) => ({ id, ticket, runs: [{ sessionId, agentsId: null }] } as unknown as Dispatch);
    const r = rig([], [of('PLAN', 'AS-1', 'p1'), of('BUILD', 'AS-1', 'b1'), of('OTHER', 'AS-2', 'o1'), of('LOOSE', null, 'l1')]);
    r.transcript('p1', [call('Write', '/x/spec.md', 'a', '2026-11-12T06:00:00.000Z')]);
    r.transcript('b1', [call('Write', '/x/report.md', 'b', '2026-11-12T07:00:00.000Z')]);
    r.transcript('o1', [call('Write', '/x/other.md', 'c', '2026-11-12T08:00:00.000Z')]);
    r.transcript('l1', [call('Write', '/x/loose.md', 'd', '2026-11-12T09:00:00.000Z')]);
    expect((await files(r.app, 'BUILD')).map((f) => f.path)).toEqual(['/x/report.md', '/x/spec.md']);
    expect((await files(r.app, 'LOOSE')).map((f) => f.path)).toEqual(['/x/loose.md']);
  });

  it('gives [] for an unknown id or an unsafe one', async () => {
    const r = rig([]);
    expect(await files(r.app, 'nope')).toEqual([]);
    expect(await files(r.app, '..%2Fproj%2Fgone')).toEqual([]);
  });

  it('serves a listed file and 404s everything else', async () => {
    const r = rig([session({})]);
    const md = join(r.workspace, 'a.md');
    writeFileSync(md, '# Plan\nbody');
    r.transcript('s1', [call('Write', md, 'a', '2026-11-12T06:00:00.000Z'), call('Write', join(r.workspace, 'gone.md'), 'b', '2026-11-12T06:00:00.000Z')]);
    const ok = await read(r.app, 's1', md);
    expect(ok.statusCode).toBe(200);
    expect(ok.json<SessionFileText>()).toMatchObject({ path: md, text: '# Plan\nbody', truncated: false });
    for (const path of ['/etc/hosts', join(r.workspace, 'x', '..', '..', '..', 'etc', 'hosts'), join(r.workspace, 'gone.md'), '', 'a.md']) {
      const res = await read(r.app, 's1', path);
      expect([res.statusCode, res.json()]).toEqual([404, { error: 'not found' }]);
    }
    expect((await read(r.app, 'other', md)).statusCode).toBe(404);
  });

  it('serves a path that only normalizes to a listed one', async () => {
    const r = rig([session({})]);
    const md = join(r.workspace, 'a.md');
    writeFileSync(md, 'x');
    r.transcript('s1', [call('Write', md, 'a', '2026-11-12T06:00:00.000Z')]);
    expect((await read(r.app, 's1', join(r.workspace, 'sub', '..', 'a.md'))).json<SessionFileText>().path).toBe(md);
  });

  it('cuts a file at 2 MB and says so', async () => {
    const r = rig([session({})]);
    const md = join(r.workspace, 'big.md');
    writeFileSync(md, 'a'.repeat(2 * 1024 * 1024 + 10));
    r.transcript('s1', [call('Write', md, 'a', '2026-11-12T06:00:00.000Z')]);
    const body = (await read(r.app, 's1', md)).json<SessionFileText>();
    expect(body.truncated).toBe(true);
    expect(body.text).toHaveLength(2 * 1024 * 1024);
  });
});
