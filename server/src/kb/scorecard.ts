import type { KbFlag, KbNote, KbScore, LedgerRow } from '@taskmaster/shared';
import type { Ledger } from '../store/ledger';
import { isRecord } from '../util/values';

const DAY_MS = 86_400_000;
const QUIET_MS = 60 * DAY_MS;
const NOISE_MIN_SHOWN = 10;
const NOISE_MAX_RATE = 0.05;
const KB_GET = /\bkb\s+get\s+['"]?([0-9A-HJKMNP-TV-Z]{26})\b/g;

const EVENTS = ['kb.surfaced', 'kb.confirmed', 'hook.PreToolUse'] as const;

/** The note ids a Bash command opens with `kb get`. */
export function openedIn(command: string): string[] {
  return [...command.matchAll(KB_GET)].map((match) => match[1] as string);
}

/** How often each note was shown, opened and confirmed: counted once from the ledger on first use, then kept current by `observe`. */
export class KbScorecard {
  readonly #ledger: Ledger;
  readonly #shown = new Map<string, Set<string>>();
  readonly #lastShown = new Map<string, number>();
  readonly #opened = new Map<string, Set<string>>();
  readonly #lastOpened = new Map<string, number>();
  readonly #confirmed = new Map<string, number>();
  readonly #live = new Set<string>();
  readonly #chunk: number;
  #state: 'idle' | 'loading' | 'ready' = 'idle';
  #loading: Promise<void> | null = null;

  constructor(ledger: Ledger, chunk = 2000) {
    this.#ledger = ledger;
    this.#chunk = chunk;
  }

  /** Counts the whole ledger once, a chunk of rows at a time. Later calls give the same promise. */
  load(): Promise<void> {
    if (this.#loading === null) {
      this.#state = 'loading';
      this.#loading = this.#scan();
    }
    return this.#loading;
  }

  async #scan(): Promise<void> {
    let seen = 0;
    for (const event of EVENTS) {
      for (const row of this.#ledger.scan({ event })) {
        if (++seen % this.#chunk === 0) await new Promise<void>((done) => setImmediate(done));
        if (!this.#live.has(row.id)) this.#count(row);
      }
    }
    this.#live.clear();
    this.#state = 'ready';
  }

  /** A row appended after the ledger was counted, or while it is being counted; before that the count reads it from the files. */
  observe(row: LedgerRow): void {
    if (this.#state === 'idle') return;
    if (this.#state === 'loading') this.#live.add(row.id);
    this.#count(row);
  }

  #count(row: LedgerRow): void {
    if (row.event === 'kb.surfaced') this.#surfaced(row);
    else if (row.event === 'kb.confirmed') this.#confirm(row);
    else if (row.event === 'hook.PreToolUse') this.#tool(row);
  }

  scores(notes: KbNote[], now: number): KbScore[] {
    return notes.map((note) => this.score(note, now));
  }

  score(note: KbNote, now: number): KbScore {
    const sessions = this.#shown.get(note.id) ?? new Set<string>();
    const shown = sessions.size;
    let opened = 0;
    for (const session of sessions) if (this.#opened.get(session)?.has(note.id)) opened += 1;
    const lastOpenedAt = this.#lastOpened.get(note.id) ?? null;
    const last = Math.max(this.#lastShown.get(note.id) ?? 0, lastOpenedAt ?? 0);
    const flags: KbFlag[] = [];
    const noise = shown >= NOISE_MIN_SHOWN && opened / shown < NOISE_MAX_RATE;
    if (noise) flags.push('noise');
    if (note.createdAt < now - QUIET_MS && last < now - QUIET_MS) flags.push('quiet');
    if (opened > 0 && !noise) flags.push('used');
    return { id: note.id, shown, opened, confirmed: this.#confirmed.get(note.id) ?? 0, lastOpenedAt, flags };
  }

  #surfaced(row: LedgerRow): void {
    const session = row.sessionId;
    const ids = row.payload.note_ids;
    if (session === null || !Array.isArray(ids)) return;
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      const sessions = this.#shown.get(id) ?? new Set<string>();
      sessions.add(session);
      this.#shown.set(id, sessions);
      this.#lastShown.set(id, Math.max(this.#lastShown.get(id) ?? 0, row.at));
    }
  }

  #confirm(row: LedgerRow): void {
    const id = row.payload.id;
    if (typeof id === 'string') this.#confirmed.set(id, (this.#confirmed.get(id) ?? 0) + 1);
  }

  #tool(row: LedgerRow): void {
    const input = row.payload.tool_input;
    if (row.sessionId === null || row.payload.tool_name !== 'Bash' || !isRecord(input) || typeof input.command !== 'string') return;
    for (const id of openedIn(input.command)) {
      const ids = this.#opened.get(row.sessionId) ?? new Set<string>();
      ids.add(id);
      this.#opened.set(row.sessionId, ids);
      this.#lastOpened.set(id, Math.max(this.#lastOpened.get(id) ?? 0, row.at));
    }
  }
}
