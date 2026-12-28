import { describe, expect, it } from 'vitest';
import { listTickets, viewTicket } from '../../src/tickets/jira';
import { fakeAcli, issue, json } from './fake';

const MINE = [issue('AS-10', 'Story', 'Ship tickets'), issue('AS-11', 'Bug', 'Fix it', 'In Development'), issue('AS-12', 'Subtask', 'Slice one', 'Analysed')];

function jiraWith(extra: (jql: string) => ReturnType<typeof json> | null = () => null) {
  return fakeAcli((jql) => {
    const own = extra(jql);
    if (own !== null) return own;
    if (jql.includes('issuetype = Epic')) return json([issue('AS-1', 'Epic', 'Tickets epic', 'In Development')]);
    if (jql === 'project = "AS" AND parent = AS-1') return json([issue('AS-10', 'Story', 'Ship tickets')]);
    if (jql.includes('issuetype = Subtask AND parent in')) return json([issue('AS-12', 'Subtask', 'Slice one', 'Analysed')]);
    if (jql === 'project = "AS" AND issuetype = Subtask AND parent = AS-10') return json([issue('AS-12', 'Subtask', 'Slice one', 'Analysed')]);
    if (jql.startsWith('project = "AS" AND issuetype = Subtask AND parent = ')) return json([]);
    if (jql.includes('assignee = currentUser()')) return json(MINE);
    return json([...MINE, issue('AS-20', 'Task', 'Theirs', 'To Do', 'Someone Else')]);
  });
}

