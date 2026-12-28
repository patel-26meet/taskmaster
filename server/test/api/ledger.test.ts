import { openSync } from 'node:fs';
import { join } from 'node:path';
import type { ActivityEvent, LedgerRow } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerLedgerRoutes } from '../../src/api/ledger';
import type { NewLedgerRow } from '../../src/store/ledger';
import { ACTIVITY_KINDS, Ledger, toActivity } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

// The tests of what a request reads count the files that are opened. openSync is wrapped, not replaced, so that everything else reads real files.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

// ---------------------------------------------------------------------------------------------------------------------
// Every test runs the routes over a real Ledger on a temp directory (never the repo's data/). Rows are appended with the
// clock set to the minute each one is to carry, so the order and the time filters can be told apart without waiting.
// ---------------------------------------------------------------------------------------------------------------------

const T0 = Date.UTC(2026, 9, 22, 9, 0, 0);
const MINUTE = 60_000;
const tempDir = useTempDirs('taskmaster-ledger-api-');
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
});

interface Rig {
  ledger: Ledger;
  /** Appends a row as it was written `minute` minutes after T0. */
  at: (minute: number, row: Partial<NewLedgerRow> & { event: string }) => LedgerRow;
  /** Appends a row that carries the time of its event (ruling R28), whenever it is written. */
  event: (minute: number, row: Partial<NewLedgerRow> & { event: string }) => LedgerRow;
  get: (url: string) => Promise<{ status: number; body: unknown; headers: Record<string, unknown> }>;
}

async function rig(): Promise<Rig> {
  const dir = tempDir();
  const ledger = new Ledger(join(dir, 'ledger'));
  const app = Fastify({ logger: false });
  apps.push(app);
  registerLedgerRoutes(app, { ledger });
  await app.ready();
  return {
    ledger,
    at: (minute, row) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0 + minute * MINUTE);
      try {
        return ledger.append({ sessionId: 's1', repo: 'Backend/x', agentId: null, agentType: null, cliVersion: '2.1.308', payload: {}, ...row });
      } finally {
        vi.useRealTimers();
      }
    },
    event: (minute, row) =>
      ledger.append({ sessionId: 's1', repo: 'Backend/x', agentId: null, agentType: null, cliVersion: '2.1.308', payload: {}, ...row, at: T0 + minute * MINUTE }),
    get: async (url) => {
      const response = await app.inject({ method: 'GET', url });
      return { status: response.statusCode, body: response.json<unknown>(), headers: response.headers };
    },
  };
}

// A prompt in the feed is the `prompt` row read from the transcript: the hook row of the same prompt has no line of its own.
const prompt = (text: string): Record<string, unknown> => ({ text, at: T0 });
const tool = (description: string): Record<string, unknown> => ({ tool_name: 'Bash', tool_input: { description } });

// ---------------------------------------------------------------------------------------------------------------------
// GET /api/activity
// ---------------------------------------------------------------------------------------------------------------------

