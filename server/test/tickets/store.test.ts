import { describe, expect, it } from 'vitest';
import { TicketStore } from '../../src/tickets/store';
import { fakeAcli, issue, json } from './fake';

function storeWith(fail: { on: boolean }) {
  const { exec, calls } = fakeAcli((jql) => {
    if (fail.on) return { stdout: '✗ Error: Jira is down' };
    if (jql.includes('issuetype = Epic') || jql.includes('parent')) return json([]);
    return json([issue('AS-10', 'Task', 'One')]);
  });
  let now = 1000;
  const store = new TicketStore(exec, { now: () => now });
  return { store, calls, tick: (ms: number) => { now += ms; } };
}

describe('TicketStore', () => {
  it('is empty before the first refresh', () => {
    const { store } = storeWith({ on: false });
    expect(store.list('mine')).toEqual({ rows: [], fetchedAt: null, error: null, scope: 'mine' });
  });

  it('holds the rows and the time of the last good refresh, per scope', async () => {
    const { store } = storeWith({ on: false });
    const list = await store.refresh('mine');
    expect(list.rows.map((r) => r.key)).toEqual(['AS-10']);
    expect(list.fetchedAt).toBe(1000);
    expect(store.list('all').rows).toEqual([]);
  });

  it('keeps the rows and the time on a failed refresh and sets the error', async () => {
    const fail = { on: false };
    const { store, tick } = storeWith(fail);
    await store.refresh('mine');
    tick(5000);
    fail.on = true;
    const list = await store.refresh('mine');
    expect(list).toMatchObject({ fetchedAt: 1000, error: 'Jira is down' });
    expect(list.rows).toHaveLength(1);
    fail.on = false;
    expect((await store.refresh('mine')).error).toBeNull();
  });

  it('shares one refresh between callers that arrive together', async () => {
    const { store, calls } = storeWith({ on: false });
    await Promise.all([store.refresh('mine'), store.refresh('mine')]);
    expect(calls.filter((c) => c.jql!.includes('assignee = currentUser() ORDER BY'))).toHaveLength(1);
  });

  it('delegates detail to the reader', async () => {
    const { exec } = fakeAcli((_j, args) => (args[2] === 'view'
      ? json({ key: 'AS-10', fields: { summary: 's', status: { name: 'To Do' }, issuetype: { name: 'Task' }, assignee: null, description: null, parent: null, subtasks: [] } })
      : json([])));
    expect((await new TicketStore(exec).detail('AS-10')).url).toBe('https://your-team.atlassian.net/browse/AS-10');
  });
});
