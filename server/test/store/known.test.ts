import { createHash } from 'node:crypto';
import { openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LedgerRow } from '@taskmaster/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KnownRows, digestOf, promptKey, spawnKey } from '../../src/store/known';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

// The keys of the spawn and prompt rows the ledger holds, for the boot that reads every transcript again (rulings R26 and R49). The ledger
// is a real one over a temp directory. openSync is wrapped, not replaced, to count the day files that are opened.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

const DAY = 86_400_000;
const tempDir = useTempDirs('taskmaster-known-');

afterEach(() => {
  vi.mocked(openSync).mockClear();
});

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const at = (day: number, hour = 12): number => new Date(2026, 9, day, hour).getTime();

let counter = 0;

/** A day file with the rows given: [event, time, payload], in the order given. */
function ledgerWith(files: Record<number, [string, number, Record<string, unknown>][]>): { dir: string; ledger: Ledger } {
  const dir = tempDir();
  for (const [day, rows] of Object.entries(files)) {
    const lines = rows.map(([event, time, payload]) => {
      counter += 1;
      const row: LedgerRow = { v: 1, id: `01HZZZZZZZZZZZZZZZZZ${String(counter).padStart(6, '0')}`, at: time, event, sessionId: 's1', repo: 'Backend/x', agentId: null, agentType: null, cliVersion: null, payload };
      return JSON.stringify(row);
    });
    writeFileSync(join(dir, `2026-10-${String(day).padStart(2, '0')}.jsonl`), `${lines.join('\n')}\n`);
  }
  return { dir, ledger: new Ledger(dir) };
}

/** The day files opened since the last call, newest first as they were opened. */
function opened(dir: string): string[] {
  const names = vi
    .mocked(openSync)
    .mock.calls.map(([path]) => String(path))
    .filter((path) => path.startsWith(`${dir}/`))
    .map((path) => path.slice(dir.length + 1));
  vi.mocked(openSync).mockClear();
  return names;
}

describe('the keys', () => {
  it('keys a spawn by the id of its Agent call alone, and a prompt by its time and the hash of its text, with no session in either', () => {
    expect(spawnKey('toolu_01Hn7V')).toBe('toolu_01Hn7V');
    expect(promptKey(1_792_650_000_000, 'ab12')).toBe('1792650000000|ab12');
  });

  it('hashes a prompt by the text, or takes the hash a field over 32 KB left behind when it was cut, and gives null for anything else', () => {
    expect(digestOf('fix the retry')).toBe(sha256('fix the retry'));
    expect(digestOf({ truncated: true, bytes: 40_000, sha256: 'cafe' })).toBe('cafe');
    expect(digestOf({ truncated: true, bytes: 40_000 })).toBeNull();
    expect(digestOf({ sha256: 'cafe' })).toBeNull();
    expect(digestOf(7)).toBeNull();
    expect(digestOf(null)).toBeNull();
    expect(digestOf(undefined)).toBeNull();
  });
});

describe('KnownRows.load', () => {
  it('knows the spawn and the prompt rows of the ledger from the time given on, by their keys', () => {
    const { ledger } = ledgerWith({
      21: [
        ['spawn', at(21), { toolUseId: 'toolu_a' }],
        ['prompt', at(21, 13), { text: 'one', at: at(21, 13) }],
        ['prompt', at(21, 14), { text: { truncated: true, bytes: 40_000, sha256: 'cafe' }, at: at(21, 14) }],
        ['hook.PreToolUse', at(21, 15), { tool_name: 'Bash' }],
      ],
    });
    const known = new KnownRows(ledger);

    known.load(at(21) - DAY);

    expect(known.claimSpawn('toolu_a', at(21))).toBe(false);
    expect(known.claimPrompt(at(21, 13), sha256('one'))).toBe(false);
    expect(known.claimPrompt(at(21, 14), 'cafe')).toBe(false);
    // what is not there is free to be written: the same text at another time, another text at the same time, another call
    expect(known.claimPrompt(at(21, 13) + 1, sha256('one'))).toBe(true);
    expect(known.claimPrompt(at(21, 13), sha256('two'))).toBe(true);
    expect(known.claimSpawn('toolu_b', at(21))).toBe(true);
  });

  it('does not tell rows of other sessions apart: a forked session\'s copy of a prompt or an Agent call is the one in the ledger', () => {
    const dir = tempDir();
    const ledger = new Ledger(dir);
    ledger.append({ event: 'spawn', at: at(21), sessionId: 'parent', repo: null, agentId: null, agentType: null, cliVersion: null, payload: { toolUseId: 'toolu_a' } });
    ledger.append({ event: 'prompt', at: at(21, 13), sessionId: 'parent', repo: null, agentId: null, agentType: null, cliVersion: null, payload: { text: 'one', at: at(21, 13) } });
    const known = new KnownRows(ledger);
    known.load(at(21));

    expect(known.claimSpawn('toolu_a', at(21))).toBe(false);
    expect(known.claimPrompt(at(21, 13), sha256('one'))).toBe(false);
  });

  it('reads only the day files that are not older than the time given, minus a day', () => {
    const { dir, ledger } = ledgerWith({
      1: [['spawn', at(1), { toolUseId: 'toolu_old' }]],
      10: [['spawn', at(10), { toolUseId: 'toolu_older_than_the_window' }]],
      19: [['spawn', at(19), { toolUseId: 'toolu_19' }]],
      20: [['spawn', at(20), { toolUseId: 'toolu_20' }]],
      21: [['prompt', at(21), { text: 'new', at: at(21) }]],
      22: [['spawn', at(22), { toolUseId: 'toolu_22' }]],
    });
    const known = new KnownRows(ledger);
    opened(dir);

    known.load(at(20));

    // the 20th, and the day before it (a row can be in the file of the day next to its own), and everything after
    expect(new Set(opened(dir))).toEqual(new Set(['2026-10-19.jsonl', '2026-10-20.jsonl', '2026-10-21.jsonl', '2026-10-22.jsonl']));
    expect(known.claimSpawn('toolu_22', at(22))).toBe(false);
    expect(known.claimSpawn('toolu_20', at(20))).toBe(false);
  });

  it('loads what it has not loaded: a call from a later time reads nothing, and one from an earlier time reads the rows between', () => {
    const { dir, ledger } = ledgerWith({
      5: [['spawn', at(5), { toolUseId: 'toolu_5' }]],
      10: [['spawn', at(10), { toolUseId: 'toolu_10' }]],
      15: [['spawn', at(15), { toolUseId: 'toolu_15' }]],
    });
    const known = new KnownRows(ledger);
    known.load(at(14));
    opened(dir);

    known.load(at(16));
    const later = opened(dir);
    known.load(at(10));
    const earlier = opened(dir);

    expect(later).toEqual([]);
    // from the 10th (and a day before it) to the 14th (and a day after it): the file of the 5th is not in it
    expect(new Set(earlier)).toEqual(new Set(['2026-10-10.jsonl', '2026-10-15.jsonl']));
    expect(known.claimSpawn('toolu_10', at(10))).toBe(false);
    expect(known.claimSpawn('toolu_15', at(15))).toBe(false);
    // the 5th was not loaded: an event of the 5th, when one comes, is what loads it
    expect(known.claimSpawn('toolu_5', at(5))).toBe(false);
    expect(new Set(opened(dir))).toEqual(new Set(['2026-10-05.jsonl', '2026-10-10.jsonl']));
  });
});

