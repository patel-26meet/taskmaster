import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, textOrNull } from '../util/values';

// <dataDir>/statusline/<session id>.json: the JSON that Claude Code gives its statusLine command on every refresh of the status line,
// which hooks/taskmaster_statusline.py writes there as it came, one file per session, replaced each time. Three fields are read, by these
// names: `session_id` (it must be the session the file is named for), `context_window.context_window_size` (the exact window the
// session runs with) and `model.id`. The file's modification time is when the session last refreshed its status line.

/** What the statusline of one session reported last. */
export interface StatuslineReading {
  windowSize: number | null;   // context_window.context_window_size, when it is a number above 0
  model: string | null;        // model.id
  at: number;                  // the file's modification time, ms since the epoch, floored
}

// The names the wrapper writes: the session id it checked (letters, digits, _ and -), and .json.
const FILE_NAME = /^([A-Za-z0-9_-]+)\.json$/;

// The temporary file the wrapper writes first and then renames over <session id>.json: `.<session id>.<pid>.tmp`. A wrapper that is killed between the two (a
// SIGTERM) leaves it behind.
const TEMPORARY_NAME = /^\..+\.tmp$/;

/** The session a file of the statusline directory is for, by its name; null for any other name (the wrapper's temporary files among them). */
export function statuslineSession(fileName: string): string | null {
  return FILE_NAME.exec(fileName)?.[1] ?? null;
}

/** The reading of a status object for the session `sessionId`; a status of another session, or that is not an object, gives nothing. */
function readingOf(data: unknown, sessionId: string, at: number): StatuslineReading {
  if (!isRecord(data) || data.session_id !== sessionId) return { windowSize: null, model: null, at };
  const window = isRecord(data.context_window) ? data.context_window.context_window_size : undefined;
  return {
    windowSize: typeof window === 'number' && Number.isFinite(window) && window > 0 ? window : null,
    model: isRecord(data.model) ? textOrNull(data.model.id) : null,
    at,
  };
}

/**
 * The reading of <dir>/<sessionId>.json, null when there is no such file. A file that is there but cannot be read as the status of that
 * session still gives a reading, with no window size and no model, so that it is dated and the retention sweep can remove it.
 */
export function readStatusline(dir: string, sessionId: string): StatuslineReading | null {
  const file = join(dir, `${sessionId}.json`);
  let at: number;
  let text: string;
  try {
    const stats = statSync(file);
    if (!stats.isFile()) return null;
    at = Math.floor(stats.mtimeMs);
    text = readFileSync(file, 'utf8');
  } catch {
    return null;   // not there (any more): the wrapper replaces the file by a rename, and the sweep removes it
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return readingOf(data, sessionId, at);
}

/** The temporary files of the wrapper in the directory, each with its modification time (ms since the epoch, floored); none when the directory is not there. */
export function wrapperTemporaries(dir: string): { path: string; at: number }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found: { path: string; at: number }[] = [];
  for (const name of names) {
    if (!TEMPORARY_NAME.test(name)) continue;
    const path = join(dir, name);
    try {
      const stats = statSync(path);
      if (stats.isFile()) found.push({ path, at: Math.floor(stats.mtimeMs) });
    } catch {
      // gone since the listing: renamed over the file of its session, or removed
    }
  }
  return found;
}

/** Every reading of the directory, by session id; an empty map when the directory is not there. */
export function readStatuslines(dir: string): Map<string, StatuslineReading> {
  const readings = new Map<string, StatuslineReading>();
  let names: string[];
  try {
    names = readdirSync(dir).toSorted();
  } catch {
    return readings;
  }
  for (const name of names) {
    const sessionId = statuslineSession(name);
    const reading = sessionId === null ? null : readStatusline(dir, sessionId);
    if (sessionId !== null && reading !== null) readings.set(sessionId, reading);
  }
  return readings;
}
