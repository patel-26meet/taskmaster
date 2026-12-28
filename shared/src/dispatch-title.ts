import type { Dispatch } from './types';

export const TITLE_MAX = 80;

/** The first non-empty line of a brief, trimmed and cut to TITLE_MAX characters (the last a "…" when cut). */
export function briefLine(brief: string): string {
  const line = brief.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== '') ?? '';
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

/** A session's name, or null while it has only the short id that stands in for one. */
export function sessionNameOf(session: { sessionId: string; name: string } | undefined): string | null {
  if (session === undefined || session.name === '' || session.name === session.sessionId.slice(0, 8)) return null;
  return session.name;
}

/** What a dispatch is called: its title, else its session's name, else its brief's first line (`fromBrief`, shown dim). */
export function dispatchTitle(d: Pick<Dispatch, 'title' | 'brief'>, sessionName: string | null = null): { text: string; fromBrief: boolean } {
  if (d.title !== null && d.title !== '') return { text: d.title, fromBrief: false };
  if (sessionName !== null && sessionName !== '') return { text: sessionName, fromBrief: false };
  return { text: briefLine(d.brief), fromBrief: true };
}

export const BRANCH_SLUG_MAX = 40;

export const kebab = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** The branch a start gets when Meet types none: feat/ plus the kebab of the title, else of the brief's first line. */
export function defaultBranch(title: string | null | undefined, brief: string): string {
  const text = title !== null && title !== undefined && title.trim() !== '' ? title : briefLine(brief);
  const slug = kebab(text).slice(0, BRANCH_SLUG_MAX).replace(/-+$/, '');
  return `feat/${slug === '' ? 'task' : slug}`;
}
