import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerTicketRoutes } from '../../src/api/tickets';
import { TicketStore } from '../../src/tickets/store';
import { fakeAcli, issue, json } from '../tickets/fake';

async function rig(opts: { fail?: boolean } = {}) {
  const { exec, calls } = fakeAcli((jql, args) => {
    if (opts.fail === true) return { stdout: '✗ Error: Jira is down' };
    if (args[2] === 'view') return json({ key: 'AS-10', fields: { summary: 's', status: { name: 'To Do' }, issuetype: { name: 'Task' }, assignee: null, description: null, parent: null, subtasks: [] } });
    if (jql.includes('issuetype = Epic') || jql.includes('parent')) return json([]);
    return json([issue('AS-10', 'Task', 'One')]);
  });
  let now = 1_000_000;
  const store = new TicketStore(exec, { now: () => now });
  const app = Fastify();
  const links = vi.fn((key: string) => ({ dispatches: ['d1'], sessions: ['s1'], events: [], lastRepos: ['Backend/x'], branch: null, key }));
  registerTicketRoutes(app, { tickets: store, now: () => now, links });
  await app.ready();
  const get = async (url: string, method: 'GET' | 'POST' = 'GET') => {
    const r = await app.inject({ method, url });
    return { status: r.statusCode, body: r.json() };
  };
  return { get, links, calls, advance: (ms: number) => { now += ms; }, store };
}

describe('/api/tickets', () => {
  it('the first read waits for Jira and returns the rows', async () => {
    const r = await rig();
    const res = await r.get('/api/tickets?scope=mine');
    expect(res.status).toBe(200);
    expect(res.body.rows.map((x: { key: string }) => x.key)).toEqual(['AS-10']);
    expect(res.body.scope).toBe('mine');
  });

  it('a fresh list comes from the cache without calling acli', async () => {
    const r = await rig();
    await r.get('/api/tickets?scope=mine');
    const before = r.calls.length;
    r.advance(30_000);
    await r.get('/api/tickets?scope=mine');
    expect(r.calls.length).toBe(before);
  });

  it('an old list is returned at once and refreshed behind', async () => {
    const r = await rig();
    await r.get('/api/tickets?scope=mine');
    const before = r.calls.length;
    r.advance(61_000);
    const res = await r.get('/api/tickets?scope=mine');
    expect(res.body.rows).toHaveLength(1);
    await new Promise((done) => setTimeout(done, 20));
    expect(r.calls.length).toBeGreaterThan(before);
  });

  it('defaults to mine and rejects another scope', async () => {
    const r = await rig();
    expect((await r.get('/api/tickets')).body.scope).toBe('mine');
    expect((await r.get('/api/tickets?scope=everyone')).status).toBe(400);
  });

  it('POST refresh calls acli again and returns the list', async () => {
    const r = await rig();
    await r.get('/api/tickets?scope=mine');
    const before = r.calls.length;
    const res = await r.get('/api/tickets/refresh?scope=all', 'POST');
    expect(res.status).toBe(200);
    expect(res.body.scope).toBe('all');
    expect(r.calls.length).toBeGreaterThan(before);
  });

  it('a Jira failure is a 200 with an empty list and the error line', async () => {
    const r = await rig({ fail: true });
    const res = await r.get('/api/tickets?scope=mine');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rows: [], fetchedAt: null, error: 'Jira is down' });
  });

  it('GET one ticket returns the detail', async () => {
    const r = await rig();
    const res = await r.get('/api/tickets/AS-10');
    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://your-team.atlassian.net/browse/AS-10');
  });

  it('GET one ticket carries its links', async () => {
    const r = await rig();
    const res = await r.get('/api/tickets/AS-10');
    expect(res.body.links).toMatchObject({ dispatches: ['d1'], sessions: ['s1'], events: [], lastRepos: ['Backend/x'] });
    expect(r.links).toHaveBeenCalledWith('AS-10');
  });

  it('answers 400 for a key outside AS-<number>, without calling acli', async () => {
    const r = await rig();
    const res = await r.get('/api/tickets/' + encodeURIComponent('AS-1; rm'));
    expect(res.status).toBe(400);
    expect(r.calls).toHaveLength(0);
  });

  it('when Jira fails on one ticket, still returns the links with an error line', async () => {
    const r = await rig({ fail: true });
    const res = await r.get('/api/tickets/AS-10');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ key: 'AS-10', error: 'Jira is down', summary: '', status: '', subtasks: [], url: 'https://your-team.atlassian.net/browse/AS-10' });
    expect(res.body.links).toMatchObject({ dispatches: ['d1'], sessions: ['s1'] });
  });

  it('a Jira failure fills the row from the cached list when it has the ticket', async () => {
    const r = await rig();
    await r.get('/api/tickets?scope=mine');
    const down = await rig({ fail: true });
    down.store.list('mine').rows.push(...r.store.list('mine').rows);
    const res = await down.get('/api/tickets/AS-10');
    expect(res.body).toMatchObject({ key: 'AS-10', summary: 'One', error: 'Jira is down' });
  });
});
