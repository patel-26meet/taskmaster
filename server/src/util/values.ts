// The rules the sources, the store and the routes share for reading values of an unknown shape (what is in a JSON file, a hook payload,
// a transcript row, a saved summary): is it an object, is it text, is it a number, is it a time. Every file here used to have its own copy.

/** A JSON object: an object that is not null and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The text in a value, or null. One rule for what counts as text: a string with something in it besides whitespace, given trimmed. The
 * empty string is not text, and a string of nothing but whitespace (spaces, tabs, line breaks) is blank, and blank is as good as nothing;
 * nor is anything that is not a string.
 */
export function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** The same rule, with '' for no text (a name, a path or a state that may be missing and is shown or compared as a string). */
export function textOrEmpty(value: unknown): string {
  return textOrNull(value) ?? '';
}

/** The text on one line: every run of whitespace, line breaks included, becomes a single space, and the ends are trimmed. */
export function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

// What ends a text that `clip` cut, so that the reader can tell a clipped line from a short one: one character, U+2026.
const ELLIPSIS = '…';

/**
 * The text when it is at most `max` characters long; else its first characters and "…", `max` characters at most in all, without cutting a surrogate pair
 * in half. An activity line, an ask line, the summary of a result and every other text with a cap are cut by this.
 */
export function clip(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max < 1) return '';
  const room = max - ELLIPSIS.length;   // what is kept of the text, beside the ellipsis
  const last = value.charCodeAt(room - 1);
  return `${value.slice(0, last >= 0xd800 && last <= 0xdbff ? room - 1 : room)}${ELLIPSIS}`;
}

/** The last `max` characters, without cutting a surrogate pair in half. */
export function lastChars(value: string, max: number): string {
  if (value.length <= max) return value;
  const first = value.charCodeAt(value.length - max);
  return value.slice(first >= 0xdc00 && first <= 0xdfff ? value.length - max + 1 : value.length - max);
}

/** At most `max` characters of the text on one line, the last of them a "…" when it was cut (`clip`). */
export function clipLine(value: string, max: number): string {
  return clip(oneLine(value), max);
}

/** The number when it is finite (any sign, any size), else 0. */
export function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** The number when it is finite, else null. */
export function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// A string only goes to Date.parse when it starts like a date, because Date.parse alone also reads loose forms such as "12".
const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

/**
 * A time in milliseconds since the epoch from a value that is a finite number (taken as it is) or a string that begins like an ISO 8601
 * date and can be read as one (parsed); `fallback` for anything else. The agents list gives its times either way, and so do the job files;
 * each says in its own words what an unknown time is (0 for the list, the time the file was changed for a job).
 */
export function millisOr(value: unknown, fallback: number): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
  if (typeof value === 'string' && ISO_DATE.test(value)) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}