describe('listTickets', () => {
  it('fills the epic and the subtasks from the parent lookups', async () => {
    const { exec } = jiraWith();
    const rows = await listTickets(exec, 'mine');
    const story = rows.find((r) => r.key === 'AS-10')!;
    expect(story).toMatchObject({ type: 'Story', status: 'To Do', assignee: 'Meet Maulesh Patel', mine: true, epic: { key: 'AS-1', summary: 'Tickets epic' } });
    expect(story.subtasks).toEqual([{ key: 'AS-12', summary: 'Slice one', status: 'Analysed' }]);
    expect(rows.find((r) => r.key === 'AS-11')).toMatchObject({ epic: null, subtasks: [] });
  });

  it('asks for the signed-in user only in scope mine, and marks mine in scope all', async () => {
    const mine = jiraWith();
    await listTickets(mine.exec, 'mine');
    expect(mine.calls[0]!.jql).toContain('assignee = currentUser()');
    const all = jiraWith();
    const rows = await listTickets(all.exec, 'all');
    expect(all.calls.some((c) => c.jql!.includes('project = "AS"') && !c.jql!.includes('assignee'))).toBe(true);
    expect(rows.find((r) => r.key === 'AS-20')).toMatchObject({ mine: false, assignee: 'Someone Else' });
    expect(rows.find((r) => r.key === 'AS-10')!.mine).toBe(true);
  });

  it('quotes the space key in every query', async () => {
    const { exec, calls } = jiraWith();
    await listTickets(exec, 'all');
    for (const c of calls) expect(c.jql).toContain('project = "AS"');
  });

  it('only reads, never writes', async () => {
    const { exec, calls } = jiraWith();
    await listTickets(exec, 'mine');
    for (const c of calls) expect(c.args.slice(0, 3)).toEqual(['jira', 'workitem', 'search']);
  });

  describe('the assigned order', () => {
    const step = (days: number) => `project = "AS" AND assignee = currentUser() AND (assignee changed to currentUser() after -${days}d OR created >= -${days}d)`;
    const rowsOf = (answers: Record<number, string[] | 'fail'>) =>
      jiraWith((jql) => {
        for (const days of [1, 3, 7, 14, 30, 90]) {
          if (jql !== step(days)) continue;
          const keys = answers[days] ?? [];
          return keys === 'fail' ? { stdout: '✗ Error: boom' } : json(keys.map((k) => issue(k, 'Story', 'x')));
        }
        return null;
      });

    it('runs the six step searches for keys only and gives the smallest step', async () => {
      const { exec, calls } = rowsOf({ 3: ['AS-10'], 7: ['AS-10', 'AS-11'] });
      const rows = await listTickets(exec, 'mine');
      expect(calls.filter((c) => c.jql!.includes('assignee changed')).map((c) => c.jql)).toEqual([1, 3, 7, 14, 30, 90].map(step));
      expect(calls.filter((c) => c.jql!.includes('assignee changed')).every((c) => c.args.includes('key'))).toBe(true);
      expect(rows.find((r) => r.key === 'AS-10')!.assignedWithinDays).toBe(3);
      expect(rows.find((r) => r.key === 'AS-11')!.assignedWithinDays).toBe(7);
      expect(rows.find((r) => r.key === 'AS-12')!.assignedWithinDays).toBeNull();
    });

    it('sorts smaller step first, null last, then the key number descending', async () => {
      const { exec } = rowsOf({ 90: ['AS-10'], 1: ['AS-11'] });
      expect((await listTickets(exec, 'mine')).map((r) => r.key)).toEqual(['AS-11', 'AS-10', 'AS-12']);
    });

    it('gives null to rows that are not mine, in scope all', async () => {
      const { exec } = rowsOf({ 1: ['AS-10', 'AS-20'] });
      const rows = await listTickets(exec, 'all');
      expect(rows.find((r) => r.key === 'AS-20')!.assignedWithinDays).toBeNull();
      expect(rows.find((r) => r.key === 'AS-10')!.assignedWithinDays).toBe(1);
      expect(rows.map((r) => r.key)).toEqual(['AS-10', 'AS-20', 'AS-12', 'AS-11']);
    });

    it('does not fail the list when a step search fails', async () => {
      const { exec } = rowsOf({ 1: 'fail', 7: ['AS-11'] });
      const rows = await listTickets(exec, 'mine');
      expect(rows.find((r) => r.key === 'AS-11')!.assignedWithinDays).toBe(7);
      expect(rows.find((r) => r.key === 'AS-10')!.assignedWithinDays).toBeNull();
    });
  });

  it.each([
    ['a non-zero exit', { stdout: '', stderr: 'boom: not logged in\nmore', code: 1 }, 'boom: not logged in'],
    ['output that is not JSON', { stdout: 'hello there' }, 'hello there'],
    ['an error line with exit 0', { stdout: '✗ Error: failed to parse JQL query: nope.\n' }, 'failed to parse JQL query: nope.'],
  ])('throws on %s with the message line', async (_name, reply, message) => {
    const { exec } = fakeAcli(() => reply);
    await expect(listTickets(exec, 'mine')).rejects.toThrow(new Error(message));
  });
});

describe('the error line', () => {
  it('is found after a warning line on stdout', async () => {
    const { exec } = fakeAcli(() => ({ stdout: 'warning: update available\n✗ Error: bad thing\n' }));
    await expect(listTickets(exec, 'mine')).rejects.toThrow(new Error('bad thing'));
  });

  it('wins over stderr noise on a non-zero exit', async () => {
    const { exec } = fakeAcli(() => ({ stdout: '✗ Error: real cause', stderr: 'debug noise', code: 1 }));
    await expect(listTickets(exec, 'mine')).rejects.toThrow(new Error('real cause'));
  });
});

describe('keys from acli output', () => {
  it('never reach a query unless they look like AS-<number>', async () => {
    const { exec, calls } = fakeAcli((jql) => {
      if (jql.includes('issuetype = Epic')) return json([issue('AS-1; drop', 'Epic', 'Bad')]);
      return json([issue('AS-10', 'Story', 'Ok'), issue('X-2', 'Task', 'Odd')]);
    });
    await listTickets(exec, 'mine');
    expect(calls.some((c) => c.jql!.includes('drop') || c.jql!.includes('X-2'))).toBe(false);
  });
});

