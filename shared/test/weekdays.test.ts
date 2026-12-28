import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { weekdayMsBetween } from '../src';

const H = 3_600_000;
const DAY = 24 * H;
// shared has no node types, so the environment is reached through globalThis.
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
const at = (y: number, m: number, d: number, h = 0): number => new Date(y, m - 1, d, h).getTime();

let zone: string | undefined;
beforeAll(() => {
  zone = env.TZ;
  env.TZ = 'Europe/Berlin';
});
afterAll(() => {
  if (zone === undefined) delete env.TZ;
  else env.TZ = zone;
});

describe('weekdayMsBetween', () => {
  // 2026-11-02 is a Monday.
  it('is the plain difference inside one weekday', () => {
    expect(weekdayMsBetween(at(2026, 11, 2, 9), at(2026, 11, 2, 17))).toBe(8 * H);
  });

  it('is the plain difference across weekdays', () => {
    expect(weekdayMsBetween(at(2026, 11, 2, 18), at(2026, 11, 5, 18))).toBe(3 * DAY);
  });

  it('skips a weekend: Friday 18:00 to Wednesday 18:00 is three days', () => {
    expect(weekdayMsBetween(at(2026, 11, 6, 18), at(2026, 11, 11, 18))).toBe(3 * DAY);
  });

  it('is zero inside a weekend', () => {
    expect(weekdayMsBetween(at(2026, 11, 7, 3), at(2026, 11, 8, 22))).toBe(0);
  });

  it('counts only the weekday part when it starts on a weekend', () => {
    expect(weekdayMsBetween(at(2026, 11, 8, 12), at(2026, 11, 9, 6))).toBe(6 * H);
  });

  it('counts only the weekday part when it ends on a weekend', () => {
    expect(weekdayMsBetween(at(2026, 11, 6, 20), at(2026, 11, 7, 12))).toBe(4 * H);
  });

  it('skips every weekend of several weeks', () => {
    expect(weekdayMsBetween(at(2026, 11, 2), at(2026, 11, 23))).toBe(15 * DAY);
  });

  it('is zero when from is not before to', () => {
    expect(weekdayMsBetween(at(2026, 11, 4), at(2026, 11, 3))).toBe(0);
    expect(weekdayMsBetween(at(2026, 11, 4), at(2026, 11, 4))).toBe(0);
  });

  it('counts a 25 hour Sunday as nothing: Friday 18:00 to Monday 18:00 over the European fall back', () => {
    expect(weekdayMsBetween(at(2026, 10, 23, 18), at(2026, 10, 26, 18))).toBe(24 * H);
  });

  it('follows local days across a DST change on a weekday', () => {
    env.TZ = 'Africa/Cairo';
    // Cairo springs forward on Friday 2026-04-24 and falls back on Friday 2026-10-30.
    expect(weekdayMsBetween(at(2026, 4, 23), at(2026, 4, 25))).toBe(47 * H);
    expect(weekdayMsBetween(at(2026, 10, 29), at(2026, 10, 31))).toBe(49 * H);
    env.TZ = 'Europe/Berlin';
  });
});
