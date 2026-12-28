import { clip } from '../util/values';

// Whether the paragraph a session's last turn ended with asks the human something (ruling R53, Amendment 3 A). It is a heuristic on
// prose: a session that finishes a task with an offer ("Want me to also ...?") reads as asking, and the board shows the ask line so that
// the person can judge. Plan 3 replaces it with decisions that are asked in a structured way.

/** The longest an ask line is: the last line of the paragraph that asks, as the board shows it. */
export const ASK_LINE_MAX = 160;

/** A paragraph that holds one of these, in any case, as a word or words of its own, asks. */
export const ASK_PHRASES: readonly string[] = [
  'confirm',
  'let me know',
  'your call',
  'which one',
  'which do you',
  'should i',
  'shall i',
  'do you want',
  'would you like',
  'need from you',
  'reply with',
  'say "',
  "say '",
  'tell me',
  'go ahead?',
];

const escaped = (phrase: string): string => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A phrase has to stand on its own: "confirmed", "confirming" and "confirmation" say what was done and ask nothing, and "essay" is not "say". So a
// word boundary stands before a phrase that begins with a letter or a digit, and after one that ends with a letter or a digit; a phrase that begins
// or ends with a quote or a question mark is bounded by that.
const PHRASE = new RegExp(ASK_PHRASES.map((phrase) => `${/^\w/.test(phrase) ? '\\b' : ''}${escaped(phrase)}${/\w$/.test(phrase) ? '\\b' : ''}`).join('|'), 'i');

// The question mark, the full-width one included, that ends a paragraph, followed by closing markup only: the emphasis marks, brackets, quotes.
const QUESTION = /[?？][*_)\]"'”’»]*$/;

/**
 * The line to show when the paragraph asks, else null. A paragraph asks when it ends with a question mark (after trimming, and closing markup that
 * may follow it) or holds one of the ASK_PHRASES. The line is the last line of the paragraph, trimmed and cut to ASK_LINE_MAX characters, the last
 * of them a "…" when it was cut: `lastLine` when it is given, which is the line of the whole paragraph when the paragraph was cut at its start and
 * no longer holds all of it, else the last non-empty line of `paragraph`.
 */
export function askLineOf(paragraph: string, lastLine?: string): string | null {
  const text = paragraph.trim();
  if (text === '' || !(QUESTION.test(text) || PHRASE.test(text))) return null;
  return clip((lastLine ?? text.split(/\r?\n/).at(-1) ?? text).trim(), ASK_LINE_MAX);
}
