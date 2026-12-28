import type { DispatchRun, SessionSummary } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { classifyFailure, readyForReply, turnOver } from '../../src/dispatch/router';

const run: DispatchRun = { n: 1, engine: 'claude', startedAt: 1000, endedAt: null, sessionId: 's1', agentsId: 'a1', chatId: null, pid: null, logFile: null, outcome: null, reason: null };
const summary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId: 's1', state: 'working', waitingFor: null, lastApiError: null, job: null, tokens: { context: 5000 }, ...over,
} as SessionSummary);
const base = { run, first: true, now: 2000, earlyFailureMs: 120_000 };
const LIMIT = "You've hit your session limit · resets 9:10pm (Asia/Calcutta)";

describe('turnOver', () => {
  it('is true for idle, done and stale, unless a dialog is pending', () => {
    expect(turnOver(summary({ state: 'idle' }))).toBe(true);
    expect(turnOver(summary({ state: 'done' }))).toBe(true);
    expect(turnOver(summary({ state: 'stale' }))).toBe(true);
    expect(turnOver(summary({ state: 'working' }))).toBe(false);
    expect(turnOver(summary({ state: 'waiting', waitingFor: 'reply' }))).toBe(false);
    expect(turnOver(summary({ state: 'idle', waitingFor: 'permission' }))).toBe(false);
    expect(turnOver(summary({ state: 'idle', waitingFor: 'question' }))).toBe(false);
  });
});

describe('readyForReply', () => {
  it('counts a session waiting for a reply as ready', () => {
    expect(readyForReply(summary({ state: 'waiting', waitingFor: 'reply', askLine: 'Which one?' }))).toBe(true);
    expect(readyForReply(summary({ state: 'idle' }))).toBe(true);
  });

  it('is not ready without a question, with a dialog, or while working', () => {
    expect(readyForReply(summary({ state: 'waiting', waitingFor: null, askLine: null }))).toBe(false);
    expect(readyForReply(summary({ state: 'waiting', waitingFor: null, askLine: 'Which one?' }))).toBe(false);
    expect(readyForReply(summary({ state: 'waiting', waitingFor: 'permission', askLine: 'Which one?' }))).toBe(false);
    expect(readyForReply(summary({ state: 'waiting', waitingFor: 'question', askLine: 'Which one?' }))).toBe(false);
    expect(readyForReply(summary({ state: 'working', askLine: 'Which one?' }))).toBe(false);
  });
});

describe('classifyFailure', () => {
  it('usageLimit when the error is at or after the run start', () => {
    const s = summary({ lastApiError: { at: 1000, text: LIMIT } });
    expect(classifyFailure({ ...base, summary: s })).toEqual({ reason: 'usageLimit', evidence: LIMIT });
  });

  it('an error older than the run is ignored', () => {
    expect(classifyFailure({ ...base, summary: summary({ state: 'idle', lastApiError: { at: 999, text: LIMIT } }) })).toBeNull();
  });

  it('an overloaded error never counts, whatever the session state', () => {
    for (const text of ['API Error: 529 Overloaded. This is a server-side issue', 'API Error: 529 overloaded_error', 'API Error: 503 upstream']) {
      const err = { at: 1500, text };
      for (const state of ['working', 'idle', 'done', 'stale'] as const) {
        expect(classifyFailure({ ...base, summary: summary({ state, lastApiError: err }) })).toBeNull();
      }
    }
  });

  it('a first run that failed on an overloaded error is not an early failure', () => {
    const job = { id: 'j', state: 'failed', detail: 'failed', result: null };
    const err = { at: 1100, text: 'API Error: 529 Overloaded.' };
    const s = summary({ state: 'done', job, tokens: { context: 0 } as SessionSummary['tokens'], lastApiError: err });
    expect(classifyFailure({ ...base, summary: s })).toBeNull();
  });

  it('an error older than the last turn is ignored', () => {
    const s = summary({ lastApiError: { at: 1500, text: LIMIT } });
    expect(classifyFailure({ ...base, run: { ...run, turnAt: 1501 }, summary: s })).toBeNull();
    expect(classifyFailure({ ...base, run: { ...run, turnAt: 1500 }, summary: s })?.reason).toBe('usageLimit');
  });

  it('an error that is neither is null', () => {
    expect(classifyFailure({ ...base, summary: summary({ state: 'idle', lastApiError: { at: 1500, text: 'Invalid request 400' } }) })).toBeNull();
  });

  it('earlyFailure: no session after the window, first run only', () => {
    const late = { ...base, now: 1000 + 120_000, summary: undefined };
    expect(classifyFailure(late)).toEqual({ reason: 'earlyFailure', evidence: 'no session after 120 s' });
    expect(classifyFailure({ ...late, now: 1000 + 119_999 })).toBeNull();
    expect(classifyFailure({ ...late, first: false })).toBeNull();
  });

  it('earlyFailure: a failed job with zero context', () => {
    const job = { id: 'j', state: 'failed', detail: 'bad model', result: null };
    const err = { at: 1100, text: 'There is an issue with the selected model' };
    const s = summary({ state: 'working', job, tokens: { context: 0 } as SessionSummary['tokens'], lastApiError: err });
    expect(classifyFailure({ ...base, summary: s })).toEqual({ reason: 'earlyFailure', evidence: err.text });
    expect(classifyFailure({ ...base, first: false, summary: s })).toBeNull();
    expect(classifyFailure({ ...base, summary: { ...s, tokens: { context: 10 } as SessionSummary['tokens'] } })).toBeNull();
  });
});
