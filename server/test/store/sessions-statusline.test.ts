import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SessionSummary } from '@taskmaster/shared';
import { describe, expect, it, vi } from 'vitest';
import { DAY, HOUR, MINUTE, REPO_DIR, SID, T0, agent, agentCallRow, agentResultRow, harness, iso, jsonl, promptRow, record, tempDir, transcriptPathFor } from '../helpers/sessions';

// Ruling R54: Claude Code gives its statusLine command the exact context window the session runs with, and hooks/taskmaster_statusline.py
// writes that JSON to <dataDir>/statusline/<session id>.json. The store measures the session against that window (windowSource
// 'statusline'), over the config map and its default; the context itself still comes from the transcript. Every store here runs over a
// temp claudeHome and a temp dataDir, with the clock injected: the files are dated against the store's clock (T0), not the real one.

const OTHER = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';
const THIRD = 'c1e2a3b4-5d6f-4a7b-8c9d-0e1f2a3b4c5d';

interface StatusOptions {
  windowSize?: unknown;   // context_window.context_window_size (1,000,000 unless given; undefined leaves it out)
  model?: unknown;        // model.id (claude-opus-5-5 unless given)
  inside?: unknown;       // the session_id inside the file (the session it is named for unless given)
  at?: number;            // its modification time (T0 unless given)
}

