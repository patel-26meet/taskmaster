import { describe, expect, it } from 'vitest';
import { clip, clipLine, isRecord, lastChars, millisOr, numberOrNull, numberOrZero, oneLine, textOrEmpty, textOrNull } from '../../src/util/values';

// The rules the sources, the store and the routes share for reading values of an unknown shape.

describe('isRecord', () => {
  it('is true for an object that is not null and not an array', () => {
    for (const value of [{}, { a: 1 }, Object.create(null), new Date(0), new Map()]) expect(isRecord(value)).toBe(true);
  });

  it('is false for everything else', () => {
    for (const value of [null, undefined, [], [1], 'text', '', 7, 0, true, () => undefined, Symbol('s')]) expect(isRecord(value)).toBe(false);
  });
});

// One rule for what counts as text: a string with something in it besides whitespace, trimmed. The empty string is not text, and a
// string of nothing but whitespace (spaces, tabs, line breaks) is not either: it is blank, and blank is as good as nothing.
describe('textOrNull', () => {
  it('gives the string, trimmed', () => {
    expect(textOrNull('Bash')).toBe('Bash');
    expect(textOrNull('  Fix the login test \n')).toBe('Fix the login test');
    expect(textOrNull('two  words')).toBe('two  words');   // only the ends are trimmed
  });

  it('gives null for the empty string and for a blank one', () => {
    for (const value of ['', ' ', '   ', '\n', '\t \r\n', ' ', ' ']) expect(textOrNull(value), JSON.stringify(value)).toBeNull();
  });

  it('gives null for anything that is not a string', () => {
    for (const value of [undefined, null, 0, 7, Number.NaN, true, false, [], ['a'], {}, { toString: () => 'a' }]) expect(textOrNull(value)).toBeNull();
  });
});

describe('textOrEmpty', () => {
  it('is the same rule with the empty string for no text', () => {
    expect(textOrEmpty('Bash')).toBe('Bash');
    expect(textOrEmpty('  padded  ')).toBe('padded');
    for (const value of ['', '  ', '\n', undefined, null, 5, [], {}]) expect(textOrEmpty(value), JSON.stringify(value)).toBe('');
  });
});

describe('oneLine, clip and clipLine', () => {
  it('puts text on one line: every run of whitespace, line breaks included, becomes a single space, and the ends are trimmed', () => {
    expect(oneLine('First line\nsecond   line\r\n\tthird ')).toBe('First line second line third');
    expect(oneLine('already one line')).toBe('already one line');
    expect(oneLine('  \n ')).toBe('');
  });

  // A text that was cut says so: it ends with one "…" (U+2026), within the `max`, so that the board can tell a clipped line from a short one.
  it('keeps a text of at most `max` characters as it is, and cuts a longer one to `max` characters that end with "…"', () => {
    expect(clip('abc', 3)).toBe('abc');
    expect(clip('abc', 10)).toBe('abc');
    expect(clip('', 3)).toBe('');
    expect(clip('abcdef', 3)).toBe('ab…');
    expect(clip('abcd', 3)).toBe('ab…');
    expect(clip('abcdef', 1)).toBe('…');
    expect(clip('abcdef', 0)).toBe('');
    expect(clip('x'.repeat(300), 120)).toBe(`${'x'.repeat(119)}…`);
  });

  it('never cuts a surrogate pair in half, and stays within `max`', () => {
    expect(clip('ab😀cd', 4)).toBe('ab…');   // the emoji is two code units: the room before the "…" ends inside it, so it goes
    expect(clip('ab😀cd', 5)).toBe('ab😀…');
    expect(clip('😀😀😀', 2)).toBe('…');
    for (let max = 0; max <= 8; max += 1) expect(clip('ab😀cd😀ef', max).length, String(max)).toBeLessThanOrEqual(max);
  });

  it('lastChars keeps the last `max` characters, and never cuts a surrogate pair in half', () => {
    expect(lastChars('abcdef', 3)).toBe('def');
    expect(lastChars('abc', 3)).toBe('abc');
    expect(lastChars('abc', 10)).toBe('abc');
    expect(lastChars('ab😀cd', 3)).toBe('cd');   // the emoji is two code units, the cut would fall inside it
    expect(lastChars('ab😀cd', 4)).toBe('😀cd');
    expect(lastChars('', 3)).toBe('');
  });

  it('clipLine is both: one line, at most `max` characters, the last a "…" when it cut', () => {
    expect(clipLine('First line\n\nsecond   line', 12)).toBe('First line …');
    expect(clipLine('x'.repeat(300), 120)).toHaveLength(120);
    expect(clipLine('short', 120)).toBe('short');
    expect(clipLine('ab😀\n\ncd', 3)).toBe('ab…');
  });
});

describe('numberOrZero and numberOrNull', () => {
  it('give a number that is finite as it is, and 0 or null for anything else', () => {
    expect(numberOrZero(42)).toBe(42);
    expect(numberOrZero(-3.5)).toBe(-3.5);
    expect(numberOrZero(0)).toBe(0);
    expect(numberOrNull(42)).toBe(42);
    expect(numberOrNull(0)).toBe(0);
    for (const value of [undefined, null, '5', Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, [], {}, true]) {
      expect(numberOrZero(value), String(value)).toBe(0);
      expect(numberOrNull(value), String(value)).toBeNull();
    }
  });
});

// A time in a file or a list can be a number of milliseconds or a date written out; what is neither is not known.
describe('millisOr', () => {
  const ISO = '2026-10-22T12:00:00.000Z';

  it('takes a finite number as milliseconds, as it is', () => {
    expect(millisOr(1_790_000_000_000, 7)).toBe(1_790_000_000_000);
    expect(millisOr(0, 7)).toBe(0);
    expect(millisOr(-5, 7)).toBe(-5);
  });

  it('takes a string that begins like an ISO 8601 date, and reads it', () => {
    expect(millisOr(ISO, 7)).toBe(Date.parse(ISO));
    expect(millisOr('2026-10-22', 7)).toBe(Date.parse('2026-10-22'));
    expect(millisOr('2026-10-22T12:00:00+05:30', 7)).toBe(Date.parse('2026-10-22T12:00:00+05:30'));
  });

  it('gives the fallback for everything else: a number that is not finite, a string that is not a date (Date.parse alone would read "12"), a date that is not one', () => {
    for (const value of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, '12', 'yesterday', '', '2026-13-45', '2026-99-99T00:00:00Z', {}, [], true]) {
      expect(millisOr(value, 7), String(value)).toBe(7);
    }
  });
});
