import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';
import type { LedgerRow } from '@taskmaster/shared';
import { decodeTime } from 'ulid';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ACTIVITY_KINDS, Ledger, promptPayload, toActivity, truncateLarge } from '../../src/store/ledger';
import { CHUNK_BYTES } from '../../src/util/lines';
import { useTempDirs } from '../helpers/temp';

// The tests of what a query reads count the files it opens and the bytes it asks for. openSync and readSync are wrapped, not replaced, so
// that every other test in this file reads real files.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync), readSync: vi.fn(actual.readSync) };
});

// ---------------------------------------------------------------------------------------------------------------------
// Every ledger runs over a temp directory (never the repo's data/). The clock is faked (Date only) where a test needs a
// specific day, so the day files can be told apart without waiting.
// ---------------------------------------------------------------------------------------------------------------------

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const KB = 1024;
const MB = 1024 * KB;


// Day files are named by the local date, so these tests run in a time zone that is not UTC (and has an offset of a half hour):
// a ledger that named its files by the UTC date would be caught on any machine, whatever zone the machine is in.
const hostTimeZone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Kolkata';
});
afterAll(() => {
  if (hostTimeZone === undefined) delete process.env.TZ;
  else process.env.TZ = hostTimeZone;
});

const tempDir = useTempDirs('taskmaster-ledger-');

afterEach(() => {
  vi.useRealTimers();
});

