import { describe, expect, it } from 'vitest';
import { detectUsageLimit } from '../../src/notify/usage-limit';

const NOW = Date.parse('2026-10-23T12:30:00.000Z');   // 18:00 in Asia/Calcutta (UTC+5:30)

describe('detectUsageLimit', () => {
  it('knows the 429 error of the API', () => {
    const text = 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}';
    expect(detectUsageLimit(text, NOW)).toEqual({ resetAt: null });
  });

  it('knows the usage limit line and reads the time it resets, in the zone it names', () => {
    const found = detectUsageLimit("You've hit your usage limit · resets 4pm (Asia/Calcutta)", NOW);
    expect(found?.resetAt).toBe(Date.parse('2026-10-24T10:30:00.000Z'));   // 4pm is past at 18:00 in Calcutta: tomorrow
  });

  it('reads a time with minutes, which is later today', () => {
    const found = detectUsageLimit("You've hit your session limit · resets 9:10pm (Asia/Calcutta)", NOW);
    expect(found?.resetAt).toBe(Date.parse('2026-10-23T15:40:00.000Z'));
  });

  it('reads "resets at" with a 24 hour time, and an ISO timestamp', () => {
    expect(detectUsageLimit('Rate limit reached, resets at 23:00 (Asia/Calcutta)', NOW)?.resetAt).toBe(Date.parse('2026-10-23T17:30:00.000Z'));
    expect(detectUsageLimit('rate limit, try again after 2026-10-24T01:00:00Z', NOW)?.resetAt).toBe(Date.parse('2026-10-24T01:00:00Z'));
  });

  it('knows a plain rate limit line and the model limit line', () => {
    expect(detectUsageLimit('You have hit your rate limit.', NOW)).toEqual({ resetAt: null });
    expect(detectUsageLimit("You've reached your Fable limit. /model to switch models.", NOW)).toEqual({ resetAt: null });
  });

  it('is null for a normal reply and for the other API errors', () => {
    expect(detectUsageLimit('Two things are open.', NOW)).toBeNull();
    expect(detectUsageLimit('API Error: Connection lost while your computer was asleep', NOW)).toBeNull();
    expect(detectUsageLimit('Login expired · Please run /login', NOW)).toBeNull();
  });
});
