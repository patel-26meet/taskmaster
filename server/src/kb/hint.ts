import type { KbStore } from '../store/kb';
import { kbHint } from './search';

/** The kb hint a session of `repo` gets: only when the kb has at least one note. */
export function kbHintFor(kb: KbStore, repo: string | null): string | null {
  return kb.index().notes.length > 0 ? kbHint(kb.index(), repo, Date.now()) : null;
}