describe('KnownRows: claiming', () => {
  it('gives a key out once: the second claim for it, before or after the first one is written, is refused', () => {
    const { ledger } = ledgerWith({});
    const known = new KnownRows(ledger);
    known.load(at(22));

    expect(known.claimSpawn('toolu_x', at(22))).toBe(true);
    expect(known.claimSpawn('toolu_x', at(22))).toBe(false);
    expect(known.claimPrompt(at(22), 'h1')).toBe(true);
    expect(known.claimPrompt(at(22), 'h1')).toBe(false);
    expect(known.claimPrompt(at(22) + 1, 'h1')).toBe(true);
  });

  it('gives a key out again once it is released, so that a row that could not be written is tried again', () => {
    const { ledger } = ledgerWith({});
    const known = new KnownRows(ledger);
    known.load(at(22));
    known.claimSpawn('toolu_x', at(22));
    known.claimPrompt(at(22), 'h1');

    known.releaseSpawn('toolu_x');
    known.releasePrompt(at(22), 'h1');

    expect(known.claimSpawn('toolu_x', at(22))).toBe(true);
    expect(known.claimPrompt(at(22), 'h1')).toBe(true);
  });
});

describe('KnownRows: an event older than what was loaded', () => {
  it('loads the days around the time of the event the first time it asks, so that history that is older than the scan is not written again', () => {
    const { dir, ledger } = ledgerWith({
      3: [
        ['spawn', at(3), { toolUseId: 'toolu_resumed' }],
        ['prompt', at(3, 9), { text: 'from before the session was resumed', at: at(3, 9) }],
      ],
      9: [['spawn', at(9), { toolUseId: 'toolu_9' }]],
      21: [['spawn', at(21), { toolUseId: 'toolu_21' }]],
    });
    const known = new KnownRows(ledger);
    known.load(at(20));
    expect(new Set(opened(dir))).toEqual(new Set(['2026-10-21.jsonl']));   // the 19th and the 20th are in the window, and have no file

    // a session that was resumed on the 20th holds prompts and Agent calls of the 3rd
    expect(known.claimPrompt(at(3, 9), sha256('from before the session was resumed'))).toBe(false);
    expect(known.claimSpawn('toolu_resumed', at(3))).toBe(false);
    expect(known.claimSpawn('toolu_other_new_one', at(3, 10))).toBe(true);

    // the days from the 3rd up to what was loaded were read, once (the second claim found the 3rd loaded already)
    const files = opened(dir);
    expect(new Set(files)).toEqual(new Set(['2026-10-03.jsonl', '2026-10-09.jsonl', '2026-10-21.jsonl']));
    expect(files).toHaveLength(6);   // each file once for the spawn rows and once for the prompt rows
  });

  it('does not go looking for an event whose time is not a time (no timestamp on its row): it is for the days that are loaded', () => {
    const { dir, ledger } = ledgerWith({ 1: [['spawn', at(1), { toolUseId: 'toolu_1' }]], 21: [['spawn', at(21), { toolUseId: 'toolu_21' }]] });
    const known = new KnownRows(ledger);
    known.load(at(21));
    opened(dir);

    expect(known.claimSpawn('toolu_without_a_time', 0)).toBe(true);
    expect(known.claimPrompt(Number.NaN, 'h')).toBe(true);
    expect(known.claimSpawn('toolu_21', 0)).toBe(false);

    expect(opened(dir)).toEqual([]);
  });
});
