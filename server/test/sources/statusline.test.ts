import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readStatusline, readStatuslines, statuslineSession } from '../../src/sources/statusline';
import { useTempDirs } from '../helpers/temp';

// <dataDir>/statusline/<session id>.json, as hooks/taskmaster_statusline.py writes it: the JSON Claude Code gives its statusLine command.
// The reader takes three things from it, by these names: session_id (it has to be the session the file is named for),
// context_window.context_window_size and model.id. The file's modification time says when the session last refreshed its status line.

const SID = '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44';
const OTHER = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';
// The mtime every file written here gets (seconds, as utimesSync takes them): 0.75 ms past MTIME_MS, so only a floored mtime matches.
const MTIME_SECONDS = 1_790_100_000.45675;
const MTIME_MS = 1_790_100_000_456;

const tempDir = useTempDirs('taskmaster-statusline-source-');

function status(sessionId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    session_id: sessionId,
    model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
    version: '2.1.308',
    context_window: { context_window_size: 1_000_000, current_usage: { input_tokens: 8_500, cache_read_input_tokens: 118_000 } },
    ...over,
  };
}

/** Writes <dir>/<name> (an object as JSON, a string as it is) and gives it the mtime above. */
function put(dir: string, name: string, content: unknown): void {
  const file = join(dir, name);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  utimesSync(file, MTIME_SECONDS, MTIME_SECONDS);
}

describe('statuslineSession', () => {
  it('is the session id of a file named <session id>.json, the names the wrapper writes', () => {
    expect(statuslineSession(`${SID}.json`)).toBe(SID);
    expect(statuslineSession('A_b-9.json')).toBe('A_b-9');
  });

  it('is null for any other name: the wrapper\'s temporary files, and names it never writes', () => {
    for (const name of [`.${SID}.4242.tmp`, `${SID}.json.tmp`, `${SID}.jsonl`, '.json', 'a.b.json', `.${SID}.json`, 'a b.json', `${SID}.JSON`, `${SID}`]) {
      expect(statuslineSession(name), name).toBeNull();
    }
  });
});

describe('readStatusline', () => {
  it('reads the window size from context_window.context_window_size, the model from model.id, and the time from the file', () => {
    const dir = tempDir();
    put(dir, `${SID}.json`, status(SID));

    expect(readStatusline(dir, SID)).toEqual({ windowSize: 1_000_000, model: 'claude-opus-5-5', at: MTIME_MS });
  });

  it('is null when there is no file for the session, or what is there is not a file', () => {
    const dir = tempDir();
    mkdirSync(join(dir, `${OTHER}.json`));

    expect(readStatusline(dir, SID)).toBeNull();
    expect(readStatusline(dir, OTHER)).toBeNull();
    expect(readStatusline(join(dir, 'missing'), SID)).toBeNull();
  });

  it('has no window size for a size that is missing, not a number, or not above 0, and no model for a missing id', () => {
    const dir = tempDir();
    const cases: [Record<string, unknown>, number | null, string | null][] = [
      [status(SID, { context_window: undefined }), null, 'claude-opus-5-5'],
      [status(SID, { context_window: { used_percentage: 13 } }), null, 'claude-opus-5-5'],
      [status(SID, { context_window: { context_window_size: '1000000' } }), null, 'claude-opus-5-5'],
      [status(SID, { context_window: { context_window_size: 0 } }), null, 'claude-opus-5-5'],
      [status(SID, { context_window: { context_window_size: -5 } }), null, 'claude-opus-5-5'],
      [status(SID, { context_window: 'big' }), null, 'claude-opus-5-5'],
      [status(SID, { model: undefined }), 1_000_000, null],
      [status(SID, { model: 'claude-opus-5-5' }), 1_000_000, null],   // a model that is a bare string is not the documented shape
      [status(SID, { model: { id: '  ' } }), 1_000_000, null],
      [status(SID, { context_window: { context_window_size: 200_000 }, model: { id: 'claude-haiku-4-5-20251001' } }), 200_000, 'claude-haiku-4-5-20251001'],
    ];

    for (const [content, windowSize, model] of cases) {
      put(dir, `${SID}.json`, content);
      expect(readStatusline(dir, SID), JSON.stringify(content)).toEqual({ windowSize, model, at: MTIME_MS });
    }
  });

  it('takes nothing from a file that is not a JSON object, or is the status of another session, but still dates it', () => {
    const dir = tempDir();
    for (const content of ['', '{ not json', '[1]', 'null', JSON.stringify(status(OTHER)), JSON.stringify(status(SID, { session_id: undefined }))]) {
      put(dir, `${SID}.json`, content);
      expect(readStatusline(dir, SID), content).toEqual({ windowSize: null, model: null, at: MTIME_MS });
    }
  });
});

describe('readStatuslines', () => {
  it('reads every <session id>.json of the directory, by session id, and nothing else in it', () => {
    const dir = tempDir();
    put(dir, `${SID}.json`, status(SID));
    put(dir, `${OTHER}.json`, status(OTHER, { context_window: { context_window_size: 200_000 }, model: { id: 'claude-haiku-4-5' } }));
    put(dir, `.${SID}.4242.tmp`, status(SID, { context_window: { context_window_size: 5 } }));
    put(dir, 'notes.txt', 'x');
    mkdirSync(join(dir, 'sub.json'));

    expect(readStatuslines(dir)).toEqual(
      new Map([
        [SID, { windowSize: 1_000_000, model: 'claude-opus-5-5', at: MTIME_MS }],
        [OTHER, { windowSize: 200_000, model: 'claude-haiku-4-5', at: MTIME_MS }],
      ]),
    );
  });

  it('is empty for a directory that is not there', () => {
    expect(readStatuslines(join(tempDir(), 'statusline'))).toEqual(new Map());
  });
});
