import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JobInfo } from '../../src/sources/jobs';
import { readJobs } from '../../src/sources/jobs';
import { useTempDirs } from '../helpers/temp';

// Node promises no order for readdirSync (it only tends to list in name order), so every directory is listed backwards here.
// readJobs has to sort the names itself for its results to be deterministic, and the order test below fails if it does not.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readdirSync = (...args: Parameters<typeof actual.readdirSync>) => actual.readdirSync(...args).toReversed();
  return { ...actual, readdirSync };
});

// Mirrors ~/.claude/jobs: one directory per job, each holding a state.json (abc123 is the only job here), next to things
// that are not jobs. def456/ has a timeline.jsonl but no state.json, tmp/ is a directory without one, and pins.json,
// state.json and timeline.jsonl are plain files beside the job directories. The top-level state.json is deliberately also
// shaped like a job (it has a string sessionId), like the .key fixture of the registry test, so a readJobs that opened it
// would return a second entry.
const fixtureDir = fileURLToPath(new URL('../fixtures/jobs', import.meta.url));
const fixtureSessionId = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';

// Every state.json that jobIn() writes gets this mtime, in the seconds that utimesSync takes, so a test that falls back to
// the mtime can say exactly what it expects. It sits 0.75 ms past MTIME_MS, so such a test only passes when readJobs floors
// the mtime to a whole ms. (APFS and ext4 keep sub-ms mtimes; a file system with coarser ones would need another pin.)
const MTIME_SECONDS = 1_790_100_000.45675;
const MTIME_MS = 1_790_100_000_456;


const tempDir = useTempDirs('taskmaster-jobs-');

afterEach(() => {
});

/** Writes <dir>/<id>/state.json (an object as JSON, a string as it is) and gives it the mtime above. */
function jobIn(dir: string, id: string, state: unknown): void {
  mkdirSync(join(dir, id), { recursive: true });
  const file = join(dir, id, 'state.json');
  writeFileSync(file, typeof state === 'string' ? state : JSON.stringify(state));
  utimesSync(file, MTIME_SECONDS, MTIME_SECONDS);
}

/** One field of every job, looked up by sessionId. */
function field<K extends keyof JobInfo>(jobs: Map<string, JobInfo>, key: K): Record<string, JobInfo[K]> {
  return Object.fromEntries([...jobs].map(([sessionId, job]) => [sessionId, job[key]]));
}