/** <dataDir>/statusline/<sessionId>.json as the wrapper writes it: the status JSON Claude Code gives the statusLine command. */
function writeStatusline(dataDir: string, sessionId: string, options: StatusOptions = {}): string {
  const file = join(dataDir, 'statusline', `${sessionId}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      session_id: 'inside' in options ? options.inside : sessionId,
      model: { id: 'model' in options ? options.model : 'claude-opus-5-5', display_name: 'Opus 5.5' },
      version: '2.1.308',
      context_window: { context_window_size: 'windowSize' in options ? options.windowSize : 1_000_000, used_percentage: 13 },
    }),
  );
  dateFile(file, options.at ?? T0);
  return file;
}

function dateFile(file: string, at: number): void {
  utimesSync(file, at / 1000, at / 1000);
}

/** An assistant row with usage on `model`: the context it leaves is 10 + 90 + 900 = 1000 tokens. */
const usageRow = (model: string, at: number): object => ({
  type: 'assistant',
  uuid: `a-${String(at)}`,
  timestamp: iso(at),
  message: { id: `msg_${String(at)}`, model, role: 'assistant', content: [{ type: 'text', text: 'Reading the code' }], usage: { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 900 } },
});

/** Directories for a store that is yet to be made, so that files can be put in them first: what a boot finds. */
function dirs(): { claudeHome: string; dataDir: string } {
  return { claudeHome: tempDir(), dataDir: tempDir() };
}

function statuslineFiles(dataDir: string): string[] {
  const dir = join(dataDir, 'statusline');
  return existsSync(dir) ? readdirSync(dir).toSorted() : [];
}

describe('SessionStore: the context window from the statusline', () => {
  it('measures a session against the window its statusline reported, read at boot, over the config map; the context is the transcript\'s', async () => {
    const d = dirs();
    writeStatusline(d.dataDir, SID, { windowSize: 200_000 });                                // the config says 1,000,000 for claude-opus-5-5
    writeStatusline(d.dataDir, OTHER, { windowSize: 1_000_000, model: 'claude-mystery-1' });  // no entry: the default would be 200,000
    const h = harness({ dirs: d, agents: [agent(SID), agent(OTHER, { pid: 41002 })] });
    writeFileSync(transcriptPathFor(d.claudeHome, SID), jsonl(usageRow('claude-opus-5-5', T0)));
    writeFileSync(transcriptPathFor(d.claudeHome, OTHER), jsonl(usageRow('claude-mystery-1', T0)));

    await h.store.refreshSessions();
    expect(h.store.get(SID)?.tokens).toEqual({ context: 0, windowSize: 200_000, windowSource: 'statusline' });   // before the transcript is read, too
    h.store.refreshTranscript(SID);
    h.store.refreshTranscript(OTHER);

    expect(h.store.get(SID)).toMatchObject({ model: 'claude-opus-5-5', tokens: { context: 1000, windowSize: 200_000, windowSource: 'statusline' } });
    expect(h.store.get(OTHER)).toMatchObject({ model: 'claude-mystery-1', tokens: { context: 1000, windowSize: 1_000_000, windowSource: 'statusline' } });
  });

  it('measures by the config map, then its default, when the statusline gave no window: no file, no usable size, or the status of another session', async () => {
    const d = dirs();
    writeStatusline(d.dataDir, OTHER, { windowSize: undefined });
    writeStatusline(d.dataDir, THIRD, { windowSize: 400_000, inside: SID });
    const h = harness({ dirs: d, agents: [agent(SID), agent(OTHER, { pid: 41002 }), agent(THIRD, { pid: 41003 })] });
    writeFileSync(transcriptPathFor(d.claudeHome, SID), jsonl(usageRow('claude-opus-5-5', T0)));
    writeFileSync(transcriptPathFor(d.claudeHome, OTHER), jsonl(usageRow('claude-mystery-1', T0)));
    writeFileSync(transcriptPathFor(d.claudeHome, THIRD), jsonl(usageRow('claude-opus-5-5', T0)));
    await h.store.refreshSessions();

    for (const id of [SID, OTHER, THIRD]) h.store.refreshTranscript(id);

    expect(h.store.get(SID)?.tokens).toEqual({ context: 1000, windowSize: 1_000_000, windowSource: 'model' });
    expect(h.store.get(OTHER)?.tokens).toEqual({ context: 1000, windowSize: 200_000, windowSource: 'default' });
    expect(h.store.get(THIRD)?.tokens).toEqual({ context: 1000, windowSize: 1_000_000, windowSource: 'model' });
  });

  it('takes a file that appears or changes when refreshStatusline is called for it, and emits the summary only when the window changed', async () => {
    const h = harness({ agents: [agent(SID)] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(usageRow('claude-opus-5-5', T0)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)?.tokens).toEqual({ context: 1000, windowSize: 1_000_000, windowSource: 'model' });
    const log = record(h.store);

    writeStatusline(h.dataDir, SID, { windowSize: 400_000 });
    h.store.refreshStatusline(SID);
    writeStatusline(h.dataDir, SID, { windowSize: 400_000, at: T0 + MINUTE });   // the next refresh of the status line: the same window
    h.store.refreshStatusline(SID);

    expect(h.store.get(SID)?.tokens).toEqual({ context: 1000, windowSize: 400_000, windowSource: 'statusline' });
    expect(log.session.map((summary) => summary.tokens)).toEqual([{ context: 1000, windowSize: 400_000, windowSource: 'statusline' }]);

    writeStatusline(h.dataDir, SID, { windowSize: 1_000_000, at: T0 + 2 * MINUTE });   // the session switched to a model with another window
    h.store.refreshStatusline(SID);

    expect(h.store.get(SID)?.tokens).toEqual({ context: 1000, windowSize: 1_000_000, windowSource: 'statusline' });
    expect(log.session).toHaveLength(2);
  });

  it('does not rebuild the summary for a write that changes neither the window nor the model: the status line of a session that streams is written about three times a second', async () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(usageRow('claude-opus-5-5', T0)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    writeStatusline(h.dataDir, SID, { windowSize: 400_000 });
    h.store.refreshStatusline(SID);
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', tokens: { windowSize: 400_000, windowSource: 'statusline' } });
    const log = record(h.store);

    // the same window and model, again and again; meanwhile the session has grown stale, which no refresh of the sessions has said yet: a rebuild would
    h.clock.now = T0 + 8 * DAY;
    for (const n of [1, 2, 3]) {
      writeStatusline(h.dataDir, SID, { windowSize: 400_000, at: T0 + 8 * DAY + n * 300 });
      h.store.refreshStatusline(SID);
    }
    expect(log.session).toEqual([]);

    // a write that changes the window is announced, with all that changed since
    writeStatusline(h.dataDir, SID, { windowSize: 1_000_000, at: T0 + 8 * DAY + 2000 });
    h.store.refreshStatusline(SID);
    expect(log.session.map((summary) => [summary.state, summary.tokens.windowSize])).toEqual([['stale', 1_000_000]]);

    // one that changes the model alone is looked at: a model that is not the transcript's is said on stderr
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    writeStatusline(h.dataDir, SID, { windowSize: 1_000_000, model: 'claude-sonnet-5-5', at: T0 + 8 * DAY + 3000 });
    h.store.refreshStatusline(SID);
    expect(errors.mock.calls.map(([line]) => String(line))).toEqual([expect.stringContaining('"claude-sonnet-5-5"')]);

    // and one that takes the file away is announced
    rmSync(join(h.dataDir, 'statusline', `${SID}.json`));
    h.store.refreshStatusline(SID);
    expect(log.session.map((summary) => summary.tokens)).toEqual([
      { context: 1000, windowSize: 1_000_000, windowSource: 'statusline' },
      { context: 1000, windowSize: 1_000_000, windowSource: 'model' },
    ]);
  });

  it('goes back to the config window when the file is removed', async () => {
    const d = dirs();
    const file = writeStatusline(d.dataDir, SID, { windowSize: 400_000 });
    const h = harness({ dirs: d, agents: [agent(SID)] });
    writeFileSync(transcriptPathFor(d.claudeHome, SID), jsonl(usageRow('claude-opus-5-5', T0)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)?.tokens.windowSource).toBe('statusline');

    rmSync(file);
    h.store.refreshStatusline(SID);

    expect(h.store.get(SID)?.tokens).toEqual({ context: 1000, windowSize: 1_000_000, windowSource: 'model' });
  });

  it('keeps the reading of a session it does not track yet, without making a session of it, and uses it once the session appears', async () => {
    const d = dirs();
    writeStatusline(d.dataDir, SID, { windowSize: 700_000 });
    const h = harness({ dirs: d, agents: [] });
    await h.store.refreshSessions();
    const log = record(h.store);

    h.store.refreshStatusline(SID);
    expect(h.store.get(SID)).toBeUndefined();
    expect(log.session).toEqual([]);

    h.agents.push(agent(SID));
    await h.store.refreshSessions();

    expect(h.store.get(SID)?.tokens).toEqual({ context: 0, windowSize: 700_000, windowSource: 'statusline' });
  });

  it('keeps the transcript\'s exact model id, and says once for each session on stderr when its statusline reports another', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const d = dirs();
    writeStatusline(d.dataDir, SID, { model: 'claude-sonnet-5-5' });
    writeStatusline(d.dataDir, OTHER, { model: 'claude-opus-5-5' });
    const h = harness({ dirs: d, agents: [agent(SID), agent(OTHER, { pid: 41002 })] });
    const path = transcriptPathFor(d.claudeHome, SID);
    writeFileSync(path, jsonl(usageRow('claude-opus-5-5', T0)));
    writeFileSync(transcriptPathFor(d.claudeHome, OTHER), jsonl(usageRow('claude-opus-5-5', T0)));
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);
    h.store.refreshTranscript(OTHER);
    writeFileSync(path, jsonl(usageRow('claude-opus-5-5', T0), usageRow('claude-opus-5-5', T0 + MINUTE)));
    h.store.refreshTranscript(SID);
    writeStatusline(d.dataDir, SID, { model: 'claude-sonnet-5-5', windowSize: 900_000, at: T0 + MINUTE });
    h.store.refreshStatusline(SID);
    await h.store.refreshSessions();

    expect(h.store.get(SID)?.model).toBe('claude-opus-5-5');
    expect(h.store.get(SID)?.tokens).toMatchObject({ windowSize: 900_000, windowSource: 'statusline' });
    const said = errors.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('statusline'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(SID);
    expect(said[0]).toContain('"claude-sonnet-5-5"');
    expect(said[0]).toContain('"claude-opus-5-5"');
  });

  it('says nothing of the model before the transcript has been read: the model of a saved summary may be an old one', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const d = dirs();
    mkdirSync(join(d.dataDir, 'sessions'), { recursive: true });
    writeFileSync(join(d.dataDir, 'sessions', `${SID}.json`), JSON.stringify({ sessionId: SID, cwd: REPO_DIR, model: 'claude-haiku-4-5', startedAt: T0 - HOUR }));
    writeStatusline(d.dataDir, SID, { model: 'claude-opus-5-5' });
    const h = harness({ dirs: d, agents: [agent(SID)] });

    await h.store.refreshSessions();

    expect(h.store.get(SID)?.model).toBe('claude-haiku-4-5');
    expect(errors.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('statusline'))).toEqual([]);
  });

  it('does nothing for an id that cannot name a file of the statusline directory', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    const before = h.store.get(SID);

    for (const id of ['../escape', 'a.b', '', 'a/b', '.hidden']) expect(() => h.store.refreshStatusline(id), id).not.toThrow();

    expect(h.store.get(SID)).toBe(before);
    expect(h.store.list({ all: true })).toHaveLength(1);
  });

  it('reads the whole directory again on refreshStatuslines: new files, changed ones and removed ones', async () => {
    const d = dirs();
    const first = writeStatusline(d.dataDir, SID, { windowSize: 700_000 });
    writeStatusline(d.dataDir, OTHER, { windowSize: 300_000 });
    const h = harness({ dirs: d, agents: [agent(SID), agent(OTHER, { pid: 41002 }), agent(THIRD, { pid: 41003 })] });
    await h.store.refreshSessions();

    rmSync(first);
    writeStatusline(d.dataDir, OTHER, { windowSize: 500_000, at: T0 + MINUTE });
    writeStatusline(d.dataDir, THIRD, { windowSize: 250_000 });
    h.store.refreshStatuslines();

    expect(h.store.get(SID)?.tokens).toMatchObject({ windowSize: 200_000, windowSource: 'default' });   // no model read yet: the default
    expect(h.store.get(OTHER)?.tokens).toMatchObject({ windowSize: 500_000, windowSource: 'statusline' });
    expect(h.store.get(THIRD)?.tokens).toMatchObject({ windowSize: 250_000, windowSource: 'statusline' });
  });

  it('measures the subagents against the config window: the statusline reports the window of the session, not of its subagents', async () => {
    const d = dirs();
    writeStatusline(d.dataDir, SID, { windowSize: 400_000 });
    const h = harness({ dirs: d, agents: [agent(SID)] });
    const parent = transcriptPathFor(d.claudeHome, SID);
    writeFileSync(parent, jsonl(promptRow('go', T0), agentCallRow('toolu_A', T0 + 1000, 'u2'), agentResultRow('toolu_A', T0 + 2000, { status: 'async_launched', agentId: 'a1' })));
    const subagents = join(dirname(parent), SID, 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(subagents, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'researcher', description: 'Survey', toolUseId: 'toolu_A' }));
    writeFileSync(join(subagents, 'agent-a1.jsonl'), jsonl({ ...usageRow('claude-mystery-9', T0 + 3000), isSidechain: true, agentId: 'a1' }));
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);

    const session = h.store.get(SID);
    expect(session?.tokens).toMatchObject({ windowSize: 400_000, windowSource: 'statusline' });
    expect(session?.subagents[0]?.tokens).toEqual({ context: 1000, windowSize: 200_000, windowSource: 'default' });
  });

  it('saves a summary measured by the statusline as such, and reads it back so after a restart', async () => {
    const d = dirs();
    writeStatusline(d.dataDir, SID, { windowSize: 400_000 });
    const h = harness({ dirs: d, agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.store.flush();
    const saved = JSON.parse(readFileSync(join(d.dataDir, 'sessions', `${SID}.json`), 'utf8')) as SessionSummary;
    expect(saved.tokens).toEqual({ context: 0, windowSize: 400_000, windowSource: 'statusline' });
    h.store.close();

    const again = harness({ dirs: d, agents: [] });

    expect(again.store.get(SID)?.tokens).toEqual({ context: 0, windowSize: 400_000, windowSource: 'statusline' });
  });
});

describe('SessionStore: the retention sweep and the statusline files', () => {
  it('deletes the file of a session it does not track once the file is older than retainEndedHours, and keeps a younger one', async () => {
    const d = dirs();
    writeStatusline(d.dataDir, OTHER, { at: T0 - 24 * HOUR - 1 });
    writeStatusline(d.dataDir, THIRD, { at: T0 - 24 * HOUR });   // exactly that old is still kept, as a session that ended is
    const h = harness({ dirs: d, agents: [] });

    await h.store.refreshSessions();

    expect(statuslineFiles(d.dataDir)).toEqual([`${THIRD}.json`]);
  });

  it('keeps the file of a session it tracks, however old the file is', async () => {
    const d = dirs();
    writeStatusline(d.dataDir, SID, { windowSize: 400_000, at: T0 - 30 * DAY });
    const h = harness({ dirs: d, agents: [agent(SID)] });

    await h.store.refreshSessions();

    expect(statuslineFiles(d.dataDir)).toEqual([`${SID}.json`]);
    expect(h.store.get(SID)?.tokens).toMatchObject({ windowSize: 400_000, windowSource: 'statusline' });
  });

  it('deletes the file of a session that retention removes, in the same sweep, when the file is past retention too', async () => {
    const d = dirs();
    mkdirSync(join(d.dataDir, 'sessions'), { recursive: true });
    const ended = T0 - 25 * HOUR;
    writeFileSync(
      join(d.dataDir, 'sessions', `${SID}.json`),
      JSON.stringify({ sessionId: SID, cwd: REPO_DIR, state: 'done', startedAt: ended - HOUR, updatedAt: ended, endedAt: ended, endReason: 'prompt_input_exit' }),
    );
    writeStatusline(d.dataDir, SID, { at: ended });
    const h = harness({ dirs: d, agents: [] });
    const log = record(h.store);

    await h.store.refreshSessions();

    expect(log.removed).toEqual([SID]);
    expect(statuslineFiles(d.dataDir)).toEqual([]);
  });

  it('looks at the file again before it deletes it: one that was written since it was read is kept', async () => {
    const d = dirs();
    const file = writeStatusline(d.dataDir, OTHER, { at: T0 - 2 * DAY });
    const h = harness({ dirs: d, agents: [] });
    dateFile(file, T0 - MINUTE);   // written again, and the watcher has not said so yet

    await h.store.refreshSessions();
    await h.store.refreshSessions();

    expect(statuslineFiles(d.dataDir)).toEqual([`${OTHER}.json`]);
  });

  // hooks/taskmaster_statusline.py writes a temporary file and renames it over the session's: one that is killed between the two (a SIGTERM) leaves its
  // `.<session id>.<pid>.tmp` behind, and nothing else would ever take it away.
  it('deletes a temporary file of the wrapper that is more than a minute old, and keeps a newer one and the file of a live session', async () => {
    const d = dirs();
    writeStatusline(d.dataDir, SID, { at: T0 - 2 * DAY });
    const temporary = (name: string, at: number): void => {
      writeFileSync(join(d.dataDir, 'statusline', name), '{"session_id":');
      dateFile(join(d.dataDir, 'statusline', name), at);
    };
    temporary('.x.1.tmp', T0 - 5 * MINUTE);
    temporary(`.${SID}.81234.tmp`, T0 - 60_001);
    temporary(`.${SID}.81235.tmp`, T0 - 60_000);   // a minute old exactly: the wrapper may be about to rename it
    temporary('.y.2.tmp', T0 - 1000);
    const h = harness({ dirs: d, agents: [agent(SID)] });

    await h.store.refreshSessions();

    expect(statuslineFiles(d.dataDir)).toEqual([`.${SID}.81235.tmp`, '.y.2.tmp', `${SID}.json`].toSorted());
    expect(h.store.get(SID)?.tokens).toMatchObject({ windowSize: 1_000_000, windowSource: 'statusline' });
  });

  it('deletes an old file it could read nothing from, by the same rule', async () => {
    const d = dirs();
    const file = writeStatusline(d.dataDir, OTHER);
    writeFileSync(file, '{ not json');
    dateFile(file, T0 - 2 * DAY);
    const h = harness({ dirs: d, agents: [] });

    await h.store.refreshSessions();

    expect(statuslineFiles(d.dataDir)).toEqual([]);
  });
});