/** The local calendar day of a time, as the ledger names its files. */
function localDay(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

type NewRow = Omit<LedgerRow, 'id' | 'at'> & { at?: number };

function newRow(over: Partial<NewRow> = {}): NewRow {
  return {
    v: 1,
    event: 'hook.PreToolUse',
    sessionId: 's1',
    repo: 'Backend/x',
    agentId: null,
    agentType: null,
    cliVersion: '2.1.308',
    payload: { tool_name: 'Bash', tool_input: { description: 'List files' } },
    ...over,
  };
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function freezeClock(ms: number): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(ms);
}

function fileLines(path: string): string[] {
  return readFileSync(path, 'utf8').split('\n').filter((line) => line !== '');
}

/** A complete ledger line as a writer other than `append` might have left it. */
function rawRow(over: Partial<LedgerRow> & Pick<LedgerRow, 'id' | 'at'>): string {
  const row: LedgerRow = {
    v: 1,
    event: 'hook.PreToolUse',
    sessionId: 's1',
    repo: 'Backend/x',
    agentId: null,
    agentType: null,
    cliVersion: null,
    payload: {},
    ...over,
  };
  return JSON.stringify(row);
}

// ---------------------------------------------------------------------------------------------------------------------
// append
// ---------------------------------------------------------------------------------------------------------------------

describe('Ledger.append', () => {
  it("writes one line to today's file with v: 1, a ulid id and the full payload", () => {
    const at = new Date(2026, 9, 22, 10, 30, 15).getTime();
    freezeClock(at);
    const dir = tempDir();
    const payload = {
      session_id: 's1',
      prompt: 'line one\nline two with "quotes", a tab\t and unicode: héllo € 😀',
      tool_input: { nested: { deep: [1, 2, { three: 3 }] } },
      flag: true,
      nothing: null,
    };
    const ledger = new Ledger(dir);

    const row = ledger.append(newRow({ event: 'hook.UserPromptSubmit', payload }));

    expect(row).toEqual({
      v: 1,
      id: expect.stringMatching(ULID),
      at,
      event: 'hook.UserPromptSubmit',
      sessionId: 's1',
      repo: 'Backend/x',
      agentId: null,
      agentType: null,
      cliVersion: '2.1.308',
      payload,
    });
    expect(readdirSync(dir)).toEqual([`${localDay(at)}.jsonl`]);
    const lines = fileLines(join(dir, `${localDay(at)}.jsonl`));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toEqual(row);
    // The line is complete: it ends with a newline, and the newlines inside the prompt are escaped, not literal.
    expect(readFileSync(join(dir, `${localDay(at)}.jsonl`), 'utf8').endsWith('}\n')).toBe(true);
  });

  it('stamps v: 1 whether or not the caller passes it', () => {
    const ledger = new Ledger(tempDir());
    const { v: _v, ...withoutV } = newRow();

    expect(ledger.append(withoutV).v).toBe(1);
    expect(ledger.append(newRow()).v).toBe(1);
  });

  it('creates the directory (and its parents) on demand, and only then', () => {
    const root = tempDir();
    const dir = join(root, 'data', 'ledger');
    const ledger = new Ledger(dir);
    expect(existsSync(dir)).toBe(false);

    ledger.append(newRow());

    expect(readdirSync(dir)).toHaveLength(1);
  });

  it('keeps rows in the order they were appended, with ids that sort the same way, even within one millisecond', () => {
    freezeClock(new Date(2026, 9, 22, 12, 0, 0).getTime());
    const dir = tempDir();
    const ledger = new Ledger(dir);

    const rows = Array.from({ length: 50 }, (_, i) => ledger.append(newRow({ payload: { n: i } })));

    const ids = rows.map((row) => row.id);
    expect(new Set(ids).size).toBe(50);
    expect(ids).toEqual(ids.toSorted());
    const [file] = readdirSync(dir);
    expect(fileLines(join(dir, file ?? '')).map((line) => (JSON.parse(line) as LedgerRow).payload.n)).toEqual(rows.map((_, i) => i));
  });

  it('files each row under the local date it was written on', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const lateEvening = new Date(2026, 9, 22, 23, 59, 59, 999).getTime();
    const justAfterMidnight = new Date(2026, 9, 23, 0, 0, 0, 0).getTime();

    freezeClock(lateEvening);
    ledger.append(newRow({ payload: { n: 1 } }));
    vi.setSystemTime(justAfterMidnight);
    ledger.append(newRow({ payload: { n: 2 } }));

    expect(readdirSync(dir).toSorted()).toEqual(['2026-10-22.jsonl', '2026-10-23.jsonl']);
  });

  it('appends to an existing file instead of replacing it', () => {
    const dir = tempDir();
    const first = new Ledger(dir);
    const a = first.append(newRow({ payload: { n: 1 } }));
    const second = new Ledger(dir);   // a restart
    const b = second.append(newRow({ payload: { n: 2 } }));

    const [file] = readdirSync(dir);
    expect(fileLines(join(dir, file ?? '')).map((line) => (JSON.parse(line) as LedgerRow).id)).toEqual([a.id, b.id]);
  });

  it('never lets a field over 32 KB into the file: a payload that was not truncated first is truncated here', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const big = 'y'.repeat(2 * MB);

    const row = ledger.append(newRow({ event: 'hook.PostToolUse', payload: { tool_name: 'Read', tool_response: big } }));

    expect(row.payload.tool_response).toEqual({ truncated: true, bytes: 2 * MB, sha256: createHash('sha256').update(big).digest('hex') });
    const [file] = readdirSync(dir);
    const lines = fileLines(join(dir, file ?? ''));
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(lines[0] ?? '', 'utf8')).toBeLessThan(40 * KB);
  });

  it('cuts a large object field down to its large members, so a Write of 2 MB keeps its file_path in the row', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const content = 'y'.repeat(2 * MB);

    const row = ledger.append(newRow({ event: 'hook.PostToolUse', payload: { tool_name: 'Write', tool_input: { file_path: '/x/y.ts', content } } }));

    expect(row.payload.tool_input).toEqual({ file_path: '/x/y.ts', content: { truncated: true, bytes: 2 * MB, sha256: sha256(content) } });
    const [file] = readdirSync(dir);
    const lines = fileLines(join(dir, file ?? ''));
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(lines[0] ?? '', 'utf8')).toBeLessThan(40 * KB);
    expect(new Ledger(dir).query({ id: row.id })).toEqual([row]);
  });

  it('writes a payload that truncateLarge already handled as it is (truncating twice changes nothing)', () => {
    const ledger = new Ledger(tempDir());
    const cutField = truncateLarge({ tool_name: 'Read', tool_response: 'z'.repeat(100 * KB) });
    const cutMember = truncateLarge({ tool_name: 'Write', tool_input: { file_path: '/x/y.ts', content: 'z'.repeat(100 * KB) } });
    const cutWhole = truncateLarge({ tool_name: 'Edit', tool_input: Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`k${String(i)}`, 'v'.repeat(100)])) });

    expect(ledger.append(newRow({ payload: cutField })).payload).toEqual(cutField);
    expect(ledger.append(newRow({ payload: cutMember })).payload).toEqual(cutMember);
    expect(ledger.append(newRow({ payload: cutWhole })).payload).toEqual(cutWhole);
    expect(cutMember.tool_input).toMatchObject({ file_path: '/x/y.ts', content: { truncated: true } });
    expect(cutWhole.tool_input).toMatchObject({ truncated: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// append with the time of the event (ruling R28)
// ---------------------------------------------------------------------------------------------------------------------

describe('Ledger.append with the time of the event (ruling R28)', () => {
  const NOW = new Date(2026, 9, 22, 10, 0, 0).getTime();

  it('stores the time it is given as the time of the row, files the row under the local date of that time, and reads it back', () => {
    freezeClock(NOW);
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const at = new Date(2026, 8, 24, 8, 3, 41, 120).getTime();   // a month before the clock

    const row = ledger.append(newRow({ event: 'prompt', at, payload: { text: 'an old prompt', at } }));

    expect(row.at).toBe(at);
    expect(readdirSync(dir)).toEqual(['2026-09-24.jsonl']);   // not 2026-10-22: that is when it was written
    expect((JSON.parse(fileLines(join(dir, '2026-09-24.jsonl'))[0] ?? '') as LedgerRow).at).toBe(at);
    expect(new Ledger(dir).query({ id: row.id })).toEqual([row]);
  });

  it('files by the local date, whatever time zone the machine is in, at the edges of a day', () => {
    freezeClock(NOW);
    const dir = tempDir();
    const ledger = new Ledger(dir);

    ledger.append(newRow({ at: new Date(2026, 8, 24, 23, 59, 59, 999).getTime(), payload: { n: 1 } }));
    ledger.append(newRow({ at: new Date(2026, 8, 25, 0, 0, 0, 0).getTime(), payload: { n: 2 } }));

    expect(readdirSync(dir).toSorted()).toEqual(['2026-09-24.jsonl', '2026-09-25.jsonl']);
  });

  it('still stamps the time of writing on a row that has no time of its own', () => {
    freezeClock(NOW);
    const ledger = new Ledger(tempDir());

    expect(ledger.append(newRow()).at).toBe(NOW);
    expect(ledger.append(newRow({ at: undefined })).at).toBe(NOW);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['0', 0],
    ['a negative time', -5],
    ['a time past the end of the ULID range', 281_474_976_710_656],
    ['a string', '1760000000000'],
    ['null', null],
    ['an object', {}],
  ])('takes %s as no time at all: the row is stamped with the time of writing', (_label, at) => {
    freezeClock(NOW);
    const dir = tempDir();
    const ledger = new Ledger(dir);

    const row = ledger.append(newRow({ at: at as unknown as number }));

    expect(row.at).toBe(NOW);
    expect(row.id).toMatch(ULID);
    expect(readdirSync(dir)).toEqual(['2026-10-22.jsonl']);
  });

  it('floors a time that is not a whole millisecond (a ULID is made from whole milliseconds)', () => {
    freezeClock(NOW);
    const ledger = new Ledger(tempDir());

    const row = ledger.append(newRow({ at: 1_761_000_000_000.75 }));

    expect(row.at).toBe(1_761_000_000_000);
    expect(row.id).toMatch(ULID);
  });

  it('lets query see the time of the event: since and until choose the day files and the rows by it', () => {
    freezeClock(NOW);
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const day = (d: number, h: number): number => new Date(2026, 8, d, h).getTime();
    ledger.append(newRow({ at: day(22, 9), payload: { n: 1 } }));
    ledger.append(newRow({ at: day(23, 9), payload: { n: 2 } }));
    ledger.append(newRow({ at: day(23, 15), payload: { n: 3 } }));
    ledger.append(newRow({ at: day(24, 9), payload: { n: 4 } }));
    ledger.append(newRow({ payload: { n: 5 } }));   // written now, with no time of its own

    expect(readdirSync(dir).toSorted()).toEqual(['2026-09-22.jsonl', '2026-09-23.jsonl', '2026-09-24.jsonl', '2026-10-22.jsonl']);
    expect(ledger.query({ since: day(23, 0), until: day(23, 23) }).map((row) => row.payload.n)).toEqual([3, 2]);
    expect(ledger.query({ until: day(22, 12) }).map((row) => row.payload.n)).toEqual([1]);
    expect(ledger.query({ since: day(24, 0) }).map((row) => row.payload.n)).toEqual([5, 4]);
    expect(ledger.query({}).map((row) => row.payload.n)).toEqual([5, 4, 3, 2, 1]);
  });

  it('keeps ids unique and in the order the rows were appended, whatever order their times are in', () => {
    freezeClock(NOW);
    const ledger = new Ledger(tempDir());
    const base = new Date(2026, 8, 24, 9).getTime();

    const rows = [base + 3000, base + 1000, base + 2000, base + 1000, undefined, base].map((at, n) => ledger.append(newRow({ at, payload: { n } })));

    const ids = rows.map((row) => row.id);
    expect(new Set(ids).size).toBe(rows.length);
    expect(ids).toEqual(ids.toSorted());
    expect(rows.map((row) => row.at)).toEqual([base + 3000, base + 1000, base + 2000, base + 1000, NOW, base]);
  });

  it('seeds the id with the time of the row, and never takes an id back in time', () => {
    freezeClock(NOW);
    const ledger = new Ledger(tempDir());
    const base = new Date(2026, 8, 24, 9).getTime();

    const first = ledger.append(newRow({ at: base }));
    const second = ledger.append(newRow({ at: base + 5000 }));
    const older = ledger.append(newRow({ at: base + 1000 }));   // earlier than the row before it: its id keeps the time of that one

    expect([first, second, older].map((row) => decodeTime(row.id))).toEqual([base, base + 5000, base + 5000]);
    expect(older.id > second.id).toBe(true);
  });

  it('appends a row of an earlier day to the end of that day\'s file: the order in a file is the order of appending', () => {
    freezeClock(NOW);
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const day = new Date(2026, 8, 24, 12).getTime();

    ledger.append(newRow({ at: day + 2000, payload: { n: 1 } }));
    ledger.append(newRow({ at: day, payload: { n: 2 } }));
    ledger.append(newRow({ at: day + 1000, payload: { n: 3 } }));

    expect(fileLines(join(dir, '2026-09-24.jsonl')).map((line) => (JSON.parse(line) as LedgerRow).payload.n)).toEqual([1, 2, 3]);
    expect(ledger.query({}).map((row) => row.payload.n)).toEqual([3, 2, 1]);   // the ledger's own order: the last row appended first
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// truncateLarge
// ---------------------------------------------------------------------------------------------------------------------

describe('truncateLarge', () => {
  it('replaces a 2 MB string field with { truncated, bytes, sha256 } and keeps the small fields', () => {
    const big = 'x'.repeat(2 * MB);
    const payload = { session_id: 's1', tool_name: 'Read', tool_response: big };

    const result = truncateLarge(payload);

    expect(result).toEqual({
      session_id: 's1',
      tool_name: 'Read',
      tool_response: { truncated: true, bytes: 2_097_152, sha256: createHash('sha256').update(big, 'utf8').digest('hex') },
    });
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(40 * KB);
  });

  it('replaces an array field over the limit whole, measured by its JSON, without looking inside it', () => {
    const edits = [{ file_path: '/a/b.ts', old_string: 'o'.repeat(40 * KB) }];
    const json = JSON.stringify(edits);

    const result = truncateLarge({ edits, small: ['a', 'b'] });

    expect(result.edits).toEqual({ truncated: true, bytes: Buffer.byteLength(json, 'utf8'), sha256: sha256(json) });
    expect(result.small).toEqual(['a', 'b']);
  });

  it('truncates strictly above the limit: exactly 32768 bytes stays, one more goes', () => {
    const atLimit = 'a'.repeat(32_768);
    const overLimit = 'a'.repeat(32_769);

    const result = truncateLarge({ atLimit, overLimit });

    expect(result.atLimit).toBe(atLimit);
    expect(result.overLimit).toEqual({ truncated: true, bytes: 32_769, sha256: createHash('sha256').update(overLimit).digest('hex') });
  });

  it('counts UTF-8 bytes, not characters', () => {
    const euros = '€'.repeat(20_000);   // 20,000 characters, 60,000 bytes
    const astral = '😀'.repeat(9_000);   // 18,000 characters, 36,000 bytes

    const result = truncateLarge({ euros, astral, shortEnough: '€'.repeat(10_000) });

    expect(result.euros).toEqual({ truncated: true, bytes: 60_000, sha256: createHash('sha256').update(euros, 'utf8').digest('hex') });
    expect(result.astral).toMatchObject({ truncated: true, bytes: 36_000 });
    expect(result.shortEnough).toBe('€'.repeat(10_000));   // 30,000 bytes
  });

  it('honours a different maxBytes', () => {
    const result = truncateLarge({ a: 'abcde', b: 'abcdef', c: { d: 1 } }, 5);

    expect(result.a).toBe('abcde');
    expect(result.b).toMatchObject({ truncated: true, bytes: 6 });
    expect(result.c).toEqual({ truncated: true, bytes: 7, sha256: createHash('sha256').update('{"d":1}').digest('hex') });   // {"d":1} is 7 bytes
  });

  it('keeps an object field that is within the limit whole, whatever it holds', () => {
    const nested = { path: '/a/b.ts', body: 'n'.repeat(20 * KB), more: { list: ['x'.repeat(5 * KB)] } };   // about 25 KB in total
    const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`k${String(i)}`, 'v'.repeat(100)]));   // about 29 KB

    const result = truncateLarge({ nested, many });

    expect(result.nested).toEqual(nested);
    expect(result.many).toEqual(many);
  });

  // Ruling R27: a large object field is cut one level down, so that what identifies a tool call (its file_path, its description)
  // survives a large payload (the content of a Write, the output of a command).
  describe('an object field over the limit', () => {
    it('keeps its small members and replaces only the large one: a Write of 2 MB keeps its file_path', () => {
      const content = 'c'.repeat(2 * MB);
      const payload = { session_id: 's1', tool_name: 'Write', tool_input: { file_path: '/x/y.ts', content } };

      const result = truncateLarge(payload);

      expect(result).toEqual({
        session_id: 's1',
        tool_name: 'Write',
        tool_input: { file_path: '/x/y.ts', content: { truncated: true, bytes: 2_097_152, sha256: sha256(content) } },
      });
      expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(40 * KB);
    });

    it('replaces every large member and keeps every small one, undefined and null included', () => {
      const oldString = 'o'.repeat(40 * KB);
      const newString = 'n'.repeat(50 * KB);
      const input = { file_path: '/a/c.ts', old_string: oldString, new_string: newString, replace_all: false, note: null, gone: undefined, count: 3 };

      const result = truncateLarge({ tool_input: input });

      expect(result.tool_input).toEqual({
        file_path: '/a/c.ts',
        old_string: { truncated: true, bytes: 40 * KB, sha256: sha256(oldString) },
        new_string: { truncated: true, bytes: 50 * KB, sha256: sha256(newString) },
        replace_all: false,
        note: null,
        count: 3,
      });
    });

    it('measures a member as it measures a field: a string by its own bytes, anything else by its JSON', () => {
      const euros = '€'.repeat(12_000);   // 12,000 characters, 36,000 bytes
      const list = Array.from({ length: 1_000 }, (_, i) => i);   // a JSON array of about 4 KB
      const bigList = Array.from({ length: 10_000 }, (_, i) => i);   // about 49 KB
      const bigObject = { a: 'a'.repeat(20 * KB), b: 'b'.repeat(20 * KB) };   // about 40 KB, though no member of it is over the limit
      const payload = { tool_input: { file_path: '/a', euros, keptEuros: '€'.repeat(8_000), list, bigList, bigObject } };

      const result = truncateLarge(payload);

      expect(result.tool_input).toEqual({
        file_path: '/a',
        euros: { truncated: true, bytes: 36_000, sha256: sha256(euros) },
        keptEuros: '€'.repeat(8_000),   // 24,000 bytes
        list,
        bigList: { truncated: true, bytes: Buffer.byteLength(JSON.stringify(bigList), 'utf8'), sha256: sha256(JSON.stringify(bigList)) },
        bigObject: { truncated: true, bytes: Buffer.byteLength(JSON.stringify(bigObject), 'utf8'), sha256: sha256(JSON.stringify(bigObject)) },
      });
    });

    it('looks no further than the members: a member that is itself a large object goes whole, with nothing kept from inside it', () => {
      const meta = { path: '/inner', blob: 'm'.repeat(40 * KB) };

      const result = truncateLarge({ tool_input: { file_path: '/a/b.ts', meta } });

      expect(result.tool_input).toEqual({
        file_path: '/a/b.ts',
        meta: { truncated: true, bytes: Buffer.byteLength(JSON.stringify(meta), 'utf8'), sha256: sha256(JSON.stringify(meta)) },
      });
      expect((result.tool_input as { meta: object }).meta).not.toHaveProperty('path');
    });

    it('replaces the whole object when its small members alone are over the limit (2,000 members of 100 bytes)', () => {
      const members = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`k${String(i)}`, 'v'.repeat(100)]));
      const json = JSON.stringify(members);

      const result = truncateLarge({ session_id: 's1', options: members });

      expect(result).toEqual({ session_id: 's1', options: { truncated: true, bytes: Buffer.byteLength(json, 'utf8'), sha256: sha256(json) } });
    });

    it('replaces the whole object when it is still over the limit after its large members were replaced', () => {
      const members = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${String(i)}`, String(i % 10).repeat(1_500)]));   // 20 members of 1,500 bytes
      const json = JSON.stringify(members);

      // each member is cut to a marker of about 100 bytes, which makes 2 KB: still over a limit of 1,000
      const result = truncateLarge({ options: members }, 1_000);

      expect(result.options).toEqual({ truncated: true, bytes: Buffer.byteLength(json, 'utf8'), sha256: sha256(json) });   // the size and hash of what was there
    });

    it('does not let a member that is just under the limit save an object that is over it', () => {
      // JSON.stringify({ a: <N characters> }) is N + 8 bytes
      const atLimit = { a: 'x'.repeat(32_760) };    // 32,768 bytes: kept as it is
      const oneOver = { a: 'x'.repeat(32_761) };    // 32,769 bytes, but the member itself is within the limit: the object goes

      const result = truncateLarge({ atLimit, oneOver });

      expect(result.atLimit).toEqual(atLimit);
      expect(result.oneOver).toEqual({ truncated: true, bytes: 32_769, sha256: sha256(JSON.stringify(oneOver)) });
    });

    it('cuts a member strictly above the limit: 32769 bytes goes alone, 32768 leaves the object over the limit and it goes whole', () => {
      const over = { file_path: '/a', content: 'c'.repeat(32_769) };
      const atLimit = { file_path: '/a', content: 'c'.repeat(32_768) };

      const result = truncateLarge({ over, atLimit });

      expect(result.over).toEqual({ file_path: '/a', content: { truncated: true, bytes: 32_769, sha256: sha256('c'.repeat(32_769)) } });
      expect(result.atLimit).toMatchObject({ truncated: true });
      expect(result.atLimit).not.toHaveProperty('file_path');
    });

    it('keeps the cut object when it comes to exactly the limit, and replaces it whole one byte over', () => {
      const content = 'c'.repeat(40 * KB);
      const cut = { truncated: true, bytes: 40 * KB, sha256: sha256(content) };
      // The object after its large member was cut: { file_path: <padding>, content: <marker> }. Pad file_path until that is 32,768 bytes.
      const room = 32_768 - Buffer.byteLength(JSON.stringify({ file_path: '', content: cut }), 'utf8');
      const fits = { file_path: 'p'.repeat(room), content };
      const oneOver = { file_path: 'p'.repeat(room + 1), content };

      const result = truncateLarge({ fits, oneOver });

      expect(Buffer.byteLength(JSON.stringify(result.fits), 'utf8')).toBe(32_768);
      expect(result.fits).toEqual({ file_path: 'p'.repeat(room), content: cut });
      expect(result.oneOver).toEqual({ truncated: true, bytes: Buffer.byteLength(JSON.stringify(oneOver), 'utf8'), sha256: sha256(JSON.stringify(oneOver)) });
    });

    it('measures the object by its JSON, in which a newline takes two bytes', () => {
      const lines = { file_path: '/a', content: '\n'.repeat(20_000) };   // 20,000 bytes of text, 40,000 bytes of JSON

      const result = truncateLarge({ tool_input: lines });

      // The object is over the limit, the member is not (its own size is 20,000), so nothing is cut inside it and it goes whole.
      expect(result.tool_input).toEqual({ truncated: true, bytes: Buffer.byteLength(JSON.stringify(lines), 'utf8'), sha256: sha256(JSON.stringify(lines)) });
    });

    it('does not change the object it cuts: the result holds a new object, the input keeps its member', () => {
      const content = 'q'.repeat(50 * KB);
      const toolInput = { file_path: '/a/b.ts', content };
      const payload = { tool_name: 'Write', tool_input: toolInput };
      const before = structuredClone(payload);

      const result = truncateLarge(payload);

      expect(payload).toEqual(before);
      expect(payload.tool_input).toBe(toolInput);
      expect(toolInput.content).toBe(content);
      expect(result.tool_input).not.toBe(toolInput);
      expect(result.tool_input).toMatchObject({ file_path: '/a/b.ts', content: { truncated: true } });
    });

    it('keeps a member called __proto__ as a plain member', () => {
      const toolInput = JSON.parse(`{"__proto__": {"x": 1}, "file_path": "/a", "content": "${'b'.repeat(40 * KB)}"}`) as Record<string, unknown>;

      const result = truncateLarge({ tool_input: toolInput });

      const cut = result.tool_input as Record<string, unknown>;
      expect(Object.getPrototypeOf(cut)).toBe(Object.prototype);
      expect(Object.keys(cut)).toEqual(['__proto__', 'file_path', 'content']);
      expect(Object.getOwnPropertyDescriptor(cut, '__proto__')?.value).toEqual({ x: 1 });
      expect(cut.file_path).toBe('/a');
      expect(cut.content).toMatchObject({ truncated: true, bytes: 40 * KB });
    });

    it('cuts only a plain object: an instance of a class goes whole', () => {
      class Holder {
        path = '/a';
        body = 'h'.repeat(40 * KB);
      }
      const held = new Holder();
      const json = JSON.stringify(held);

      const result = truncateLarge({ held });

      expect(result.held).toEqual({ truncated: true, bytes: Buffer.byteLength(json, 'utf8'), sha256: sha256(json) });
    });

    it('cuts an object made without a prototype, as one made with braces', () => {
      const toolInput = Object.assign(Object.create(null) as Record<string, unknown>, { file_path: '/a', content: 'p'.repeat(40 * KB) });

      const result = truncateLarge({ tool_input: toolInput });

      expect(result.tool_input).toMatchObject({ file_path: '/a', content: { truncated: true, bytes: 40 * KB } });
    });
  });

  it('returns a new object and never mutates its input', () => {
    const big = 'q'.repeat(50 * KB);
    const inner = { keep: 1 };
    const payload = { a: big, b: inner, c: 3 };
    const before = structuredClone(payload);

    const result = truncateLarge(payload);

    expect(payload).toEqual(before);
    expect(payload.a).toBe(big);
    expect(result).not.toBe(payload);
    expect(truncateLarge({ small: 1 })).toEqual({ small: 1 });
  });

  it('leaves numbers, booleans, null and arrays alone, and copes with undefined values', () => {
    const payload = { n: 12, t: true, nothing: null, list: [1, 2, 3], missing: undefined };

    expect(truncateLarge(payload)).toEqual(payload);
  });

  it('keeps a key called __proto__ as a plain key instead of changing the prototype', () => {
    const payload = JSON.parse('{"__proto__": {"x": 1}, "big": "' + 'b'.repeat(40 * KB) + '"}') as Record<string, unknown>;

    const result = truncateLarge(payload);

    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.keys(result)).toEqual(['__proto__', 'big']);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual({ x: 1 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// query
// ---------------------------------------------------------------------------------------------------------------------

describe('Ledger.query', () => {
  it('returns only the rows of the event asked for', () => {
    const ledger = new Ledger(tempDir());
    ledger.append(newRow({ event: 'hook.PreToolUse', payload: { n: 1 } }));
    ledger.append(newRow({ event: 'hook.Stop', payload: { n: 2 } }));
    ledger.append(newRow({ event: 'hook.PreToolUse', payload: { n: 3 } }));
    ledger.append(newRow({ event: 'spawn', payload: { n: 4 } }));

    const rows = ledger.query({ event: 'hook.PreToolUse' });

    expect(rows.map((row) => row.payload.n)).toEqual([3, 1]);
    expect(rows.every((row) => row.event === 'hook.PreToolUse')).toBe(true);
  });

  it('matches the event exactly, even when another row mentions its name in its payload', () => {
    const ledger = new Ledger(tempDir());
    ledger.append(newRow({ event: 'hook.UserPromptSubmit', payload: { prompt: 'what does "hook.Stop" do?' } }));
    ledger.append(newRow({ event: 'hook.Stop', payload: {} }));
    ledger.append(newRow({ event: 'hook.StopFailure', payload: {} }));

    expect(ledger.query({ event: 'hook.Stop' }).map((row) => row.event)).toEqual(['hook.Stop']);
  });

  it('returns rows newest first, across day files', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const days = [new Date(2026, 9, 20, 9), new Date(2026, 9, 21, 9), new Date(2026, 9, 22, 9)].map((d) => d.getTime());
    freezeClock(days[0] ?? 0);
    ledger.append(newRow({ payload: { n: 1 } }));
    ledger.append(newRow({ payload: { n: 2 } }));
    vi.setSystemTime(days[1] ?? 0);
    ledger.append(newRow({ payload: { n: 3 } }));
    vi.setSystemTime(days[2] ?? 0);
    ledger.append(newRow({ payload: { n: 4 } }));
    ledger.append(newRow({ payload: { n: 5 } }));

    const rows = ledger.query({});

    expect(readdirSync(dir)).toHaveLength(3);
    expect(rows.map((row) => row.payload.n)).toEqual([5, 4, 3, 2, 1]);
    expect(rows.map((row) => row.at)).toEqual(rows.map((row) => row.at).toSorted((a, b) => b - a));
  });

  it('filters by session, repo and id', () => {
    const ledger = new Ledger(tempDir());
    ledger.append(newRow({ sessionId: 's1', repo: 'Backend/x', payload: { n: 1 } }));
    const wanted = ledger.append(newRow({ sessionId: 's2', repo: 'Backend/y', payload: { n: 2 } }));
    ledger.append(newRow({ sessionId: 's2', repo: 'Backend/x', payload: { n: 3 } }));
    ledger.append(newRow({ sessionId: null, repo: null, payload: { n: 4 } }));

    expect(ledger.query({ sessionId: 's2' }).map((row) => row.payload.n)).toEqual([3, 2]);
    expect(ledger.query({ repo: 'Backend/x' }).map((row) => row.payload.n)).toEqual([3, 1]);
    expect(ledger.query({ sessionId: 's2', repo: 'Backend/y' }).map((row) => row.payload.n)).toEqual([2]);
    expect(ledger.query({ id: wanted.id })).toEqual([wanted]);
    expect(ledger.query({ id: wanted.id, sessionId: 's1' })).toEqual([]);
    expect(ledger.query({ id: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })).toEqual([]);
    expect(ledger.query({ sessionId: 'nobody' })).toEqual([]);
  });

  it('matches the id, session and repo exactly, even when another row mentions them in its payload', () => {
    const ledger = new Ledger(tempDir());
    const target = ledger.append(newRow({ sessionId: 's2', repo: 'Backend/y', payload: { n: 1 } }));
    ledger.append(newRow({ sessionId: 's9', repo: 'Backend/z', payload: { note: `see ${target.id}`, ref: target.id, who: 's2', where: 'Backend/y' } }));

    expect(ledger.query({ id: target.id })).toEqual([target]);
    expect(ledger.query({ sessionId: 's2' })).toEqual([target]);
    expect(ledger.query({ repo: 'Backend/y' })).toEqual([target]);
  });

  it('bounds rows by time, inclusive at both ends', () => {
    const ledger = new Ledger(tempDir());
    const base = new Date(2026, 9, 22, 12, 0, 0).getTime();
    freezeClock(base);
    for (let i = 0; i < 5; i += 1) {
      vi.setSystemTime(base + i * 1000);
      ledger.append(newRow({ payload: { n: i } }));
    }

    expect(ledger.query({ since: base + 1000 }).map((row) => row.payload.n)).toEqual([4, 3, 2, 1]);
    expect(ledger.query({ until: base + 3000 }).map((row) => row.payload.n)).toEqual([3, 2, 1, 0]);
    expect(ledger.query({ since: base + 1000, until: base + 3000 }).map((row) => row.payload.n)).toEqual([3, 2, 1]);
    expect(ledger.query({ since: base + 1, until: base + 999 })).toEqual([]);
    expect(ledger.query({ since: base + 9000 })).toEqual([]);
  });

  it('cuts at the limit (500 when none is given), keeping the newest rows', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const at = new Date(2026, 9, 22, 8).getTime();
    const lines = Array.from({ length: 620 }, (_, i) => rawRow({ id: `01HZZZZZZZZZZZZZZZZZ${String(i).padStart(6, '0')}`, at: at + i, payload: { n: i } }));
    writeFileSync(join(dir, `${localDay(at)}.jsonl`), `${lines.join('\n')}\n`);

    expect(ledger.query({})).toHaveLength(500);
    expect(ledger.query({})[0]?.payload.n).toBe(619);
    expect(ledger.query({ limit: 3 }).map((row) => row.payload.n)).toEqual([619, 618, 617]);
    expect(ledger.query({ limit: 100_000 })).toHaveLength(620);
    expect(ledger.query({ limit: Number.MAX_SAFE_INTEGER })).toHaveLength(620);
    expect(ledger.query({ limit: Infinity })).toHaveLength(620);
    expect(ledger.query({ limit: 0 })).toEqual([]);
    expect(ledger.query({ limit: -4 })).toHaveLength(500);
    expect(ledger.query({ limit: Number.NaN })).toHaveLength(500);
  });

  it('applies the limit to the matching rows, not to the rows looked at', () => {
    const ledger = new Ledger(tempDir());
    ledger.append(newRow({ event: 'spawn', payload: { n: 1 } }));
    for (let i = 0; i < 20; i += 1) ledger.append(newRow({ event: 'hook.PostToolUse', payload: { n: 100 + i } }));
    ledger.append(newRow({ event: 'spawn', payload: { n: 2 } }));

    expect(ledger.query({ event: 'spawn', limit: 2 }).map((row) => row.payload.n)).toEqual([2, 1]);
  });

  it('reads only the day files that can hold rows in [since, until], and a day on each side of them', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const day = (d: number): number => new Date(2026, 9, d, 12).getTime();
    // Each day file holds one good row and one line that is not JSON, so any file that is read shows up in `skipped`.
    for (const d of [17, 18, 19, 20, 21, 22, 23]) {
      writeFileSync(
        join(dir, `2026-10-${String(d)}.jsonl`),
        `${rawRow({ id: `01HZZZZZZZZZZZZZZZZZZZZZ${String(d)}`, at: day(d), payload: { d } })}\nthis line is not json\n`,
      );
    }

    expect(ledger.query({ since: day(20), until: day(20) }).map((row) => row.payload.d)).toEqual([20]);
    expect(ledger.skipped).toBe(3);   // the files of the 19th, 20th and 21st: the day of the window and one on each side

    expect(ledger.query({ since: day(22), until: day(23) }).map((row) => row.payload.d)).toEqual([23, 22]);
    expect(ledger.skipped).toBe(3);   // 21st, 22nd, 23rd: there is no 24th

    expect(ledger.query({ since: day(23) }).map((row) => row.payload.d)).toEqual([23]);
    expect(ledger.skipped).toBe(2);   // 22nd and 23rd

    expect(ledger.query({ until: day(17) }).map((row) => row.payload.d)).toEqual([17]);
    expect(ledger.skipped).toBe(2);   // 17th and 18th

    expect(ledger.query({ since: day(23) + 86_400_000 * 3 })).toEqual([]);
    expect(ledger.skipped).toBe(0);   // nothing is as new as that

    expect(ledger.query({}).map((row) => row.payload.d)).toEqual([23, 22, 21, 20, 19, 18, 17]);   // unbounded: every file
    expect(ledger.skipped).toBe(7);
  });

  it('skips a line that does not parse, counts it, and still returns the rest', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const at = new Date(2026, 9, 22, 8).getTime();
    const good1 = rawRow({ id: '01HZZZZZZZZZZZZZZZZZZZZZZ1', at, payload: { n: 1 } });
    const good2 = rawRow({ id: '01HZZZZZZZZZZZZZZZZZZZZZZ2', at: at + 1, payload: { n: 2 } });
    writeFileSync(
      join(dir, `${localDay(at)}.jsonl`),
      [
        good1,
        '{"v":1,"id":"01HZZZZZZZZZZZZZZZZZZZZZZ9","at":1,"event":"hook.Stop","payload":{"cut off',   // a half-written row in the middle
        'garbage',
        '42',          // JSON, but not a row
        '[1,2,3]',     // JSON, but not a row
        '{"hello":"world"}',   // an object, but not a row
        '',            // blank lines are neither rows nor errors
        good2,
        '{"v":1,"id":"01HZZZZZZZZZZZZZZZZZZZZZZ8","at":5,"event":"hook.Stop","payload":{"cut',   // and one with no newline at the end
      ].join('\n'),
    );

    const rows = ledger.query({});

    expect(rows.map((row) => row.payload.n)).toEqual([2, 1]);
    expect(ledger.skipped).toBe(6);
    ledger.query({ limit: 1 });
    expect(ledger.skipped).toBe(1);   // the count is that of the latest query: the newest line is half written
  });

  it('is not troubled by files that are not day files', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    const at = new Date(2026, 9, 22, 8).getTime();
    writeFileSync(join(dir, `${localDay(at)}.jsonl`), `${rawRow({ id: '01HZZZZZZZZZZZZZZZZZZZZZZ1', at, payload: { n: 1 } })}\n`);
    writeFileSync(join(dir, 'notes.txt'), 'not a ledger');
    writeFileSync(join(dir, `${localDay(at)}.jsonl.bak`), 'also not');
    mkdirSync(join(dir, '2026-10-21.jsonl.d'));

    expect(ledger.query({}).map((row) => row.payload.n)).toEqual([1]);
    expect(ledger.skipped).toBe(0);
  });

  it('gives [] when the directory does not exist, or is empty', () => {
    const root = tempDir();

    expect(new Ledger(join(root, 'never-created')).query({})).toEqual([]);
    mkdirSync(join(root, 'empty'));
    expect(new Ledger(join(root, 'empty')).query({ event: 'spawn' })).toEqual([]);
  });

  it('ignores a since or until that is not a number, instead of hiding everything', () => {
    const ledger = new Ledger(tempDir());
    ledger.append(newRow({ payload: { n: 1 } }));

    expect(ledger.query({ since: Number.NaN, until: Number.NaN })).toHaveLength(1);
  });

  it('reads back what append wrote, in full, including a payload that carries a truncation marker', () => {
    const ledger = new Ledger(tempDir());
    const written = ledger.append(newRow({ payload: truncateLarge({ tool_name: 'Read', tool_response: 'w'.repeat(2 * MB) }) }));

    expect(ledger.query({ id: written.id })).toEqual([written]);
  });

  it('can append while another query has just read the file (rows are never lost or reordered)', () => {
    const ledger = new Ledger(tempDir());
    const a = ledger.append(newRow({ payload: { n: 1 } }));
    expect(ledger.query({})).toEqual([a]);
    const b = ledger.append(newRow({ payload: { n: 2 } }));

    expect(ledger.query({})).toEqual([b, a]);
  });

  it('writes lines that another reader of the file can split on newlines alone', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    ledger.append(newRow({ payload: { text: 'a\r\nb c d\ne' } }));
    ledger.append(newRow({ payload: { text: 'second' } }));

    const [file] = readdirSync(dir);
    const text = readFileSync(join(dir, file ?? ''), 'utf8');
    expect(text.split('\n')).toHaveLength(3);   // two rows and the empty string after the last newline
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// query: reading as little as it can (ruling R46)
// ---------------------------------------------------------------------------------------------------------------------

/** The names of the day files the code under test has opened for reading since `mark()`, in the order it opened them. */
function opened(dir: string): string[] {
  return vi
    .mocked(openSync)
    .mock.calls.map(([path]) => String(path))
    .filter((path) => path.startsWith(`${dir}/`) && path.endsWith('.jsonl'))
    .map((path) => path.slice(dir.length + 1));
}

function bytesRead(): number {
  return vi.mocked(readSync).mock.results.reduce((sum, result) => sum + (typeof result.value === 'number' ? result.value : 0), 0);
}

function mark(): void {
  vi.mocked(openSync).mockClear();
  vi.mocked(readSync).mockClear();
}

/** A ledger directory with a day file for each of `days` (October 2026), `perDay` rows in each, written in time order. */
function filledLedger(days: number[], perDay: number, over: (day: number, n: number) => Partial<LedgerRow> = () => ({})): { dir: string; ledger: Ledger } {
  const dir = tempDir();
  for (const day of days) {
    const lines = Array.from({ length: perDay }, (_, n) => {
      const at = new Date(2026, 9, day, 12, 0, 0).getTime() + n * 1000;
      return rawRow({ id: `01HZZ${String(day).padStart(2, '0')}ZZZZZZZZZZZZZZ${String(n).padStart(5, '0')}`, at, payload: { day, n }, ...over(day, n) });
    });
    writeFileSync(join(dir, `2026-10-${String(day).padStart(2, '0')}.jsonl`), `${lines.join('\n')}\n`);
  }
  return { dir, ledger: new Ledger(dir) };
}

describe('Ledger.query: stopping early', () => {
  it('reads the day files newest first and no more of them than the limit needs', () => {
    const { dir, ledger } = filledLedger([18, 19, 20, 21, 22], 10);

    mark();
    const three = ledger.query({ limit: 3 });
    const newestFileOnly = opened(dir);
    mark();
    const twelve = ledger.query({ limit: 12 });
    const twoFiles = opened(dir);
    mark();
    const all = ledger.query({ limit: 1000 });

    expect(three.map((row) => [row.payload.day, row.payload.n])).toEqual([[22, 9], [22, 8], [22, 7]]);
    expect(newestFileOnly).toEqual(['2026-10-22.jsonl']);
    expect(twelve).toHaveLength(12);
    expect(twoFiles).toEqual(['2026-10-22.jsonl', '2026-10-21.jsonl']);
    expect(all).toHaveLength(50);
    expect(opened(dir)).toEqual(['2026-10-22.jsonl', '2026-10-21.jsonl', '2026-10-20.jsonl', '2026-10-19.jsonl', '2026-10-18.jsonl']);
  });

  it('reads a file from its end, a chunk at a time, and stops at the limit: five rows of a 6 MB file cost one read', () => {
    const { dir, ledger } = filledLedger([22], 3000, () => ({ payload: { filler: 'p'.repeat(2000) } }));
    const size = readFileSync(join(dir, '2026-10-22.jsonl')).length;

    mark();
    const rows = ledger.query({ limit: 5 });

    expect(size).toBeGreaterThan(6 * 1024 * 1024);
    expect(rows.map((row) => row.id)).toEqual([2999, 2998, 2997, 2996, 2995].map((n) => `01HZZ22ZZZZZZZZZZZZZZ${String(n).padStart(5, '0')}`));
    expect(vi.mocked(readSync)).toHaveBeenCalledTimes(1);
    expect(bytesRead()).toBeLessThanOrEqual(CHUNK_BYTES);
  });

  it('applies the limit to the rows that match every filter: a repo that is quiet is found in the oldest file, a busy one in the newest', () => {
    const { dir, ledger } = filledLedger([18, 19, 20, 21, 22], 10, (day, n) => ({ repo: day === 18 && n % 5 === 0 ? 'Frontend/quiet' : 'Backend/busy' }));

    mark();
    const quiet = ledger.query({ repo: 'Frontend/quiet', limit: 5 });
    const filesForQuiet = opened(dir);
    mark();
    const busy = ledger.query({ repo: 'Backend/busy', limit: 4 });
    const filesForBusy = opened(dir);

    // the quiet repo has two rows, both in the oldest file: every file is read, newest first, and the rows are all there is
    expect(quiet.map((row) => [row.payload.day, row.payload.n])).toEqual([[18, 5], [18, 0]]);
    expect(filesForQuiet).toEqual(['2026-10-22.jsonl', '2026-10-21.jsonl', '2026-10-20.jsonl', '2026-10-19.jsonl', '2026-10-18.jsonl']);
    // the busy one has its four newest rows in the newest file, and nothing older is opened
    expect(busy.map((row) => [row.payload.day, row.payload.n])).toEqual([[22, 9], [22, 8], [22, 7], [22, 6]]);
    expect(filesForBusy).toEqual(['2026-10-22.jsonl']);
  });

  it('is a generator of the rows newest first, that reads no further than the rows asked of it (scan)', () => {
    const { dir, ledger } = filledLedger([20, 21, 22], 10);

    mark();
    const rows = ledger.scan({});
    expect(opened(dir)).toEqual([]);   // nothing is read until a row is asked for
    const first = rows.next().value;
    const afterOne = opened(dir);
    for (let i = 0; i < 10; i += 1) rows.next();   // the file of the 22nd has ten rows: this is the first of the 21st
    const afterEleven = opened(dir);
    rows.return(undefined);

    expect(first).toMatchObject({ payload: { day: 22, n: 9 } });
    expect(afterOne).toEqual(['2026-10-22.jsonl']);
    expect(afterEleven).toEqual(['2026-10-22.jsonl', '2026-10-21.jsonl']);
    expect(ledger.query({ limit: 1 })).toEqual([first]);
  });

  it('opens a file once for a scan and lets go of it when the scan is over, however it ends', () => {
    const { ledger } = filledLedger([21, 22], 5);
    mark();

    ledger.query({ limit: 2 });   // stops inside the first file
    for (const row of ledger.scan({})) {
      if (row.payload.n === 2) break;   // and so does this
    }
    ledger.query({});

    // an open file that was not closed would keep its descriptor: the suite would run out of them, and the numbers would show it
    expect(vi.mocked(openSync).mock.results.every((result) => typeof result.value === 'number')).toBe(true);
    expect(() => ledger.query({})).not.toThrow();
  });

  it('keeps counting what it skips in the files it read (a count of the latest scan)', () => {
    const dir = tempDir();
    writeFileSync(join(dir, '2026-10-22.jsonl'), `${rawRow({ id: '01HZZZZZZZZZZZZZZZZZZZZZZ1', at: new Date(2026, 9, 22, 12).getTime() })}\nnot json\n${rawRow({ id: '01HZZZZZZZZZZZZZZZZZZZZZZ2', at: new Date(2026, 9, 22, 13).getTime() })}\n`);
    const ledger = new Ledger(dir);

    const first = ledger.query({ limit: 1 });
    expect(ledger.skipped).toBe(0);   // the newest row was enough: the bad line was not reached
    const both = ledger.query({});

    expect(first).toHaveLength(1);
    expect(both).toHaveLength(2);
    expect(ledger.skipped).toBe(1);
  });

  it('reads a row that is longer than a chunk, and a file that is a single such row', () => {
    const huge = rawRow({ id: '01HZZZZZZZZZZZZZZZZZZZZZZ2', at: new Date(2026, 9, 22, 12).getTime(), payload: { text: 'é'.repeat(300_000) } });   // 600 KB
    const dir = tempDir();
    writeFileSync(join(dir, '2026-10-22.jsonl'), `${rawRow({ id: '01HZZZZZZZZZZZZZZZZZZZZZZ1', at: 1 })}\n${huge}\n`);
    writeFileSync(join(dir, '2026-10-21.jsonl'), `${huge.replace('ZZ2', 'ZZ3')}\n`);

    const rows = new Ledger(dir).query({});

    expect(Buffer.byteLength(huge)).toBeGreaterThan(2 * CHUNK_BYTES);
    expect(rows.map((row) => row.id)).toEqual(['01HZZZZZZZZZZZZZZZZZZZZZZ2', '01HZZZZZZZZZZZZZZZZZZZZZZ1', '01HZZZZZZZZZZZZZZZZZZZZZZ3']);
    expect((rows[0]?.payload.text as string).length).toBe(300_000);
  });
});

describe('Ledger.query: kind', () => {
  /** One row of each of the events that show on the feed, and some that do not, in a file of their own: the order in which they are written is the order of the list. */
  function mixed(): Ledger {
    const dir = tempDir();
    const rows: [string, Record<string, unknown>][] = [
      ['prompt', { text: 'a prompt', at: 1 }],                                         // 0  prompt
      ['hook.PostToolUse', { tool_name: 'Bash', tool_input: { description: 'x' } }],   // 1  nothing
      ['hook.PreToolUse', { tool_name: 'Bash', tool_input: { description: 'List' } }], // 2  tool
      ['hook.ConfigChange', { source: 'user_settings' }],                              // 3  nothing
      ['hook.Stop', {}],                                                               // 4  stop
      ['hook.UserPromptSubmit', { prompt: 'the same prompt again' }],                  // 5  nothing (the prompt row is its line)
      ['hook.PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/a' } }],     // 6  tool
      ['spawn', { type: 'researcher', description: 'Survey' }],                        // 7  subagent.start
      ['hook.PermissionRequest', { tool_name: 'Bash' }],                               // 8  permission
      ['hook.PostToolUse', { tool_name: 'Read' }],                                     // 9  nothing
    ];
    const ledger = new Ledger(dir);
    rows.forEach(([event, payload], n) => ledger.append({ event, sessionId: 's1', repo: n % 2 === 0 ? 'Backend/x' : 'Frontend/y', agentId: null, agentType: null, cliVersion: null, payload: { ...payload, n } }));
    return ledger;
  }
  const ns = (rows: LedgerRow[]): unknown[] => rows.map((row) => row.payload.n);

  it('gives only the rows that show on the feed with the kind, and counts nothing else toward the limit', () => {
    const ledger = mixed();

    expect(ns(ledger.query({ kind: 'tool' }))).toEqual([6, 2]);
    expect(ns(ledger.query({ kind: 'tool', limit: 1 }))).toEqual([6]);
    expect(ns(ledger.query({ kind: 'prompt' }))).toEqual([0]);   // the hook row of a prompt has no line, so it is not of the kind
    expect(ns(ledger.query({ kind: 'subagent.start' }))).toEqual([7]);
    expect(ns(ledger.query({ kind: 'permission' }))).toEqual([8]);
  });

  it('takes several kinds, and gives their rows in the order of the ledger', () => {
    const ledger = mixed();

    expect(ns(ledger.query({ kind: ['tool', 'prompt'] }))).toEqual([6, 2, 0]);
    expect(ns(ledger.query({ kind: ['stop', 'permission', 'subagent.start'], limit: 2 }))).toEqual([8, 7]);
    expect(ns(ledger.query({ kind: ['tool'] }))).toEqual([6, 2]);
  });

  it('gives every row that shows on the feed for the list of all kinds, and none for a kind nobody has or for no kind at all', () => {
    const ledger = mixed();

    expect(ns(ledger.query({ kind: ACTIVITY_KINDS }))).toEqual([8, 7, 6, 4, 2, 0]);
    expect(ns(ledger.query({ kind: 'nonsense' }))).toEqual([]);
    expect(ns(ledger.query({ kind: 'session.end' }))).toEqual([]);
    expect(ns(ledger.query({ kind: [] }))).toEqual([]);
    expect(ns(ledger.query({}))).toEqual([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);   // without a kind it is the ledger: every row
  });

  it('combines with the other filters', () => {
    const ledger = mixed();

    expect(ns(ledger.query({ kind: ACTIVITY_KINDS, repo: 'Backend/x' }))).toEqual([8, 6, 4, 2, 0]);
    expect(ns(ledger.query({ kind: ACTIVITY_KINDS, repo: 'Frontend/y' }))).toEqual([7]);
    expect(ns(ledger.query({ kind: 'tool', event: 'hook.PreToolUse', repo: 'Backend/x', limit: 1 }))).toEqual([6]);
    expect(ns(ledger.query({ kind: 'tool', sessionId: 'nobody' }))).toEqual([]);
  });

  it('has the SubagentStop of an agent that names no type in the ledger, in full, and not among the rows of the kind subagent.stop (ruling R57)', () => {
    const ledger = new Ledger(tempDir());
    const stops: [Record<string, unknown>, string | null][] = [
      [{ agent_id: 'a1', agent_type: 'Explore' }, 'Explore'],
      [{ agent_id: 'a9', agent_type: '', agent_transcript_path: '/x/agent-a9.jsonl', last_assistant_message: 'Reading the retry code' }, null],
      [{ agent_id: 'a2', agent_type: 'reviewer' }, 'reviewer'],
    ];
    stops.forEach(([payload, agentType], n) => ledger.append({ event: 'hook.SubagentStop', sessionId: 's1', repo: 'Backend/x', agentId: String(payload.agent_id), agentType, cliVersion: null, payload: { ...payload, n } }));

    expect(ns(ledger.query({ event: 'hook.SubagentStop' }))).toEqual([2, 1, 0]);
    expect(ledger.query({ event: 'hook.SubagentStop' })[1]?.payload).toEqual({ ...stops[1]?.[0], n: 1 });
    expect(ns(ledger.query({ kind: 'subagent.stop' }))).toEqual([2, 0]);
    expect(ns(ledger.query({ kind: ACTIVITY_KINDS }))).toEqual([2, 0]);
    expect(ns(ledger.query({ kind: 'subagent.stop', limit: 2 }))).toEqual([2, 0]);   // the row without a line does not take a place of the limit
  });

  it('lists the kinds a row can have, all of them, and the ones the projection never gives are not there', () => {
    const seen = new Set<string>();
    const rows: [string, Record<string, unknown>, Partial<LedgerRow>?][] = [
      ['prompt', { text: 'x' }],
      ['hook.PreToolUse', { tool_name: 'Bash' }],
      ['hook.PostToolUseFailure', {}],
      ['hook.PermissionRequest', {}],
      ['hook.PermissionDenied', {}],
      ['spawn', {}],
      ['hook.SubagentStop', { agent_type: 'Explore' }],
      ['hook.Stop', {}],
      ['hook.Notification', {}],
      ['hook.SessionStart', {}],
      ['hook.SessionEnd', {}],
      ['hook.UserPromptSubmit', { prompt: 'x', agent_id: 'a1' }, { agentId: 'a1' }],
      ['glossary.proposed', { term: 'zip root' }],
      ['kb.written', { title: 'Zip it' }],
      ['notify.sent', { text: 'waiting' }],
    ];
    for (const [event, payload, over] of rows) {
      const kind = toActivity({ v: 1, id: ID, at: AT, event, sessionId: 's1', repo: 'r', agentId: null, agentType: null, cliVersion: null, payload, ...over })?.kind;
      if (kind !== undefined) seen.add(kind);
    }

    expect([...seen].toSorted()).toEqual([...ACTIVITY_KINDS].toSorted());
  });
});

describe('Ledger.query: a row by its id', () => {
  it('stops at the first match: an id is the id of one row', () => {
    const { dir, ledger } = filledLedger([20, 21, 22], 10);
    const wanted = '01HZZ22ZZZZZZZZZZZZZZ00005';

    mark();
    const rows = ledger.query({ id: wanted });
    const files = opened(dir);
    const scanned = [...ledger.scan({ id: wanted })];

    expect(rows.map((row) => row.id)).toEqual([wanted]);
    expect(scanned.map((row) => row.id)).toEqual([wanted]);
    expect(files).toEqual(['2026-10-22.jsonl']);
    expect(bytesRead()).toBeLessThanOrEqual(2 * CHUNK_BYTES);
  });

  it('opens at most the files of the window it is given: the day of the time it is asked about, and a day on each side', () => {
    const days = Array.from({ length: 20 }, (_, i) => i + 1);
    const { dir, ledger } = filledLedger(days, 5);
    const at = new Date(2026, 9, 10, 12, 0, 2).getTime();   // the third row of the 10th
    const DAY = 86_400_000;

    mark();
    const found = ledger.query({ id: '01HZZ10ZZZZZZZZZZZZZZ00002', since: at - DAY, until: at + DAY });
    const files = opened(dir);
    mark();
    const missing = ledger.query({ id: '01HZZ10ZZZZZZZZZZZZZZ09999', since: at - DAY, until: at + DAY });
    const filesForMissing = opened(dir);

    expect(found.map((row) => row.payload.n)).toEqual([2]);
    // newest first: the 12th and the 11th are in the window, and the row is in the file of the 10th
    expect(files).toEqual(['2026-10-12.jsonl', '2026-10-11.jsonl', '2026-10-10.jsonl']);
    expect(missing).toEqual([]);
    expect(filesForMissing).toEqual(['2026-10-12.jsonl', '2026-10-11.jsonl', '2026-10-10.jsonl', '2026-10-09.jsonl', '2026-10-08.jsonl']);
  });
});

describe('Ledger.query: the files of a window', () => {
  const DAY = 86_400_000;

  it('takes a day on each side of the days of since and until, because a file is named by the date the writer saw when it wrote the row', () => {
    const { dir, ledger } = filledLedger([3, 4, 5, 6, 7, 8, 9, 10], 1);
    const at = (day: number): number => new Date(2026, 9, day, 12).getTime();

    mark();
    ledger.query({ since: at(6), until: at(7) });

    expect(opened(dir)).toEqual(['2026-10-08.jsonl', '2026-10-07.jsonl', '2026-10-06.jsonl', '2026-10-05.jsonl']);
    mark();
    ledger.query({ since: at(9) });
    expect(opened(dir)).toEqual(['2026-10-10.jsonl', '2026-10-09.jsonl', '2026-10-08.jsonl']);
    mark();
    ledger.query({ until: at(4) });
    expect(opened(dir)).toEqual(['2026-10-05.jsonl', '2026-10-04.jsonl', '2026-10-03.jsonl']);
  });

  it('finds a row that is in the file of the day before or after its own date (written under another time zone), and only rows of the times asked for', () => {
    const dir = tempDir();
    const justAfterMidnight = new Date(2026, 9, 22, 0, 30).getTime();
    const justBeforeMidnight = new Date(2026, 9, 21, 23, 30).getTime();
    // each row sits in the file of the other day, as a writer in another zone would have put it
    writeFileSync(join(dir, '2026-10-21.jsonl'), `${rawRow({ id: '01HZZZZZZZZZZZZZZZZZZZZZZ1', at: justAfterMidnight, payload: { n: 1 } })}\n`);
    writeFileSync(join(dir, '2026-10-22.jsonl'), `${rawRow({ id: '01HZZZZZZZZZZZZZZZZZZZZZZ2', at: justBeforeMidnight, payload: { n: 2 } })}\n`);
    const ledger = new Ledger(dir);

    expect(ledger.query({ since: justAfterMidnight, until: justAfterMidnight + 1000 }).map((row) => row.payload.n)).toEqual([1]);
    expect(ledger.query({ since: justBeforeMidnight - 1000, until: justBeforeMidnight }).map((row) => row.payload.n)).toEqual([2]);
    expect(ledger.query({ since: justAfterMidnight - DAY, until: justAfterMidnight }).map((row) => row.payload.n)).toEqual([2, 1]);
    expect(ledger.query({ since: justAfterMidnight + 1000 }).map((row) => row.payload.n)).toEqual([]);   // the rows are found, but not out of their time
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// toActivity
// ---------------------------------------------------------------------------------------------------------------------

const ID = '01M5HPK76CYP65E01BRD5J9R1J';
const AT = 1_792_650_000_000;

function row(event: string, payload: Record<string, unknown> = {}, over: Partial<LedgerRow> = {}): LedgerRow {
  return { v: 1, id: ID, at: AT, event, sessionId: 's1', repo: 'Backend/x', agentId: null, agentType: null, cliVersion: '2.1.308', payload, ...over };
}

describe('toActivity: glossary, kb and notify rows', () => {
  const shown = (event: string, payload: Record<string, unknown>) => {
    const activity = toActivity(row(event, payload));
    return activity === null ? null : [activity.kind, activity.summary];
  };

  it('projects the glossary events, the term from the row or its entry', () => {
    expect(shown('glossary.proposed', { slug: 'zip-root', term: 'zip root' })).toEqual(['glossary', 'Proposed term: zip root']);
    expect(shown('glossary.approved', { slug: 'zip-root', entry: { term: 'Zip root' } })).toEqual(['glossary', 'Approved term: Zip root']);
    expect(shown('glossary.rejected', { slug: 'zip-root', reason: null })).toEqual(['glossary', 'Rejected term: zip-root']);
    expect(shown('glossary.updated', { slug: 'zip-root', status: 'active', entry: { term: 'Zip root' } })).toEqual(['glossary', 'Updated term: Zip root']);
    expect(shown('glossary.updated', { slug: 'zip-root', status: 'retired', entry: { term: 'Zip root' } })).toEqual(['glossary', 'Retired term: Zip root']);
  });

  it('projects an injection only at SessionStart; a subagent injection stays in the ledger', () => {
    expect(shown('glossary.injected', { mode: 'SessionStart', slugs: ['a', 'b', 'c'], bytes: 1234 })).toEqual(['glossary', 'Injected 3 entries (1234 chars)']);
    expect(shown('glossary.injected', { mode: 'SubagentStart', slugs: ['a'], bytes: 10 })).toBeNull();
  });

  it('projects the kb events, and leaves kb.surfaced and kb.updated in the ledger', () => {
    expect(shown('kb.written', { id: 'n1', title: 'Zip the build' })).toEqual(['kb', 'Note: Zip the build']);
    expect(shown('kb.confirmed', { id: 'n1', sessionId: null })).toEqual(['kb', 'Confirmed note n1']);
    expect(shown('kb.retired', { id: 'n1', by: 'board' })).toEqual(['kb', 'Retired note n1']);
    expect(shown('kb.promoted', { id: 'n1', slug: 'zip-root', file: 'f.json' })).toEqual(['kb', 'Promoted note to glossary: zip-root']);
    expect(shown('kb.surfaced', { note_ids: ['n1'] })).toBeNull();
    expect(shown('kb.updated', { id: 'n1' })).toBeNull();
  });

  it('projects notify.sent', () => {
    expect(shown('notify.sent', { kind: 'waiting', text: 'Session x is waiting' })).toEqual(['notify', 'Notified: Session x is waiting']);
  });
});

describe('toActivity', () => {
  // The prompt a person types is in the ledger twice: the hook row, and the `prompt` row that is read from the transcript. The feed has one
  // line for it, from the transcript row (ruling R44); the hook row stays in the ledger, untouched, and is not a second line.
  it('gives nothing for hook.UserPromptSubmit of the person: its feed line is the prompt row from the transcript', () => {
    const prompt = 'Why do hydrate tasks keep failing? '.repeat(10);

    expect(toActivity(row('hook.UserPromptSubmit', { prompt }))).toBeNull();
    expect(toActivity(row('hook.UserPromptSubmit', { prompt: 'fix the tests' }, { agentId: null }))).toBeNull();
    expect(toActivity(row('hook.UserPromptSubmit', { prompt, agent_id: '' }, { agentId: '' }))).toBeNull();
  });

  it('puts a prompt row and the hook row of the same prompt on the feed once, as the prompt row', () => {
    const prompt = 'Why do hydrate tasks keep failing?';
    const rows = [row('hook.UserPromptSubmit', { prompt }), row('prompt', { text: prompt, at: AT }, { id: '01M5HPK76CYP65E01BRD5J9R1K' })];

    const lines = rows.flatMap((one) => toActivity(one) ?? []);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: 'prompt', summary: prompt, ledgerId: '01M5HPK76CYP65E01BRD5J9R1K' });
  });

  // What the harness writes reaches the hook too (ruling R59): a subagent's hand-back or a message of another session, the notification of a finished task.
  // No row of that kind has carried an agent_id, so the feed had a line of "Subagent reported: ..." for none of them, and it has a line for none of them
  // now, with an agent_id or without: the rows stay in the ledger, in full.
  it('gives nothing for a hook.UserPromptSubmit that the harness wrote, nor for one with an agent id', () => {
    const notification = '<task-notification>\n<task-id>a0882ca673569764f</task-id>\n<status>completed</status>\n</task-notification>';
    const handBack = '<agent-message from="ab588ba00187d6359">\n[Subagent hand-back] The report follows:\n  Status: DONE\n</agent-message>';

    expect(toActivity(row('hook.UserPromptSubmit', { prompt: notification }))).toBeNull();
    expect(toActivity(row('hook.UserPromptSubmit', { prompt: handBack }))).toBeNull();
    expect(toActivity(row('hook.UserPromptSubmit', { prompt: 'Found three retry sites.', agent_id: 'a1' }, { agentId: 'a1' }))).toBeNull();
    expect(toActivity(row('hook.UserPromptSubmit', { prompt: 'done', agent_id: 'a1' }))).toBeNull();
    expect(toActivity(row('hook.UserPromptSubmit', { agent_id: 'a1' }, { agentId: 'a1' }))).toBeNull();
    expect(toActivity(row('hook.UserPromptSubmit', {}))).toBeNull();
  });

  it('maps hook.PreToolUse to kind tool, "Running <tool>: <summary>", with the store\'s summary rule', () => {
    const line = (tool: string, input: unknown): string | undefined => toActivity(row('hook.PreToolUse', { tool_name: tool, tool_input: input }))?.summary;

    expect(toActivity(row('hook.PreToolUse', { tool_name: 'Bash', tool_input: { description: 'List files' } }))?.kind).toBe('tool');
    expect(line('Bash', { description: 'List files', command: 'ls -la' })).toBe('Running Bash: List files');
    expect(line('Agent', { description: 'Survey the code', prompt: 'long' })).toBe('Running Agent: Survey the code');
    expect(line('Read', { file_path: '/a/b.ts' })).toBe('Running Read: /a/b.ts');
    expect(line('Edit', { file_path: '/a/c.ts', old_string: 'x' })).toBe('Running Edit: /a/c.ts');
    expect(line('Write', { file_path: '/a/d.ts', content: 'x' })).toBe('Running Write: /a/d.ts');
    expect(line('MultiEdit', { file_path: '/a/e.ts' })).toBe('Running MultiEdit: /a/e.ts');
    expect(line('Grep', { pattern: 'x' })).toBe('Running Grep');
    expect(line('Bash', { command: 'ls' })).toBe('Running Bash: ls');   // a command stands in for the description it has not got (as in a transcript)
    expect(line('NotebookEdit', { notebook_path: '/a/f.ipynb' })).toBe('Running NotebookEdit: /a/f.ipynb');
    expect(line('Bash', undefined)).toBe('Running Bash');
    expect(line('Bash', 'not an object')).toBe('Running Bash');
    expect(line('Bash', { description: 'two\nlines' })).toBe('Running Bash: two lines');
    // A row whose large member was cut, as the ledger cuts a Write of 2 MB, still names the file.
    expect(line('Write', { file_path: '/x/y.ts', content: { truncated: true, bytes: 2_097_152, sha256: 'ab12' } })).toBe('Running Write: /x/y.ts');
    expect(line('Bash', { description: 'Write the file', command: { truncated: true, bytes: 60_000, sha256: 'ab12' } })).toBe('Running Bash: Write the file');
  });

  it('gives nothing for a tool call that names no tool', () => {
    expect(toActivity(row('hook.PreToolUse', { tool_input: { description: 'x' } }))).toBeNull();
    expect(toActivity(row('hook.PreToolUse', { tool_name: '' }))).toBeNull();
  });

  it('maps hook.PostToolUse to nothing: the Pre row already shows the call', () => {
    expect(toActivity(row('hook.PostToolUse', { tool_name: 'Bash', tool_input: { description: 'List files' } }))).toBeNull();
  });

  it('maps hook.PostToolUseFailure to kind tool, "<tool> failed"', () => {
    const activity = toActivity(row('hook.PostToolUseFailure', { tool_name: 'Bash', error: 'exit 1' }));

    expect(activity?.kind).toBe('tool');
    expect(activity?.summary).toBe('Bash failed');
    expect(toActivity(row('hook.PostToolUseFailure', {}))?.summary).toBe('Tool failed');
  });

  it('maps hook.PermissionRequest to kind permission, "Needs permission: <tool> <summary>"', () => {
    const asked = toActivity(row('hook.PermissionRequest', { tool_name: 'Bash', tool_input: { description: 'Push the branch' } }));

    expect(asked?.kind).toBe('permission');
    expect(asked?.summary).toBe('Needs permission: Bash Push the branch');
    expect(toActivity(row('hook.PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: '/a/b.ts' } }))?.summary).toBe('Needs permission: Edit /a/b.ts');
    expect(toActivity(row('hook.PermissionRequest', { tool_name: 'WebFetch', tool_input: { url: 'https://x' } }))?.summary).toBe('Needs permission: WebFetch');
    expect(toActivity(row('hook.PermissionRequest', {}))?.summary).toBe('Needs permission');
    // a question asks: its line says what
    expect(toActivity(row('hook.PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ header: 'Ship order' }] } }))?.summary).toBe('Asking you: Ship order');
    expect(toActivity(row('hook.PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: { plan: '# Plan' } }))?.summary).toBe('Asking you: plan approval');
  });

  it('maps hook.PermissionDenied to kind permission, "Permission denied: <tool>"', () => {
    const activity = toActivity(row('hook.PermissionDenied', { tool_name: 'Bash', tool_input: { description: 'x' } }));

    expect(activity?.kind).toBe('permission');
    expect(activity?.summary).toBe('Permission denied: Bash');
    expect(toActivity(row('hook.PermissionDenied', {}))?.summary).toBe('Permission denied');
  });

  // A subagent that starts has the `spawn` row written when its Agent call is read from the transcript: that is its feed line, with the
  // model and the description. The hook row of its start is the same event, again, and stays in the ledger without a line (ruling R44).
  it('gives nothing for hook.SubagentStart: its feed line is the spawn row from the transcript', () => {
    expect(toActivity(row('hook.SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }, { agentId: 'a1', agentType: 'Explore' }))).toBeNull();
    expect(toActivity(row('hook.SubagentStart', { agent_id: 'a1' }))).toBeNull();
    expect(toActivity(row('hook.SubagentStart', {}))).toBeNull();
  });

  it('maps hook.SubagentStop of an agent that names its type to subagent.stop, "Subagent finished: <type>"', () => {
    const stopped = toActivity(row('hook.SubagentStop', { agent_id: 'a1', agent_type: 'Explore' }, { agentId: 'a1', agentType: 'Explore' }));

    expect(stopped?.kind).toBe('subagent.stop');
    expect(stopped?.summary).toBe('Subagent finished: Explore');
    expect(toActivity(row('hook.SubagentStop', { agent_type: 'Plan' }))?.summary).toBe('Subagent finished: Plan');                  // the type of the payload
    expect(toActivity(row('hook.SubagentStop', {}, { agentType: 'reviewer' }))?.summary).toBe('Subagent finished: reviewer');       // or, when it has none, of the row
  });

  // Ruling R57 (the feed side): Claude Code ends short agents of its own that no SubagentStart, Agent call or transcript ever showed, and the store makes
  // no subagent of them. Their Stop names no agent_type (447 of them are in one ledger), and a feed line "Subagent finished" for each said nothing of any agent.
  it('gives nothing for hook.SubagentStop of an agent that names no type: the board has no subagent of it either', () => {
    const real = {
      agent_id: 'aaad769c6d641055d',
      agent_type: '',
      agent_transcript_path: '/Users/meet/.claude/projects/-x/s1/subagents/agent-aaad769c6d641055d.jsonl',
      last_assistant_message: 'Checking the normalization',
      background_tasks: [{ id: 'ac4d2d2300a7e309b', type: 'subagent', status: 'running', description: 'Review Task 3', agent_type: 'reviewer' }],
    };

    for (const payload of [real, {}, { agent_id: 'a1' }, { agent_type: '' }, { agent_type: '   ' }, { agent_type: 7 }, { agent_type: null }, { agent_type: {} }]) {
      expect(toActivity(row('hook.SubagentStop', payload, { agentId: 'a1' })), JSON.stringify(payload)).toBeNull();
    }
    expect(toActivity({ ...row('hook.SubagentStop', real), payload: 'not an object' as unknown as Record<string, unknown> })).toBeNull();
  });

  it('puts a spawn row and the hook row of the same start on the feed once, as the spawn row', () => {
    const rows = [
      row('hook.SubagentStart', { agent_id: 'a1', agent_type: 'reviewer' }, { agentId: 'a1', agentType: 'reviewer' }),
      row('spawn', { toolUseId: 'toolu_1', type: 'reviewer', model: 'claude-opus-5-5', description: 'Review the retry fix' }, { id: '01M5HPK76CYP65E01BRD5J9R1K', agentType: 'reviewer' }),
    ];

    const lines = rows.flatMap((one) => toActivity(one) ?? []);

    expect(lines.map((line) => [line.kind, line.summary])).toEqual([['subagent.start', 'Spawned reviewer (claude-opus-5-5): Review the retry fix']]);
  });

  it('maps hook.Stop to kind stop, "Turn ended"', () => {
    const activity = toActivity(row('hook.Stop', { stop_hook_active: false }));

    expect(activity?.kind).toBe('stop');
    expect(activity?.summary).toBe('Turn ended');
  });

  it('maps hook.Notification to kind notification, with the first 120 characters of the message', () => {
    const message = 'Claude needs your permission to use Bash and then some more words so that the line is longer than one hundred and twenty characters.';

    const activity = toActivity(row('hook.Notification', { message, notification_type: 'permission_prompt' }));

    expect(activity?.kind).toBe('notification');
    expect(activity?.summary).toBe(`${message.slice(0, 119)}…`);
    expect(toActivity(row('hook.Notification', { message: 'Claude is waiting for your input' }))?.summary).toBe('Claude is waiting for your input');
    expect(toActivity(row('hook.Notification', {}))?.summary).toBe('Notification');
  });

  it('maps hook.SessionStart and hook.SessionEnd to session.start and session.end', () => {
    const started = toActivity(row('hook.SessionStart', { source: 'startup' }));
    const ended = toActivity(row('hook.SessionEnd', { reason: 'logout' }));

    expect(started?.kind).toBe('session.start');
    expect(started?.summary).toBe('Session started');
    expect(ended?.kind).toBe('session.end');
    expect(ended?.summary).toBe('Session ended: logout');
    expect(toActivity(row('hook.SessionEnd', {}))?.summary).toBe('Session ended');
  });

  it('reads the source of a hook.SessionStart: startup, resume, clear or compact', () => {
    const line = (payload: Record<string, unknown>): string | undefined => toActivity(row('hook.SessionStart', payload))?.summary;

    expect(line({ source: 'startup' })).toBe('Session started');
    expect(line({ source: 'resume' })).toBe('Session resumed');
    expect(line({ source: 'clear' })).toBe('Session cleared');
    expect(line({ source: 'compact' })).toBe('Session compacted');
    // a source nobody knows yet is named; none, or one that is not text, is a plain start
    expect(line({ source: 'fork' })).toBe('Session started (fork)');
    expect(line({ source: 'a very long\nsource '.repeat(20) })).toMatch(/^Session started \(a very long source a very long/);
    expect(line({})).toBe('Session started');
    expect(line({ source: '' })).toBe('Session started');
    expect(line({ source: 7 })).toBe('Session started');
    expect(toActivity(row('hook.SessionStart', { source: 'resume' }))?.kind).toBe('session.start');
  });

  it('maps a spawn row to subagent.start, "Spawned <type> (<model>): <description>" when the model is known', () => {
    const payload = {
      toolUseId: 'toolu_1',
      type: 'researcher',
      description: 'Survey hydrate retry behaviour',
      prompt: 'Read the orchestrator and report.',
      model: 'claude-haiku-4-5-20251001',
      status: 'running',
      startedAt: AT,
      finishedAt: null,
    };

    const activity = toActivity(row('spawn', payload, { agentId: 'a5c2', agentType: 'researcher' }));

    expect(activity).toEqual({
      id: ID,
      ledgerId: ID,
      at: AT,
      sessionId: 's1',
      repo: 'Backend/x',
      kind: 'subagent.start',
      summary: 'Spawned researcher (claude-haiku-4-5-20251001): Survey hydrate retry behaviour',
    });
  });

  it('maps a spawn row to "Spawned <type>: <description>" when the model is unknown (null, missing, empty, or not a string)', () => {
    const base = { type: 'researcher', description: 'Survey hydrate retry behaviour' };
    const expected = 'Spawned researcher: Survey hydrate retry behaviour';

    expect(toActivity(row('spawn', { ...base, model: null }))?.summary).toBe(expected);
    expect(toActivity(row('spawn', base))?.summary).toBe(expected);
    expect(toActivity(row('spawn', { ...base, model: '' }))?.summary).toBe(expected);
    expect(toActivity(row('spawn', { ...base, model: 7 }))?.summary).toBe(expected);
    expect(toActivity(row('spawn', { ...base, model: null }))?.kind).toBe('subagent.start');
  });

  it('falls back to the row\'s agent type for a spawn with no type, and leaves out a missing description', () => {
    expect(toActivity(row('spawn', { description: 'Find X' }, { agentType: 'Explore' }))?.summary).toBe('Spawned Explore: Find X');
    expect(toActivity(row('spawn', {}))?.summary).toBe('Spawned subagent');
    expect(toActivity(row('spawn', { type: 'Explore', model: 'claude-haiku-4-5' }))?.summary).toBe('Spawned Explore (claude-haiku-4-5)');
  });

  it('maps a prompt row (from a transcript) to kind prompt, with the first 120 characters of its text', () => {
    const text = 'Why do hydrate tasks keep failing? '.repeat(10);

    const activity = toActivity(row('prompt', { text, at: AT }));

    expect(activity?.kind).toBe('prompt');
    expect(activity?.summary).toBe(`${text.slice(0, 119)}…`);
    expect(toActivity(row('prompt', { text: '' }))).toBeNull();
  });

  describe('a prompt row whose text was over 32 KB', () => {
    const big = `${'Z'.repeat(40 * 1024)}`;
    const append = (payload: Record<string, unknown>): LedgerRow =>
      new Ledger(tempDir()).append({ event: 'prompt', sessionId: 's1', repo: 'Backend/x', agentId: null, agentType: null, cliVersion: null, payload });

    it('says how large the prompt was, "Prompt (<n> KB)", when the row has nothing of the text left', () => {
      const written = append({ text: big, at: AT });
      expect(written.payload.text).toMatchObject({ truncated: true, bytes: 40_960 });

      const activity = toActivity(written);

      expect(activity).toMatchObject({ kind: 'prompt', ledgerId: written.id, sessionId: 's1', repo: 'Backend/x', summary: 'Prompt (40 KB)' });
    });

    it('rounds the size to a whole number of KB, and counts bytes, not characters', () => {
      const size = (bytes: number): string | undefined => toActivity(row('prompt', { text: { truncated: true, bytes, sha256: 'ab12' }, at: AT }))?.summary;

      expect(size(32_769)).toBe('Prompt (32 KB)');
      expect(size(33_000)).toBe('Prompt (32 KB)');
      expect(size(33_800)).toBe('Prompt (33 KB)');
      expect(size(2 * 1024 * 1024)).toBe('Prompt (2048 KB)');
      expect(toActivity(append({ text: 'é'.repeat(20_000), at: AT }))?.summary).toBe('Prompt (39 KB)');   // 40,000 bytes of 20,000 characters
    });

    it('adds the first 120 characters when the row kept a preview beside the marker', () => {
      const written = append(promptPayload(big, AT));

      expect(written.payload.text).toMatchObject({ truncated: true, bytes: 40_960 });
      expect(written.payload.preview).toBe(`${'Z'.repeat(119)}…`);
      expect(toActivity(written)?.summary).toBe(`Prompt (40 KB): ${'Z'.repeat(119)}…`);
    });

    it('puts the preview on one line, and cuts it at 120 characters', () => {
      const messy = `${'line one\n\n\tline   two '.repeat(5000)}`;
      const written = append(promptPayload(messy, AT));

      const summary = toActivity(written)?.summary ?? '';

      expect(summary).toMatch(/^Prompt \(\d+ KB\): line one line two line one/);
      expect(summary).not.toMatch(/[\n\t]/);
      expect(summary.replace(/^Prompt \(\d+ KB\): /, '')).toHaveLength(120);
    });

    it('is a line like any other: nothing is lost when the preview is not there, and a preview alone is no prompt', () => {
      expect(toActivity(row('prompt', { text: { truncated: true, bytes: 40_960, sha256: 'ab12' }, at: AT }))?.summary).toBe('Prompt (40 KB)');
      expect(toActivity(row('prompt', { text: { truncated: true, bytes: 40_960, sha256: 'ab12' }, preview: '', at: AT }))?.summary).toBe('Prompt (40 KB)');
      expect(toActivity(row('prompt', { text: { truncated: true, bytes: 40_960, sha256: 'ab12' }, preview: 7, at: AT }))?.summary).toBe('Prompt (40 KB)');
      expect(toActivity(row('prompt', { text: { truncated: true, bytes: 40_960, sha256: 'ab12' }, preview: 'Start of it', at: AT }))?.summary).toBe('Prompt (40 KB): Start of it');
      expect(toActivity(row('prompt', { preview: 'Start of it', at: AT }))).toBeNull();
      expect(toActivity(row('prompt', { text: { bytes: 40_960 }, at: AT }))).toBeNull();   // not a marker
      expect(toActivity(row('prompt', { text: { truncated: true, bytes: 'many' }, at: AT }))).toBeNull();
    });

    it('does not look at a preview when the text is there', () => {
      expect(toActivity(row('prompt', { text: 'short prompt', preview: 'something else', at: AT }))?.summary).toBe('short prompt');
    });

    it('promptPayload keeps a preview only for a text that was cut, and cuts the text as every large field is', () => {
      const small = promptPayload('fix the retry', AT);

      expect(small).toEqual({ text: 'fix the retry', at: AT });
      expect(promptPayload('x'.repeat(32 * 1024), AT)).toEqual({ text: 'x'.repeat(32 * 1024), at: AT });   // at the limit, not over it
      expect(promptPayload(big, AT)).toEqual({
        text: { truncated: true, bytes: 40_960, sha256: createHash('sha256').update(big).digest('hex') },
        at: AT,
        preview: `${'Z'.repeat(119)}…`,
      });
      expect(Object.keys(promptPayload(big, AT))).toEqual(['text', 'at', 'preview']);
    });
  });

  it('gives nothing for every ledger-only hook, a decision row, and a name nobody knows', () => {
    for (const event of [
      'hook.ConfigChange',
      'hook.PreCompact',
      'hook.PostCompact',
      'hook.PreModelSwitch',
      'hook.PostModelSwitch',
      'hook.UserPromptExpansion',
      'hook.TaskCreated',
      'hook.TaskCompleted',
      'hook.StopFailure',
      'hook.Elicitation',
      'hook.ElicitationResult',
      'hook.InstructionsLoaded',
      'hook.CwdChanged',
      'hook.Unknown',
      'hook.SomethingNew',
      'decision.asked',
      'glossary.injected',
      'UserPromptSubmit',   // the bare name is not a ledger event
      '',
    ]) {
      expect(toActivity(row(event, { tool_name: 'Bash', prompt: 'x', message: 'y' })), event).toBeNull();
    }
  });

  it('turns a missing session or repo into an empty string, and survives a payload that is not an object', () => {
    const activity = toActivity(row('hook.Stop', {}, { sessionId: null, repo: null }));

    expect(activity?.sessionId).toBe('');
    expect(activity?.repo).toBe('');
    expect(toActivity({ ...row('hook.Stop'), payload: null as unknown as Record<string, unknown> })?.summary).toBe('Turn ended');
    expect(toActivity({ ...row('hook.PreToolUse'), payload: 'text' as unknown as Record<string, unknown> })).toBeNull();
  });

  it('uses the ledger row id as both id and ledgerId, and the row time as at', () => {
    const activity = toActivity(row('hook.Stop', {}, { id: '01HZZZZZZZZZZZZZZZZZZZZZZ1', at: 12_345 }));

    expect(activity?.id).toBe('01HZZZZZZZZZZZZZZZZZZZZZZ1');
    expect(activity?.ledgerId).toBe('01HZZZZZZZZZZZZZZZZZZZZZZ1');
    expect(activity?.at).toBe(12_345);
  });
});