describe('readJobs', () => {
  it('returns the fixture job keyed by its sessionId, with result from output.result and the unknown cwd key dropped', () => {
    const jobs = readJobs(fixtureDir);

    // The whole object is compared: the fixture carries a cwd that JobInfo does not have, so a leaked key would fail this.
    expect(jobs.get(fixtureSessionId)).toEqual({
      id: 'abc123', // the directory name; the key is the sessionId
      sessionId: fixtureSessionId,
      state: 'done',
      detail: 'Login test fixed, suite green',
      result: 'Fixed the flaky login test.\nThe fixture set the cookie after the redirect, so the assertion raced it.',
      name: 'Fix flaky login test',
      updatedAt: 1790238900123, // the fixture's ISO string 2026-09-24T08:35:00.123Z, in ms
    });
  });

  it('skips what is not a job: a directory without state.json, tmp/, and top-level pins.json, state.json and timeline.jsonl', () => {
    expect([...readJobs(fixtureDir).keys()]).toEqual([fixtureSessionId]);
  });

  it('returns an empty map when the directory does not exist, is empty, or is not a directory', () => {
    const dir = tempDir();

    expect(readJobs(join(dir, 'missing'))).toEqual(new Map());
    expect(readJobs(dir)).toEqual(new Map());
    expect(readJobs(join(fixtureDir, 'pins.json'))).toEqual(new Map());
  });

  it('skips a state.json that does not parse, is not an object, or has no usable sessionId, and still returns the good one', () => {
    const dir = tempDir();
    jobIn(dir, 'bad1', '{ not json');
    jobIn(dir, 'bad2', '');
    jobIn(dir, 'bad3', '[]');
    jobIn(dir, 'bad4', 'null');
    jobIn(dir, 'bad5', '"sessionId"');
    jobIn(dir, 'bad6', { state: 'done', name: 'no session id' });
    jobIn(dir, 'bad7', { sessionId: 12 });
    jobIn(dir, 'bad8', { sessionId: null });
    jobIn(dir, 'bad9', { sessionId: '' });
    jobIn(dir, 'good', { sessionId: 'good-session' });
    // A directory named state.json cannot be read as a file.
    mkdirSync(join(dir, 'bad10', 'state.json'), { recursive: true });

    expect([...readJobs(dir).keys()]).toEqual(['good-session']);
  });

  it('takes id from the directory name, not from anything in the file', () => {
    const dir = tempDir();
    // Real state.json files carry a daemonShort, which is the directory name in practice. Neither it nor an id key is trusted.
    jobIn(dir, 'dir-name', { sessionId: 'some-session', id: 'from-file', daemonShort: 'also-from-file' });

    expect(readJobs(dir).get('some-session')?.id).toBe('dir-name');
  });

  it('fills defaults for a state.json that carries nothing but a sessionId', () => {
    const dir = tempDir();
    jobIn(dir, 'j1', { sessionId: 'only-id' });

    expect(readJobs(dir)).toEqual(
      new Map([
        ['only-id', { id: 'j1', sessionId: 'only-id', state: '', detail: '', result: null, name: '', updatedAt: MTIME_MS }],
      ]),
    );
  });

  it('coerces state, detail and name of the wrong type to their defaults', () => {
    const dir = tempDir();
    jobIn(dir, 'j1', { sessionId: 'sloppy', state: 7, detail: null, name: false, output: [], cwd: 3 });

    expect(readJobs(dir)).toEqual(
      new Map([
        ['sloppy', { id: 'j1', sessionId: 'sloppy', state: '', detail: '', result: null, name: '', updatedAt: MTIME_MS }],
      ]),
    );
  });

  it('takes result only from output.result, and only when that is a string', () => {
    const dir = tempDir();
    const outputs: Record<string, unknown> = {
      text: { result: 'All done.' },
      'empty-text': { result: '' }, // still a string
      'null-output': null, // what the state.json of a fork holds
      'no-output': undefined, // JSON.stringify leaves the key out
      'text-output': 'All done.',
      'no-result': {},
      'null-result': { result: null },
      'number-result': { result: 42 },
      'object-result': { result: { text: 'All done.' } },
    };
    for (const [id, output] of Object.entries(outputs)) jobIn(dir, id, { sessionId: id, output });

    expect(field(readJobs(dir), 'result')).toEqual({
      text: 'All done.',
      'empty-text': '',
      'null-output': null,
      'no-output': null,
      'text-output': null,
      'no-result': null,
      'null-result': null,
      'number-result': null,
      'object-result': null,
    });
  });

  it('takes a numeric updatedAt as it is, and otherwise the mtime of state.json floored to a whole ms', () => {
    const dir = tempDir();
    jobIn(dir, 'numeric', { sessionId: 'numeric', updatedAt: 1790238900000 });
    jobIn(dir, 'numeric-fraction', { sessionId: 'numeric-fraction', updatedAt: 1790238900000.5 }); // not floored
    jobIn(dir, 'absent', { sessionId: 'absent' });
    jobIn(dir, 'null-value', { sessionId: 'null-value', updatedAt: null });
    jobIn(dir, 'infinite', '{"sessionId":"infinite","updatedAt":1e999}'); // JSON.parse turns 1e999 into Infinity
    jobIn(dir, 'digits-text', { sessionId: 'digits-text', updatedAt: '1790238900000' });
    // Date.parse reads both of these as dates, but neither looks like an ISO one, so neither is trusted.
    jobIn(dir, 'loose-text', { sessionId: 'loose-text', updatedAt: '12' });
    jobIn(dir, 'long-form-text', { sessionId: 'long-form-text', updatedAt: 'Oct 13, 2026 10:52:30 UTC' });
    // Starts like an ISO date, but is not one: Date.parse gives NaN.
    jobIn(dir, 'bad-iso-text', { sessionId: 'bad-iso-text', updatedAt: '2026-13-45' });

    const updatedAt = field(readJobs(dir), 'updatedAt');

    // The mtime of every file is something else, so the numeric ones show that they won, and the rest show the floored mtime.
    expect(updatedAt).toEqual({
      numeric: 1790238900000,
      'numeric-fraction': 1790238900000.5,
      absent: MTIME_MS,
      'null-value': MTIME_MS,
      infinite: MTIME_MS,
      'digits-text': MTIME_MS,
      'loose-text': MTIME_MS,
      'long-form-text': MTIME_MS,
      'bad-iso-text': MTIME_MS,
    });
    // A whole number of ms, where the file system holds 1790100000456.75.
    expect(Number.isInteger(updatedAt.absent)).toBe(true);
  });

  it('parses an ISO-8601 updatedAt, the form real files hold, to the exact ms', () => {
    const dir = tempDir();
    jobIn(dir, 'utc', { sessionId: 'utc', updatedAt: '2026-10-13T10:52:30.184Z' });
    jobIn(dir, 'offset', { sessionId: 'offset', updatedAt: '2026-10-13T16:22:30.184+05:30' }); // the same instant
    jobIn(dir, 'date-only', { sessionId: 'date-only', updatedAt: '2026-10-13' }); // UTC midnight

    // The mtime of every file is something else, so a value that came from it would show.
    expect(field(readJobs(dir), 'updatedAt')).toEqual({
      utc: 1791888750184,
      offset: 1791888750184,
      'date-only': 1791849600000,
    });
  });

  it('lists job directories in name order, so the key order and a duplicate sessionId do not depend on the file system', () => {
    const dir = tempDir();
    jobIn(dir, 'c3', { sessionId: 'session-c' });
    jobIn(dir, 'a1', { sessionId: 'session-a' });
    jobIn(dir, 'b2', { sessionId: 'session-b' });
    jobIn(dir, 'b9', { sessionId: 'session-b', name: 'second directory with the same sessionId' });

    const jobs = readJobs(dir);

    expect([...jobs.keys()]).toEqual(['session-a', 'session-b', 'session-c']);
    // The directory that sorts last wins.
    expect(jobs.get('session-b')).toMatchObject({ id: 'b9', name: 'second directory with the same sessionId' });
  });
});
