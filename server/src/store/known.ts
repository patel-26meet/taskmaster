import { createHash } from 'node:crypto';
import type { Ledger } from './ledger';
import { usableTime } from './ledger';
import { isRecord } from '../util/values';

// What the ledger holds of the spawn and prompt rows, by their keys. The tailers start at the top of every transcript after a restart, and
// the store's lists of what it announced are in memory, so the boot's history backfill announces every old prompt and Agent call again
// (ruling R26): the row of each one that is in this set is in the ledger already and is not written a second time.
//
// A key says nothing of the session (ruling R49). A forked session starts with a copy of the history of the session it was forked from:
// the same prompts at the same times, the same Agent calls, under the id of the fork. They are the same prompts and the same calls, and
// the ledger has them once, from the session that is read first (the boot reads the oldest sessions first).
//
// The set does not hold the whole ledger: the boot loads the days from the oldest session on (`load`), and an event that is older than
// what was loaded (a session that was resumed days after it started, a fork of an old session) loads the days it needs when it asks.

/** The key of a spawn: the id of its Agent call, which is unique to the call. */
export function spawnKey(toolUseId: string): string {
  return toolUseId;
}

/** The key of a prompt: its time and the hash of its text. Compaction rewrites old rows with new uuids but the same time and text. */
export function promptKey(at: number, digest: string): string {
  return `${String(at)}|${digest}`;
}

/**
 * The sha256 of a prompt's text as the ledger row holds it: of the text, or the one a field over 32 KB left behind when it was cut to
 * { truncated, bytes, sha256 } (the hash is of the text itself, so the two agree), or null for anything else.
 */
export function digestOf(value: unknown): string | null {
  if (typeof value === 'string') return createHash('sha256').update(value, 'utf8').digest('hex');
  return isRecord(value) && value.truncated === true && typeof value.sha256 === 'string' ? value.sha256 : null;
}

export class KnownRows {
  readonly #ledger: Ledger;
  readonly #spawns = new Set<string>();
  readonly #prompts = new Set<string>();
  #from = Number.POSITIVE_INFINITY;   // every row of the ledger with a time from here on is in the sets

  constructor(ledger: Ledger) {
    this.#ledger = ledger;
  }

  /**
   * Loads the keys of the rows with a time from `since` on, those that are not loaded yet. Only the day files from the day before `since`
   * are read (see `Ledger.scan`), so that a ledger of a year costs the days that are asked for.
   */
  load(since: number): void {
    if (since >= this.#from) return;
    const window = this.#from === Number.POSITIVE_INFINITY ? { since } : { since, until: this.#from - 1 };
    for (const row of this.#ledger.scan({ event: 'spawn', ...window })) {
      const toolUseId = isRecord(row.payload) ? row.payload.toolUseId : undefined;
      if (typeof toolUseId === 'string') this.#spawns.add(spawnKey(toolUseId));
    }
    for (const row of this.#ledger.scan({ event: 'prompt', ...window })) {
      const payload = isRecord(row.payload) ? row.payload : {};
      const digest = digestOf(payload.text);
      if (typeof payload.at === 'number' && digest !== null) this.#prompts.add(promptKey(payload.at, digest));
    }
    this.#from = since;
  }

  /** An event of this time is about to be looked up: the rows of its day are loaded if they are not. An event with no time is for the days that are. */
  #reach(at: number): void {
    const time = usableTime(at);
    if (time !== null && time < this.#from) this.load(time);
  }

  /** Takes the Agent call `toolUseId`, found in a row of time `at`, for its row to be written: false when the ledger has it, or it was taken. */
  claimSpawn(toolUseId: string, at: number): boolean {
    this.#reach(at);
    const key = spawnKey(toolUseId);
    if (this.#spawns.has(key)) return false;
    this.#spawns.add(key);
    return true;
  }

  /** Takes the prompt of this time and the hash of this text for its row to be written: false when the ledger has it, or it was taken. */
  claimPrompt(at: number, digest: string): boolean {
    this.#reach(at);
    const key = promptKey(at, digest);
    if (this.#prompts.has(key)) return false;
    this.#prompts.add(key);
    return true;
  }

  /** Gives the Agent call back, because its row could not be written: the next time it is found it is tried again. */
  releaseSpawn(toolUseId: string): void {
    this.#spawns.delete(spawnKey(toolUseId));
  }

  /** Gives the prompt back, because its row could not be written. */
  releasePrompt(at: number, digest: string): void {
    this.#prompts.delete(promptKey(at, digest));
  }
}