describe('GET /api/activity', () => {
  it('is empty for a ledger with nothing in it', async () => {
    const r = await rig();

    const { status, body, headers } = await r.get('/api/activity');

    expect(status).toBe(200);
    expect(String(headers['content-type'])).toContain('application/json');
    expect(body).toEqual([]);
  });

  it('returns the activity projection of the rows, newest first, and leaves out the rows that do not project', async () => {
    const r = await rig();
    const first = r.at(1, { event: 'prompt', payload: prompt('fix the retry') });
    r.at(2, { event: 'hook.ConfigChange', payload: { source: 'user_settings' } });
    const second = r.at(3, { event: 'hook.PreToolUse', payload: tool('List files') });
    r.at(4, { event: 'hook.PostToolUse', payload: tool('List files') });
    const third = r.at(5, { event: 'spawn', agentType: 'researcher', payload: { type: 'researcher', model: 'sonnet', description: 'Survey retry' } });
    const fourth = r.at(6, { event: 'prompt', payload: { text: 'historic prompt', at: T0 } });

    const { body } = await r.get('/api/activity');

    const expected = [fourth, third, second, first].map((row) => toActivity(row));
    expect(body).toEqual(JSON.parse(JSON.stringify(expected)));
    expect((body as ActivityEvent[]).map((event) => event.kind)).toEqual(['prompt', 'subagent.start', 'tool', 'prompt']);
    expect((body as ActivityEvent[]).map((event) => event.ledgerId)).toEqual([fourth.id, third.id, second.id, first.id]);
    expect((body as ActivityEvent[])[2]).toMatchObject({ summary: 'Running Bash: List files', sessionId: 's1', repo: 'Backend/x', at: T0 + 3 * MINUTE });
  });

  it('cuts to limit, newest first, 200 by default', async () => {
    const r = await rig();
    for (let i = 1; i <= 250; i += 1) r.at(i, { event: 'prompt', payload: prompt(`prompt ${String(i)}`) });

    const defaults = (await r.get('/api/activity')).body as ActivityEvent[];
    const five = (await r.get('/api/activity?limit=5')).body as ActivityEvent[];

    expect(defaults).toHaveLength(200);
    expect(defaults[0].summary).toBe('prompt 250');
    expect(defaults[199].summary).toBe('prompt 51');
    expect(five.map((event) => event.summary)).toEqual(['prompt 250', 'prompt 249', 'prompt 248', 'prompt 247', 'prompt 246']);
  });

  // Ruling R31: a limit that asked the ledger for 4e9 rows would parse every day file.
  it('gives at most 1000 events, and asks the ledger for at most 1000 rows, whatever limit is asked for', async () => {
    const r = await rig();
    for (let i = 1; i <= 1200; i += 1) r.event(i, { event: 'prompt', payload: prompt(`prompt ${String(i)}`) });
    const query = vi.spyOn(r.ledger, 'query');

    const counts: number[] = [];
    for (const limit of ['1000', '1001', '5000', '1000000000', '9007199254740991']) counts.push(((await r.get(`/api/activity?limit=${limit}`)).body as ActivityEvent[]).length);
    const newest = (await r.get('/api/activity?limit=5000')).body as ActivityEvent[];

    expect(counts).toEqual([1000, 1000, 1000, 1000, 1000]);
    expect(newest[0].summary).toBe('prompt 1200');
    expect(newest[999].summary).toBe('prompt 201');
    expect(query.mock.calls.map(([options]) => options?.limit)).toEqual([1000, 1000, 1000, 1000, 1000, 1000]);
  });

  it('keeps a limit within the cap as it is: 999 gives 999, 1000 gives 1000', async () => {
    const r = await rig();
    for (let i = 1; i <= 1100; i += 1) r.event(i, { event: 'prompt', payload: prompt(`prompt ${String(i)}`) });
    const query = vi.spyOn(r.ledger, 'query');

    expect(((await r.get('/api/activity?limit=999')).body as unknown[]).length).toBe(999);
    expect(((await r.get('/api/activity?limit=1000')).body as unknown[]).length).toBe(1000);
    expect(query.mock.calls.map(([options]) => options?.limit)).toEqual([999, 1000]);
  });

  it('takes a limit that is not a positive whole number as the default', async () => {
    const r = await rig();
    for (let i = 1; i <= 210; i += 1) r.at(i, { event: 'prompt', payload: prompt(`prompt ${String(i)}`) });

    for (const bad of ['?limit=0', '?limit=-1', '?limit=abc', '?limit=', '?limit=1.5']) {
      expect(((await r.get(`/api/activity${bad}`)).body as unknown[]).length, bad).toBe(200);
    }
  });

  // Ruling R46: the ledger is asked for the rows that are on the feed, so that the limit counts those and nothing else.
  it('asks the ledger for exactly the limit, of the rows that show on the feed of the repo and the kinds asked for', async () => {
    const r = await rig();
    const query = vi.spyOn(r.ledger, 'query');

    await r.get('/api/activity');
    await r.get('/api/activity?limit=10');
    await r.get('/api/activity?limit=7&repo=Backend%2Fx&kind=tool');
    await r.get('/api/activity?kind=tool&kind=prompt&kind=&kind=stop');

    expect(query.mock.calls.map(([options]) => options)).toEqual([
      { limit: 200, kind: ACTIVITY_KINDS },
      { limit: 10, kind: ACTIVITY_KINDS },
      { limit: 7, kind: ['tool'], repo: 'Backend/x' },
      { limit: 200, kind: ['tool', 'prompt', 'stop'] },
    ]);
  });

  it('still gives limit events when about half of the rows do not show on the feed', async () => {
    const r = await rig();
    for (let i = 1; i <= 60; i += 1) {
      r.at(i, i % 2 === 0 ? { event: 'hook.PostToolUse', payload: tool('x') } : { event: 'prompt', payload: prompt(`prompt ${String(i)}`) });
    }

    const { body } = await r.get('/api/activity?limit=10');

    // the odd minutes from 59 down to 41 are the ten newest rows that show
    expect((body as ActivityEvent[]).map((event) => event.summary)).toEqual(Array.from({ length: 10 }, (_, i) => `prompt ${String(59 - 2 * i)}`));
  });

  it('gives the limit when a thousand rows of the newest file do not show, and reads the older rows for it', async () => {
    const r = await rig();
    for (let i = 1; i <= 30; i += 1) r.at(i, { event: 'prompt', payload: prompt(`prompt ${String(i)}`) });
    for (let i = 31; i <= 1100; i += 1) r.at(i, { event: 'hook.PostToolUse', payload: tool('x') });

    const { body } = await r.get('/api/activity?limit=5');

    expect((body as ActivityEvent[]).map((event) => event.summary)).toEqual(['prompt 30', 'prompt 29', 'prompt 28', 'prompt 27', 'prompt 26']);
  });

  it('filters by repo, and finds the rows of a repo that are older than anything of the others', async () => {
    const r = await rig();
    r.at(1, { event: 'prompt', repo: 'Frontend/app', payload: prompt('older front-end prompt') });
    r.at(2, { event: 'prompt', repo: 'Frontend/app', payload: prompt('newer front-end prompt') });
    for (let i = 3; i <= 60; i += 1) r.at(i, { event: 'prompt', repo: 'Backend/x', payload: prompt(`back-end ${String(i)}`) });

    const front = (await r.get('/api/activity?repo=Frontend%2Fapp&limit=5')).body as ActivityEvent[];
    const back = (await r.get('/api/activity?repo=Backend%2Fx&limit=2')).body as ActivityEvent[];
    const nowhere = (await r.get('/api/activity?repo=Nowhere%2Felse')).body as ActivityEvent[];

    // the 20 newest rows of the ledger are all back-end rows: the front-end ones are found because the repo goes to the ledger too
    expect(front.map((event) => event.summary)).toEqual(['newer front-end prompt', 'older front-end prompt']);
    expect(front.every((event) => event.repo === 'Frontend/app')).toBe(true);
    expect(back.map((event) => event.summary)).toEqual(['back-end 60', 'back-end 59']);
    expect(nowhere).toEqual([]);
  });

  it('filters by kind, after the rows are projected', async () => {
    const r = await rig();
    r.at(1, { event: 'prompt', payload: prompt('a prompt') });
    r.at(2, { event: 'hook.PreToolUse', payload: tool('List files') });
    r.at(3, { event: 'hook.PermissionRequest', payload: { tool_name: 'Bash', tool_input: { description: 'Delete' } } });
    r.at(4, { event: 'hook.Stop', payload: {} });
    r.at(5, { event: 'hook.PreToolUse', payload: tool('Run tests') });

    const tools = (await r.get('/api/activity?kind=tool')).body as ActivityEvent[];
    const permission = (await r.get('/api/activity?kind=permission')).body as ActivityEvent[];
    const stop = (await r.get('/api/activity?kind=stop')).body as ActivityEvent[];

    expect(tools.map((event) => event.summary)).toEqual(['Running Bash: Run tests', 'Running Bash: List files']);
    expect(permission.map((event) => event.kind)).toEqual(['permission']);
    expect(stop.map((event) => event.summary)).toEqual(['Turn ended']);
    expect(((await r.get('/api/activity?kind=nonsense')).body as unknown[])).toEqual([]);
    expect(((await r.get('/api/activity?kind=session.end')).body as unknown[])).toEqual([]);
  });

  it('takes several kinds, as a parameter given more than once, and counts the limit across them', async () => {
    const r = await rig();
    r.at(1, { event: 'prompt', payload: prompt('a prompt') });
    r.at(2, { event: 'hook.PreToolUse', payload: tool('List files') });
    r.at(3, { event: 'hook.PermissionRequest', payload: { tool_name: 'Bash', tool_input: { description: 'Delete' } } });
    r.at(4, { event: 'hook.Stop', payload: {} });
    r.at(5, { event: 'hook.PreToolUse', payload: tool('Run tests') });

    const some = (await r.get('/api/activity?kind=tool&kind=prompt')).body as ActivityEvent[];
    const limited = (await r.get('/api/activity?kind=tool&kind=permission&kind=stop&limit=3')).body as ActivityEvent[];
    const unknown = (await r.get('/api/activity?kind=nonsense&kind=prompt')).body as ActivityEvent[];

    expect(some.map((event) => event.summary)).toEqual(['Running Bash: Run tests', 'Running Bash: List files', 'a prompt']);
    expect(limited.map((event) => event.kind)).toEqual(['tool', 'stop', 'permission']);
    expect(unknown.map((event) => event.summary)).toEqual(['a prompt']);
  });

  it('combines repo, kind and limit, and ignores a filter that is empty', async () => {
    const r = await rig();
    r.at(1, { event: 'prompt', repo: 'A', payload: prompt('a1') });
    r.at(2, { event: 'hook.PreToolUse', repo: 'A', payload: tool('a2') });
    r.at(3, { event: 'prompt', repo: 'B', payload: prompt('b3') });
    r.at(4, { event: 'prompt', repo: 'A', payload: prompt('a4') });
    r.at(5, { event: 'prompt', repo: 'A', payload: prompt('a5') });

    const both = (await r.get('/api/activity?repo=A&kind=prompt&limit=2')).body as ActivityEvent[];
    const empty = (await r.get('/api/activity?repo=&kind=')).body as ActivityEvent[];

    expect(both.map((event) => event.summary)).toEqual(['a5', 'a4']);
    expect(empty).toHaveLength(5);
  });

  // Ruling R28: a prompt or a spawn row carries the time of its event, and rows are appended in the order they are found, so the
  // order of the ledger is not always the order of the times.
  it('sorts what it found by the time of the events, newest first, whatever order the rows were appended in', async () => {
    const r = await rig();
    r.event(30, { event: 'prompt', payload: prompt('newest') });   // appended first
    r.event(10, { event: 'prompt', payload: prompt('oldest') });
    r.event(20, { event: 'prompt', payload: prompt('middle') });
    expect(r.ledger.query({}).map((row) => row.payload.text)).toEqual(['middle', 'oldest', 'newest']);   // the ledger's own order

    const { body } = await r.get('/api/activity');

    expect((body as ActivityEvent[]).map((event) => event.summary)).toEqual(['newest', 'middle', 'oldest']);
    expect((body as ActivityEvent[]).map((event) => event.at)).toEqual([T0 + 30 * MINUTE, T0 + 20 * MINUTE, T0 + 10 * MINUTE]);
  });

  // Ruling R46: the ledger stops reading at the limit, and what it has read is the last rows written (its own order), which the feed then
  // puts in the order of their times. A row that was written late with an old time is among the rows it reads, as long as it is among the
  // last `limit` rows that show.
  it('cuts at the limit in the order of the ledger, and sorts what it cut by the time of the events', async () => {
    const r = await rig();
    r.event(30, { event: 'prompt', payload: prompt('newest') });
    r.event(10, { event: 'prompt', payload: prompt('oldest') });
    r.event(20, { event: 'prompt', payload: prompt('middle') });

    const two = (await r.get('/api/activity?limit=2')).body as ActivityEvent[];
    const three = (await r.get('/api/activity?limit=3')).body as ActivityEvent[];

    expect(two.map((event) => event.summary)).toEqual(['middle', 'oldest']);   // the last two rows written
    expect(three.map((event) => event.summary)).toEqual(['newest', 'middle', 'oldest']);
  });

  it('keeps the order of the ledger for events of the same time, and sorts a day file that holds an older row after a newer one', async () => {
    const r = await rig();
    r.event(10, { event: 'prompt', payload: prompt('first of two at ten') });
    r.event(40, { event: 'prompt', payload: { text: 'the latest, though written second', at: T0 + 40 * MINUTE } });
    r.event(10, { event: 'prompt', payload: prompt('second of two at ten') });
    r.event(25, { event: 'prompt', payload: prompt('between') });

    const { body } = await r.get('/api/activity');

    // the ledger lists the last row appended first, so of the two at ten minutes it is the second that comes first, and stays so
    expect((body as ActivityEvent[]).map((event) => event.summary)).toEqual([
      'the latest, though written second',
      'between',
      'second of two at ten',
      'first of two at ten',
    ]);
  });

  it('puts an old event, written today, among the events of its own time', async () => {
    const r = await rig();
    r.event(60, { event: 'prompt', payload: prompt('an hour in') });
    r.ledger.append({
      event: 'prompt',
      sessionId: 's1',
      repo: 'Backend/x',
      agentId: null,
      agentType: null,
      cliVersion: null,
      at: T0 - 3 * 24 * 60 * MINUTE,   // three days before the others: its own day file
      payload: { text: 'three days ago', at: T0 - 3 * 24 * 60 * MINUTE },
    });
    r.event(5, { event: 'prompt', payload: prompt('five minutes in') });

    const { body } = await r.get('/api/activity');

    expect((body as ActivityEvent[]).map((event) => event.summary)).toEqual(['an hour in', 'five minutes in', 'three days ago']);
  });

  it('takes the activity of a row that has no session or repo as empty strings', async () => {
    const r = await rig();
    r.at(1, { event: 'hook.Stop', sessionId: null, repo: null, payload: {} });

    const { body } = await r.get('/api/activity');

    expect((body as ActivityEvent[])[0]).toMatchObject({ sessionId: '', repo: '', kind: 'stop' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// GET /api/ledger
// ---------------------------------------------------------------------------------------------------------------------

describe('GET /api/ledger', () => {
  it('returns the raw rows, newest first, whole', async () => {
    const r = await rig();
    const a = r.at(1, { event: 'prompt', payload: prompt('first') });
    const b = r.at(2, { event: 'hook.ConfigChange', payload: { source: 'user_settings', nested: { deep: [1, 2] } } });

    const { status, body } = await r.get('/api/ledger');

    expect(status).toBe(200);
    expect(body).toEqual([JSON.parse(JSON.stringify(b)), JSON.parse(JSON.stringify(a))]);
  });

  it('is empty for a ledger with nothing in it', async () => {
    const r = await rig();

    expect((await r.get('/api/ledger')).body).toEqual([]);
  });

  it('filters by session, event and repo', async () => {
    const r = await rig();
    r.at(1, { event: 'hook.PreToolUse', sessionId: 's1', repo: 'Backend/x', payload: tool('a') });
    r.at(2, { event: 'hook.PreToolUse', sessionId: 's2', repo: 'Frontend/y', payload: tool('b') });
    r.at(3, { event: 'hook.Stop', sessionId: 's1', repo: 'Backend/x', payload: {} });
    r.at(4, { event: 'spawn', sessionId: 's2', repo: 'Frontend/y', payload: { type: 'researcher' } });

    const ids = async (query: string): Promise<string[]> => ((await r.get(`/api/ledger?${query}`)).body as LedgerRow[]).map((row) => `${row.sessionId}:${row.event}`);

    expect(await ids('session=s1')).toEqual(['s1:hook.Stop', 's1:hook.PreToolUse']);
    expect(await ids('event=hook.PreToolUse')).toEqual(['s2:hook.PreToolUse', 's1:hook.PreToolUse']);
    expect(await ids('event=spawn')).toEqual(['s2:spawn']);
    expect(await ids('repo=Frontend%2Fy')).toEqual(['s2:spawn', 's2:hook.PreToolUse']);
    expect(await ids('session=s1&event=hook.PreToolUse&repo=Backend%2Fx')).toEqual(['s1:hook.PreToolUse']);
    expect(await ids('session=s2&event=hook.Stop')).toEqual([]);
    expect(await ids('event=hook')).toEqual([]);   // the whole name, not a prefix
  });

  it('filters by since and until, both ends included, in ms', async () => {
    const r = await rig();
    for (let i = 1; i <= 6; i += 1) r.at(i, { event: 'hook.Stop', payload: { n: i } });
    const ns = async (query: string): Promise<number[]> => ((await r.get(`/api/ledger?${query}`)).body as LedgerRow[]).map((row) => row.payload.n as number);

    expect(await ns(`since=${String(T0 + 3 * MINUTE)}`)).toEqual([6, 5, 4, 3]);
    expect(await ns(`until=${String(T0 + 2 * MINUTE)}`)).toEqual([2, 1]);
    expect(await ns(`since=${String(T0 + 2 * MINUTE)}&until=${String(T0 + 4 * MINUTE)}`)).toEqual([4, 3, 2]);
    expect(await ns(`since=${String(T0 + 7 * MINUTE)}`)).toEqual([]);
  });

  it('ignores a since or until that is not a number', async () => {
    const r = await rig();
    r.at(1, { event: 'hook.Stop', payload: {} });
    r.at(2, { event: 'hook.Stop', payload: {} });

    for (const bad of ['since=yesterday', 'until=abc', 'since=', 'since=NaN', 'until=Infinity']) {
      expect(((await r.get(`/api/ledger?${bad}`)).body as unknown[]).length, bad).toBe(2);
    }
  });

  it('returns the one row with the id it is given, and nothing for an id it does not have', async () => {
    const r = await rig();
    r.at(1, { event: 'hook.Stop', payload: { n: 1 } });
    const wanted = r.at(2, { event: 'prompt', payload: prompt('the one') });
    r.at(3, { event: 'hook.Stop', payload: { n: 3 } });
    // another row that mentions the id in its payload must not count as the row
    r.at(4, { event: 'hook.Notification', payload: { message: wanted.id } });

    expect((await r.get(`/api/ledger?id=${wanted.id}`)).body).toEqual([JSON.parse(JSON.stringify(wanted))]);
    expect((await r.get('/api/ledger?id=01JNOSUCHROW0000000000000X')).body).toEqual([]);
    expect(((await r.get(`/api/ledger?id=${wanted.id}&event=hook.Stop`)).body as unknown[])).toEqual([]);
  });

  // Ruling R46: an id is the id of one row, and the page knows when the row was written: it asks for a day on each side of that time.
  it('stops at the row with the id, and opens only the files of the window it is given', async () => {
    const r = await rig();
    const DAY = 24 * 60 * MINUTE;
    for (let day = 0; day < 12; day += 1) r.at(day * 24 * 60 + 5, { event: 'hook.Stop', payload: { day } });   // one row a day, at five past midnight UTC
    const [first] = r.ledger.query({ limit: 1 });   // the newest: day 11
    const wanted = r.ledger.query({ limit: 12 })[5];   // the row of day 6
    const at = wanted?.at ?? 0;
    vi.mocked(openSync).mockClear();

    const found = (await r.get(`/api/ledger?id=${wanted?.id ?? ''}&since=${String(at - DAY)}&until=${String(at + DAY)}`)).body as LedgerRow[];
    const files = vi.mocked(openSync).mock.calls.map(([path]) => String(path).slice(-16));
    vi.mocked(openSync).mockClear();
    const missing = (await r.get(`/api/ledger?id=01JNOSUCHROW0000000000000X&since=${String(at - DAY)}&until=${String(at + DAY)}`)).body;
    const filesForMissing = vi.mocked(openSync).mock.calls.length;
    vi.mocked(openSync).mockClear();
    await r.get(`/api/ledger?id=${first?.id ?? ''}`);

    expect(found.map((row) => row.payload.day)).toEqual([6]);
    expect(files.length).toBeLessThanOrEqual(5);   // the window: its own day, and a day on each side, widened by a day each way
    expect(files.length).toBeGreaterThanOrEqual(1);
    expect(missing).toEqual([]);
    expect(filesForMissing).toBeLessThanOrEqual(5);   // nothing in the other days of the ledger is opened for a row that is not there
    expect(vi.mocked(openSync).mock.calls).toHaveLength(1);   // the newest row, with no window: the newest file, and nothing else
  });

  it('cuts to limit, newest first, and takes the ledger default of 500 without one', async () => {
    const r = await rig();
    for (let i = 1; i <= 520; i += 1) r.at(i, { event: 'hook.Stop', payload: { n: i } });

    const defaults = (await r.get('/api/ledger')).body as LedgerRow[];
    const three = (await r.get('/api/ledger?limit=3')).body as LedgerRow[];

    expect(defaults).toHaveLength(500);
    expect(three.map((row) => row.payload.n)).toEqual([520, 519, 518]);
    // a limit that is not a positive whole number is no limit given
    for (const bad of ['?limit=abc', '?limit=0', '?limit=-1', '?limit=1.5', '?limit=']) {
      expect(((await r.get(`/api/ledger${bad}`)).body as unknown[]).length, bad).toBe(500);
    }
  });

  it('gives at most 1000 rows, and asks the ledger for at most 1000, whatever limit is asked for (ruling R31)', async () => {
    const r = await rig();
    for (let i = 1; i <= 1200; i += 1) r.event(i, { event: 'hook.Stop', payload: { n: i } });
    const query = vi.spyOn(r.ledger, 'query');

    const counts: number[] = [];
    for (const limit of ['999', '1000', '1001', '5000', '1000000000', '9007199254740991']) counts.push(((await r.get(`/api/ledger?limit=${limit}`)).body as LedgerRow[]).length);
    const newest = (await r.get('/api/ledger?limit=5000')).body as LedgerRow[];

    expect(counts).toEqual([999, 1000, 1000, 1000, 1000, 1000]);
    expect(newest[0].payload.n).toBe(1200);
    expect(query.mock.calls.map(([options]) => options?.limit)).toEqual([999, 1000, 1000, 1000, 1000, 1000, 1000]);
  });

  it('passes the filters straight to the ledger under the names it uses', async () => {
    const r = await rig();
    const query = vi.spyOn(r.ledger, 'query');

    await r.get('/api/ledger?since=5&until=9&session=s1&event=spawn&repo=Backend%2Fx&id=01ABC&limit=7&unknown=1');

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toEqual({ since: 5, until: 9, sessionId: 's1', event: 'spawn', repo: 'Backend/x', id: '01ABC', limit: 7 });
  });
});