describe('viewTicket', () => {
  const view = {
    key: 'AS-10',
    fields: {
      summary: 'Ship tickets', status: { name: 'Analysed' }, issuetype: { name: 'Story' }, assignee: { displayName: 'Meet Maulesh Patel' },
      description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First line' }] }, { type: 'paragraph', content: [{ type: 'text', text: 'Second' }, { type: 'hardBreak' }, { type: 'text', text: 'third' }] }] },
      parent: { key: 'AS-1', fields: { summary: 'Tickets epic', issuetype: { name: 'Epic' } } },
      subtasks: [{ key: 'AS-12', fields: { summary: 'Slice one', status: { name: 'To Do' } } }],
    },
  };

  it('returns the detail with the description as text, the parent, the epic and the url', async () => {
    const { exec, calls } = fakeAcli((_jql, args) => (args[2] === 'view' ? json(view) : json([issue('AS-10', 'Story', 'x')])));
    const detail = await viewTicket(exec, 'AS-10');
    expect(detail).toMatchObject({
      key: 'AS-10', type: 'Story', status: 'Analysed', mine: true, description: 'First line\nSecond\nthird',
      parent: { key: 'AS-1', type: 'Epic' }, epic: { key: 'AS-1', summary: 'Tickets epic' },
      subtasks: [{ key: 'AS-12', summary: 'Slice one', status: 'To Do' }], url: 'https://your-team.atlassian.net/browse/AS-10',
    });
    expect(calls.map((c) => c.args[2]).sort()).toEqual(['search', 'view']);
  });

  it('sends the description document beside its plain text, null when there is none', async () => {
    const doc = { type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'see ' }, { type: 'text', text: 'docs', marks: [{ type: 'link', attrs: { href: 'https://x.test' } }] }, { type: 'text', text: 'run', marks: [{ type: 'code' }] }] }] }] }] };
    const withDoc = fakeAcli((_jql, args) => (args[2] === 'view' ? json({ ...view, fields: { ...view.fields, description: doc } }) : json([])));
    expect(await viewTicket(withDoc.exec, 'AS-10')).toMatchObject({ descriptionDoc: doc, description: 'see docsrun' });
    const without = fakeAcli((_jql, args) => (args[2] === 'view' ? json({ ...view, fields: { ...view.fields, description: null } }) : json([])));
    expect(await viewTicket(without.exec, 'AS-10')).toMatchObject({ descriptionDoc: null, description: '' });
  });

  it('keeps smart links, mentions and emoji in the plain text', async () => {
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'inlineCard', attrs: { url: 'https://x.test/a' } }, { type: 'text', text: ' ' }, { type: 'mention', attrs: { id: 'u1' } }, { type: 'text', text: ' ' }, { type: 'emoji', attrs: { shortName: ':tada:', text: '🎉' } },
    ] }] };
    const { exec } = fakeAcli((_jql, args) => (args[2] === 'view' ? json({ ...view, fields: { ...view.fields, description: doc } }) : json([])));
    expect((await viewTicket(exec, 'AS-10')).description).toBe('https://x.test/a @u1 🎉');
  });

  it('refuses a key outside AS-<number> before running anything', async () => {
    const { exec, calls } = fakeAcli(() => json({}));
    await expect(viewTicket(exec, 'AS-1; rm')).rejects.toThrow('key must look like AS-<number>');
    expect(calls).toHaveLength(0);
  });

  it('throws acli\'s message for a missing ticket', async () => {
    const { exec } = fakeAcli((_j, args) => (args[2] === 'view' ? { stdout: '✗ Error: Issue does not exist or you do not have permission to see it.', code: 1 } : json([])));
    await expect(viewTicket(exec, 'AS-9999')).rejects.toThrow('Issue does not exist or you do not have permission to see it.');
  });
});
