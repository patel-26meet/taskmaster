// What Claude Code writes when the account has used up its allowance: "You've hit your session limit · resets 9:10pm (Asia/Calcutta)",
// "You've reached your Fable limit", and the API's own 429 (`rate_limit_error`).
const LIMIT = /\b429\b|usage limit|rate[ _]limit|hit your (?:\w+ )?limit|reached your [\w ]+ limit/i;
const RESETS = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+\-0-9]+)*)\))?/i;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/;

/** How far ahead of UTC a zone is at an instant, in ms; null for a zone name that is not one. */
function zoneOffset(zone: string, at: number): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(at));
    const field = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
    return Date.UTC(field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second')) - Math.floor(at / 1000) * 1000;
  } catch {
    return null;
  }
}

/** The next moment after `now` at which the clock of `zone` (the machine's when null) shows hour:minute. */
function nextClockTime(hour: number, minute: number, zone: string | null, now: number): number | null {
  const offset = zone === null ? null : zoneOffset(zone, now);
  if (zone !== null && offset === null) return null;
  let at: number;
  if (offset === null) {
    const today = new Date(now);
    at = new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute).getTime();
  } else {
    const shifted = new Date(now + offset);
    at = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate(), hour, minute) - offset;
  }
  return at > now ? at : at + 24 * 3_600_000;
}

function resetTime(text: string, now: number): number | null {
  const iso = ISO.exec(text);
  if (iso !== null) {
    const parsed = Date.parse(iso[0]);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const match = RESETS.exec(text);
  if (match === null) return null;
  const meridiem = match[3]?.toLowerCase();
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  if (meridiem === undefined ? hour > 23 : hour < 1 || hour > 12) return null;
  if (minute > 59) return null;
  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  return nextClockTime(hour, minute, match[4] ?? null, now);
}

/** Whether a line of Claude Code is the usage limit (or a rate limit) and, when it says when the limit resets, that moment (ms since epoch). */
export function detectUsageLimit(text: string, now: number = Date.now()): { resetAt: number | null } | null {
  return LIMIT.test(text) ? { resetAt: resetTime(text, now) } : null;
}
