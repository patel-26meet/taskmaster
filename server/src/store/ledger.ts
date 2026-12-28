import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ActivityEvent, LedgerRow } from '@taskmaster/shared';
import { monotonicFactory } from 'ulid';
import { CHUNK_BYTES, linesBackward } from '../util/lines';
import { clipLine, isRecord, oneLine, textOrNull } from '../util/values';
import { permissionLine, runningLine } from './hooks';

// The ledger: everything observable about agent behaviour, one JSON row per line, in data/ledger/YYYY-MM-DD.jsonl (the local
// date of the row's time). It is append-only: nothing here rewrites or deletes a row. The activity feed is a projection of
// it (`toActivity`), not a second store.
// A row's time is the time of the event it records: a hook is written as it arrives, so its time is the time of writing, but a
// prompt or an Agent call found in a transcript is written when the server notices it, which for the history read at boot is long
// after, and its writer says when it happened (`NewLedgerRow.at`). A row goes to the end of the file of its day, so the order of a
// file is the order of appending, and it is the order of the times only for a writer that appends in time order.

const DEFAULT_LIMIT = 500;
const MAX_FIELD_BYTES = 32_768;   // a top-level payload field larger than this is cut down (see truncateLarge)
const SUMMARY_CHARS = 120;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const ULID_TIME_MAX = 2 ** 48 - 1;   // the last millisecond a ULID can hold

/**
 * What a caller gives `append`: a row without the id, which the ledger sets, and with the time of its event when the caller knows it
 * (`at`, ms since the epoch; the time of writing when it is left out or is not a usable time, see `usableTime`). `v` may be left
 * out; it is always 1.
 */
export type NewLedgerRow = Omit<LedgerRow, 'v' | 'id' | 'at'> & { v?: 1; at?: number };

export interface LedgerQuery {
  since?: number;       // rows at or after this time (ms)
  until?: number;       // rows at or before this time (ms)
  sessionId?: string;
  event?: string;       // the whole name, e.g. "hook.PreToolUse"
  repo?: string;
  id?: string;          // one row by its ULID: the query ends at the first row that has it
  kind?: string | readonly string[];   // only the rows that show on the activity feed, and with this kind or one of these (see ACTIVITY_KINDS)
  limit?: number;       // default 500
}

// Times -------------------------------------------------------------------------------------------------------------------

/**
 * A time a writer gave, as a whole millisecond, or null when it is not a usable time: not a number, not finite, not above 0, or past
 * what a ULID can hold. A row that is given no usable time is stamped with the time of writing.
 */
export function usableTime(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > ULID_TIME_MAX) return null;
  return Math.floor(value);   // a ULID is made from whole milliseconds
}

// Large fields ------------------------------------------------------------------------------------------------------------

/** The text a value is measured and hashed by: a string by itself, anything else by its JSON. Undefined for what has no JSON. */
function bodyOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** What stands in for a value that was too big to keep: its size in bytes and the hash of what was there. */
function marker(body: string, bytes: number): { truncated: true; bytes: number; sha256: string } {
  return { truncated: true, bytes, sha256: createHash('sha256').update(body, 'utf8').digest('hex') };
}

/** The value as it is, or its marker when it is over the limit. */
function truncateWhole(value: unknown, maxBytes: number): unknown {
  const body = bodyOf(value);
  if (body === undefined) return value;   // undefined, a function: nothing to measure
  const bytes = Buffer.byteLength(body, 'utf8');
  return bytes <= maxBytes ? value : marker(body, bytes);
}

/** True for an object made with braces, JSON.parse or Object.create(null), not for an array, a Map, a Buffer or an instance of a class. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;   // nothing but Object.prototype above it, whichever realm made it
}

/**
 * One top-level field of the payload, as it goes into the row. Within the limit it is kept. A string or an array over it is replaced
 * whole. A plain object over it is cut one level down: each of its members over the limit is replaced and the others are kept, and
 * only an object that is still over the limit after that is replaced whole.
 */
