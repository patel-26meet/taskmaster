// Reading query parameters. A browser, curl or a person typing a URL can send anything, so a parameter that does not read as
// what the route wants is taken as not given, and the route's own default applies; none of this throws.

/** The text of a parameter: its value (the first one when it is repeated), or undefined when it is missing or empty. */
export function queryText(value: unknown): string | undefined {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first !== '' ? first : undefined;
}

/** Every value of a parameter, for one that may be given more than once (`kind=tool&kind=prompt`), without the empty ones. */
export function queryTexts(value: unknown): string[] {
  const all: unknown[] = Array.isArray(value) ? value : [value];
  return all.filter((item): item is string => typeof item === 'string' && item !== '');
}

/** A whole number from a parameter that is only digits; undefined for anything else (a sign, a fraction, an exponent, a blank). */
export function queryInteger(value: unknown): number | undefined {
  const text = queryText(value);
  if (text === undefined || !/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : undefined;
}

/** A finite number from a parameter (milliseconds since the epoch, for the ledger's time filters); undefined for anything else. */
export function queryNumber(value: unknown): number | undefined {
  const text = queryText(value);
  if (text === undefined || text.trim() === '') return undefined;
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
}

/** A repo parameter as the stores take it: undefined when absent, null for `outside`, "." for `workspace`, else the repo path as given. */
export function queryRepo(value: unknown): string | null | undefined {
  const text = queryText(value);
  return text === 'outside' ? null : text === 'workspace' ? '.' : text;
}
