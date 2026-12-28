import { join } from 'node:path';
import type { KbNote } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { KbScorecard, openedIn } from '../../src/kb/scorecard';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-scorecard-');
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 24, 12);
const A = '01M76C8GC4JME043FFQQG2JMWD';
const B = '01M70JEYR04HZZZZZZZZZZZZZZ';

function note(id: string, createdAt = NOW - 5 * DAY): KbNote {
  return {
    id, title: id, kind: 'gotcha', when: { repos: [], moment: null }, body: 'b', why: null, verify: null, tags: [], status: 'active',
    createdBy: { sessionId: null, repo: null, agentType: null, model: null }, createdAt, updatedAt: createdAt, lastConfirmedAt: createdAt, confirmations: [], history: [],
  };
}

function rig() {
  const ledger = new Ledger(join(tempDir(), 'ledger'));
  const card = new KbScorecard(ledger);
  const row = (event: string, sessionId: string, payload: Record<string, unknown>, at = NOW) => ledger.append({ event, sessionId, repo: null, agentId: null, agentType: null, cliVersion: null, payload, at });
  const surfaced = (sessionId: string, ids: string[], at = NOW) => row('kb.surfaced', sessionId, { note_ids: ids }, at);
  const get = (sessionId: string, command: string, at = NOW) => row('hook.PreToolUse', sessionId, { tool_name: 'Bash', tool_input: { command } }, at);
  return { ledger, card, row, surfaced, get };
}

describe('openedIn', () => {
  it('finds the ids of kb get through either script, and nothing else', () => {
    expect(openedIn(`node /x/server/bin/taskmaster.js kb get ${A}`)).toEqual([A]);
    expect(openedIn(`node workbus.js kb get "${A}" && node taskmaster.js kb get ${B}`)).toEqual([A, B]);
    expect(openedIn(`node taskmaster.js kb search ${A}`)).toEqual([]);
    expect(openedIn(`grep ${A} notes`)).toEqual([]);
    expect(openedIn(`node $T kb get ${A}`)).toEqual([A]);
    expect(openedIn(`T=/x/taskmaster.js; node $T kb get '${B}' | head`)).toEqual([B]);
    expect(openedIn(`node $T kb get ${A.toLowerCase()}`)).toEqual([]);
  });
});

describe('KbScorecard', () => {
  it('counts sessions that were shown a note, those that opened it, and the confirms', async () => {
    const r = rig();
    r.surfaced('s1', [A, B]);
    r.surfaced('s1', [A]);
    r.surfaced('s2', [A]);
    r.get('s1', `node taskmaster.js kb get ${A}`, NOW - 1000);
    r.get('s3', `node taskmaster.js kb get ${A}`, NOW - 500);
    r.row('kb.confirmed', 's1', { id: A, sessionId: 's1' });
    await r.card.load();

    expect(r.card.score(note(A), NOW)).toEqual({ id: A, shown: 2, opened: 1, confirmed: 1, lastOpenedAt: NOW - 500, flags: ['used'] });
    expect(r.card.score(note(B), NOW)).toMatchObject({ shown: 1, opened: 0, confirmed: 0, lastOpenedAt: null, flags: [] });
  });

  it('ignores a kb get that is not a Bash call', async () => {
    const r = rig();
    r.surfaced('s1', [A]);
    r.row('hook.PreToolUse', 's1', { tool_name: 'Read', tool_input: { command: `taskmaster.js kb get ${A}` } });
    await r.card.load();
    expect(r.card.score(note(A), NOW).opened).toBe(0);
  });

  it('flags noise: shown in 10 sessions or more and opened in under 5 percent', async () => {
    const r = rig();
    for (let i = 0; i < 10; i += 1) r.surfaced(`s${i}`, [A, B]);
    r.get('s0', `taskmaster.js kb get ${B}`);
    await r.card.load();
    expect(r.card.score(note(A), NOW).flags).toEqual(['noise']);
    expect(r.card.score(note(B), NOW).flags).toEqual(['used']);
  });

  it('flags a note quiet only when it is old and was neither shown nor opened for 60 days', async () => {
    const r = rig();
    r.surfaced('s1', [A], NOW - 70 * DAY);
    r.surfaced('s2', [B], NOW - 10 * DAY);
    await r.card.load();
    expect(r.card.score(note(A, NOW - 90 * DAY), NOW).flags).toEqual(['quiet']);
    expect(r.card.score(note(B, NOW - 90 * DAY), NOW).flags).toEqual([]);
    expect(r.card.score(note('01M00000000000000000000000', NOW - 20 * DAY), NOW).flags).toEqual([]);
  });

  it('keeps its counts current from rows observed after the load', async () => {
    const r = rig();
    await r.card.load();
    r.ledger.onAppend = (appended) => r.card.observe(appended);
    r.surfaced('s1', [A]);
    r.get('s1', `taskmaster.js kb get ${A}`);
    expect(r.card.score(note(A), NOW)).toMatchObject({ shown: 1, opened: 1 });
  });

  it('counts nothing until it is loaded, and reads rows appended before that from the ledger once', async () => {
    const r = rig();
    r.ledger.onAppend = (appended) => r.card.observe(appended);
    r.row('kb.confirmed', 's1', { id: A });
    expect(r.card.score(note(A), NOW).confirmed).toBe(0);
    await r.card.load();
    await r.card.load();
    expect(r.card.score(note(A), NOW).confirmed).toBe(1);
  });

  it('does not count a row appended during the load twice, and yields to the event loop between chunks', async () => {
    const r = rig();
    const card = new KbScorecard(r.ledger, 1);
    r.ledger.onAppend = (appended) => card.observe(appended);
    for (let i = 0; i < 3; i += 1) r.row('kb.confirmed', 's1', { id: A });
    let ticked = false;
    const loading = card.load();
    setImmediate(() => { ticked = true; });
    r.row('kb.confirmed', 's1', { id: A });
    await loading;
    expect(ticked).toBe(true);
    expect(card.score(note(A), NOW).confirmed).toBe(4);
  });
});