function truncateField(value: unknown, maxBytes: number): unknown {
  const body = bodyOf(value);
  if (body === undefined) return value;
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes <= maxBytes) return value;
  if (isPlainObject(value)) {
    // fromEntries defines each key as an own property, so a member called "__proto__" stays a member.
    const kept = Object.fromEntries(Object.entries(value).map(([key, member]) => [key, truncateWhole(member, maxBytes)]));
    if (Buffer.byteLength(JSON.stringify(kept), 'utf8') <= maxBytes) return kept;
  }
  return marker(body, bytes);
}

/**
 * A copy of the payload in which no top-level field is over `maxBytes` UTF-8 bytes (a string by its own bytes, anything else by its
 * JSON), so that the row stays small and usable:
 *  - a string or an array over the limit is replaced by `{ truncated: true, bytes, sha256 }`, the size and hash of what was there;
 *  - an object over the limit is cut one level down: each of its members over the limit is replaced the same way and the others are
 *    kept, so `tool_input: { file_path, content: <2 MB> }` still says which file. Only an object that is still over the limit after
 *    that (one with a great many members, each of them small) is replaced whole. Nothing is looked into below the members.
 * The transcript keeps the full text. The input is never changed.
 */
export function truncateLarge(payload: Record<string, unknown>, maxBytes = MAX_FIELD_BYTES): Record<string, unknown> {
  // fromEntries defines each key as an own property, so a key called "__proto__" stays a key.
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, truncateField(value, maxBytes)]));
}

/** The size in bytes that a field had before it was cut to a marker by `truncateLarge`; null for a field that was not cut. */
function cutBytes(value: unknown): number | null {
  return isRecord(value) && value.truncated === true && typeof value.bytes === 'number' && Number.isFinite(value.bytes) ? value.bytes : null;
}

/**
 * The payload of a `prompt` row: the text and the time of the prompt, the text cut as every large field is. A text that was cut also
 * leaves its first characters beside the marker (`preview`, on one line, 120 at most, the last a "…"), so that the feed can say what a prompt of 40 KB
 * began with.
 */
export function promptPayload(words: string, at: number): Record<string, unknown> {
  const payload = truncateLarge({ text: words, at });
  return cutBytes(payload.text) === null ? payload : { ...payload, preview: clipLine(words, SUMMARY_CHARS) };
}

// Day files ---------------------------------------------------------------------------------------------------------------

