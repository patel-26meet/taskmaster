const PATTERNS: readonly RegExp[] = [
  /\bnpm_/,
  /\b(?:ghp_|gho_|github_pat_)/,
  /\bsk-/,
  /\bapikey_/i,
  /AKIA[0-9A-Z]{16}/,
  /\bxox[abp]-/,
  /-----BEGIN .*PRIVATE KEY-----/,
  /(?:password|passwd|secret|token)\s*[=:]/i,
];

/** Whether a text looks like it holds a credential; such a prompt is never sent to Jev. */
export function isSecretLike(text: string): boolean {
  return PATTERNS.some((pattern) => pattern.test(text));
}

const KEY_CHARS = 'A-Za-z0-9_\\-+/=';
const LONG_TOKEN = new RegExp(`[${KEY_CHARS}]{24,}`, 'g');
const STRICT: readonly RegExp[] = [
  new RegExp(`api[_ -]?key[\\s\\S]{0,40}?[${KEY_CHARS}]{16}`, 'i'),
  new RegExp(`[${KEY_CHARS}]{16}[\\s\\S]{0,40}?api[_ -]?key`, 'i'),
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
];
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function looksLikeKey(token: string, before: string, after: string): boolean {
  if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/\d/.test(token)) return false;
  if (token.includes('/') || ULID.test(token) || UUID.test(token) || HEX_HASH.test(token)) return false;
  return !/[A-Za-z0-9]\.$/.test(before) && !/^\.[A-Za-z0-9]/.test(after);
}

/** The stricter check for text the learner keeps or the model writes: bare keys, JWTs, bearer tokens and URL passwords too. */
export function isSecretLikeStrict(text: string): boolean {
  if (isSecretLike(text) || STRICT.some((pattern) => pattern.test(text))) return true;
  for (const match of text.matchAll(LONG_TOKEN)) {
    const at = match.index ?? 0;
    if (looksLikeKey(match[0], text.slice(Math.max(0, at - 2), at), text.slice(at + match[0].length, at + match[0].length + 2))) return true;
  }
  return false;
}