/** The local calendar day of a time, `shift` days later (earlier, when it is negative), as a day file is named: 2026-10-22. */
function dayOf(ms: number, shift = 0): string {
  const date = new Date(ms);
  date.setDate(date.getDate() + shift);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The row on this line, or null when it is not JSON or is not shaped like a row. */
function parseRow(line: Buffer): LedgerRow | null {
  let value: unknown;
  try {
    value = JSON.parse(line.toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.at !== 'number' || typeof value.event !== 'string') return null;
  return value as unknown as LedgerRow;
}

function finite(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

// The ledger --------------------------------------------------------------------------------------------------------------

export class Ledger {
  readonly #dir: string;
  readonly #nextId = monotonicFactory();   // ids sort in the order they were made, even within one millisecond
  #skipped = 0;
  /** Told of every row once it is written (the server puts the ones the feed shows on the bus); a throw is swallowed. */
  onAppend: ((row: LedgerRow) => void) | null = null;

  constructor(dir: string) {
    this.#dir = dir;
  }

  /** The lines the latest `query` could not read (not JSON, or not a row), among those it looked at. */
  get skipped(): number {
    return this.#skipped;
  }

  /**
   * Writes one row to the file of its day and returns it as written: the day is the local date of the row's `at` (the time of the
   * event when the writer gave one, else now), and the row goes to the end of that file. The directory is made when it is not there.
   * A top-level field of the payload over 32 KB is cut here too (see `truncateLarge`; a payload that was already cut is not cut
   * again), so no writer can put a field larger than that into a row. Ids keep the order of appending even when the times do not
   * (the ULID factory does not go back in time).
   */
  append(row: NewLedgerRow): LedgerRow {
    const at = usableTime(row.at) ?? Date.now();
    const stored: LedgerRow = {
      v: 1,
      id: this.#nextId(at),
      at,
      event: row.event,
      sessionId: row.sessionId ?? null,
      repo: row.repo ?? null,
      agentId: row.agentId ?? null,
      agentType: row.agentType ?? null,
      cliVersion: row.cliVersion ?? null,
      payload: truncateLarge(row.payload),
    };
    mkdirSync(this.#dir, { recursive: true });
    appendFileSync(join(this.#dir, `${dayOf(at)}.jsonl`), `${JSON.stringify(stored)}\n`);   // JSON puts a newline in a string as \n
    try {
      this.onAppend?.(stored);
    } catch { /* the row is written; announcing it is not the writer's business */ }
    return stored;
  }

  /**
   * The rows that match every filter, newest first, at most `limit` (500 when not given). "Newest" is the order of the ledger: the day
   * files from the newest day to the oldest, and each file from its last row to its first (see `scan`). It reads no more than that
   * takes: it stops after the `limit`-th row that matches.
   */
  query(opts: LedgerQuery = {}): LedgerRow[] {
    const requested = opts.limit;
    const limit = typeof requested === 'number' && !Number.isNaN(requested) && requested >= 0 ? Math.floor(requested) : DEFAULT_LIMIT;
    const rows: LedgerRow[] = [];
    if (limit === 0) {
      this.#skipped = 0;
      return rows;
    }
    for (const row of this.scan(opts)) {
      rows.push(row);
      if (rows.length >= limit) break;
    }
    return rows;
  }

  /**
   * The rows that match every filter, one at a time, newest first, with no limit but the one the caller sets by not asking for more:
   * the file in hand is read backwards, a chunk at a time, only as far as the rows asked for reach, and the next one is not opened until
   * it is needed. Only the day files that can hold a row between `since` and `until` are opened (see `#dayFiles`). A query for one `id`
   * ends at the first row that has it. A line that cannot be read is skipped and counted in `skipped` (the count of the latest scan
   * that was started: it is that of the lines it has looked at so far).
   */
  *scan(opts: Omit<LedgerQuery, 'limit'> = {}): Generator<LedgerRow> {
    this.#skipped = 0;
    const since = finite(opts.since);
    const until = finite(opts.until);
    const kinds = opts.kind === undefined ? undefined : new Set(typeof opts.kind === 'string' ? [opts.kind] : opts.kind);
    // A line can only match a text filter if it holds that text as a JSON string. Checking that first spares parsing the
    // lines of every other kind, which is most of them when a boot asks for all the spawn rows of a month.
    const needles = [opts.event, opts.sessionId, opts.repo, opts.id].filter((value) => value !== undefined).map((value) => Buffer.from(JSON.stringify(value)));

    for (const name of this.#dayFiles(since, until)) {
      let fd: number | undefined;
      try {
        fd = openSync(join(this.#dir, name), 'r');
        for (const { bytes } of linesBackward(fd, fstatSync(fd).size, CHUNK_BYTES, { keepUnterminated: true })) {
          if (!needles.every((needle) => bytes.includes(needle))) continue;
          const row = parseRow(bytes);
          if (row === null) {
            this.#skipped += 1;
            continue;
          }
          if (since !== undefined && row.at < since) continue;
          if (until !== undefined && row.at > until) continue;
          if (opts.sessionId !== undefined && row.sessionId !== opts.sessionId) continue;
          if (opts.event !== undefined && row.event !== opts.event) continue;
          if (opts.repo !== undefined && row.repo !== opts.repo) continue;
          if (opts.id !== undefined && row.id !== opts.id) continue;
          if (kinds !== undefined && !kinds.has(project(row)?.kind ?? '')) continue;
          yield row;
          if (opts.id !== undefined) return;   // there is one row with an id
        }
      } catch {
        // A file that cannot be opened or read (it was removed, or is shorter than it was) has no more rows to give.
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
  }

  /**
   * The names of the day files that can hold a row in [since, until], newest first. A missing directory has none. A file is named by
   * the local date of the row it holds as the writer saw it (the time zone of the machine can change, and a row goes to the file of
   * the day it was written), so a day on each side of the days of `since` and `until` is taken too: the times of the rows are still
   * what decides which of them are given.
   */
  #dayFiles(since: number | undefined, until: number | undefined): string[] {
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch {
      return [];
    }
    const first = since === undefined ? '' : dayOf(since, -1);
    const last = until === undefined ? '9999-99-99' : dayOf(until, 1);
    return names
      .filter((name) => {
        const day = DAY_FILE.exec(name)?.[1];
        return day !== undefined && day >= first && day <= last;
      })
      .toSorted()
      .toReversed();
  }
}

// The activity projection -------------------------------------------------------------------------------------------------

// What a SessionStart says of how the session came to start: its `source` is startup, resume, clear (/clear) or compact.
const SESSION_START_LINES: Readonly<Record<string, string>> = {
  startup: 'Session started',
  resume: 'Session resumed',
  clear: 'Session cleared',
  compact: 'Session compacted',
};

/** The feed line of a SessionStart, from its `source`: a source nobody knows yet is named, and none at all is a plain start. */
function sessionStartLine(source: unknown): string {
  const named = textOrNull(source);
  if (named === null) return SESSION_START_LINES.startup;
  return Object.hasOwn(SESSION_START_LINES, named) ? SESSION_START_LINES[named] : `Session started (${clipLine(named, 40)})`;
}

/** Every kind the projection gives a row: the kinds a line of the activity feed can have. */
export const ACTIVITY_KINDS = [
  'prompt',
  'tool',
  'permission',
  'subagent.start',
  'subagent.stop',
  'stop',
  'notification',
  'session.start',
  'session.end',
  'glossary',
  'kb',
  'notify',
] as const satisfies readonly ActivityEvent['kind'][];

interface Projection {
  kind: (typeof ACTIVITY_KINDS)[number];
  summary: string;
}

/** The term a glossary row is about: its term (the entry's, when the row carries one), else its slug. */
function termOf(payload: Record<string, unknown>, fromEntry: boolean): string {
  const entry = fromEntry && isRecord(payload.entry) ? textOrNull(payload.entry.term) : null;
  return clipLine(entry ?? textOrNull(payload.term) ?? textOrNull(payload.slug) ?? '', SUMMARY_CHARS);
}

/** The kind and the line of the activity feed for a row, or null when the row is not shown there. */
function project(row: LedgerRow): Projection | null {
  const payload: Record<string, unknown> = isRecord(row.payload) ? row.payload : {};
  const tool = textOrNull(payload.tool_name);
  switch (row.event) {
    case 'hook.UserPromptSubmit':
      // The prompt a person types is in the ledger twice, as this row and as the `prompt` row read from the transcript, and the feed has
      // one line for it, the prompt row's (ruling R44). What the harness delivers through this hook (a subagent's hand-back, a message of
      // another session, the notification of a finished task: ruling R59) has no line at all; the row stays in the ledger, in full.
      return null;
    case 'hook.PreToolUse':
      return tool === null ? null : { kind: 'tool', summary: runningLine(tool, payload.tool_input) };
    case 'hook.PostToolUseFailure':
      return { kind: 'tool', summary: `${tool ?? 'Tool'} failed` };
    case 'hook.PermissionRequest':
      return { kind: 'permission', summary: permissionLine(tool, payload.tool_input) };
    case 'hook.PermissionDenied':
      return { kind: 'permission', summary: tool === null ? 'Permission denied' : `Permission denied: ${tool}` };
    case 'hook.SubagentStart':
      // The `spawn` row, written when the Agent call is read from the transcript, is the feed line of a subagent's start (ruling R44).
      return null;
    case 'hook.SubagentStop': {
      // A Stop that names no agent_type is the end of one of the short agents that Claude Code runs for itself: nothing ever showed it (no SubagentStart,
      // Agent call or transcript), the board has no subagent of it, and a line of the feed for it would say nothing of any agent (ruling R57). The row
      // stays in the ledger, in full.
      const type = textOrNull(payload.agent_type) ?? textOrNull(row.agentType);
      return type === null ? null : { kind: 'subagent.stop', summary: `Subagent finished: ${type}` };
    }
    case 'hook.Stop':
      return { kind: 'stop', summary: 'Turn ended' };
    case 'hook.Notification': {
      const words = clipLine(textOrNull(payload.message) ?? '', SUMMARY_CHARS);
      return { kind: 'notification', summary: words === '' ? 'Notification' : words };
    }
    case 'hook.SessionStart':
      return { kind: 'session.start', summary: sessionStartLine(payload.source) };
    case 'hook.SessionEnd': {
      const reason = clipLine(textOrNull(payload.reason) ?? '', SUMMARY_CHARS);
      return { kind: 'session.end', summary: reason === '' ? 'Session ended' : `Session ended: ${reason}` };
    }
    case 'spawn': {
      // The row is written when the Agent call appears in a transcript, so it carries the model the store knew then, or none.
      const type = textOrNull(payload.type) ?? textOrNull(row.agentType) ?? 'subagent';
      const model = textOrNull(payload.model);
      const description = oneLine(textOrNull(payload.description) ?? '');
      const head = model === null ? `Spawned ${type}` : `Spawned ${type} (${model})`;
      return { kind: 'subagent.start', summary: description === '' ? head : `${head}: ${description}` };
    }
    case 'prompt': {
      const words = clipLine(textOrNull(payload.text) ?? '', SUMMARY_CHARS);
      if (words !== '') return { kind: 'prompt', summary: words };
      // A text over 32 KB is a marker (see truncateLarge), and its prompt still has its line: how large it was, and what it began with
      // when the row kept that.
      const bytes = cutBytes(payload.text);
      if (bytes === null) return null;
      const size = `Prompt (${String(Math.round(bytes / 1024))} KB)`;
      const preview = clipLine(textOrNull(payload.preview) ?? '', SUMMARY_CHARS);
      return { kind: 'prompt', summary: preview === '' ? size : `${size}: ${preview}` };
    }
    case 'glossary.proposed':
      return { kind: 'glossary', summary: `Proposed term: ${termOf(payload, false)}` };
    case 'glossary.approved':
      return { kind: 'glossary', summary: `Approved term: ${termOf(payload, true)}` };
    case 'glossary.rejected':
      return { kind: 'glossary', summary: `Rejected term: ${termOf(payload, false)}` };
    case 'glossary.updated':
      return { kind: 'glossary', summary: `${payload.status === 'retired' ? 'Retired' : 'Updated'} term: ${termOf(payload, true)}` };
    case 'glossary.injected': {
      // A subagent's injection stays in the ledger: one line per spawn would drown the feed.
      if (payload.mode !== 'SessionStart') return null;
      const count = Array.isArray(payload.slugs) ? payload.slugs.length : 0;
      return { kind: 'glossary', summary: `Injected ${String(count)} entries (${String(typeof payload.bytes === 'number' ? payload.bytes : 0)} chars)` };
    }
    case 'kb.written':
      return { kind: 'kb', summary: `Note: ${clipLine(textOrNull(payload.title) ?? '', SUMMARY_CHARS) || 'untitled'}` };
    case 'kb.confirmed':
      return { kind: 'kb', summary: `Confirmed note ${textOrNull(payload.id) ?? ''}`.trimEnd() };
    case 'kb.retired':
      return { kind: 'kb', summary: `Retired note ${textOrNull(payload.id) ?? ''}`.trimEnd() };
    case 'kb.promoted':
      return { kind: 'kb', summary: `Promoted note to glossary: ${textOrNull(payload.slug) ?? ''}`.trimEnd() };
    case 'notify.sent':
      return { kind: 'notify', summary: `Notified: ${clipLine(textOrNull(payload.text) ?? '', SUMMARY_CHARS)}`.trimEnd() };
    default:
      // Every ledger-only hook (ConfigChange, PreCompact, ...), PostToolUse (its Pre row shows the call), decisions, and any
      // name nobody knows yet.
      return null;
  }
}

/** The activity feed's view of a ledger row, or null when the row does not belong on the feed. */
export function toActivity(row: LedgerRow): ActivityEvent | null {
  const shown = project(row);
  if (shown === null) return null;
  return {
    id: row.id,
    at: row.at,
    sessionId: row.sessionId ?? '',
    repo: row.repo ?? '',
    kind: shown.kind,
    summary: shown.summary,
    ledgerId: row.id,
  };
}
