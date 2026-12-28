import { describe, expect, it } from 'vitest';
// Inline `type` specifiers (not `import type`) keep this import alive at runtime under
// verbatimModuleSyntax, so vitest fails fast if types.ts goes missing.
import { NOTIFICATION_DEFAULTS, type NotificationKind, type SessionState, type SessionSummary, type TokenUsage, type TranscriptPage, type TranscriptRow, type WaitingFor } from '../src/types';

// The compile-time check is the real test: `npm run typecheck` fails if the literal
// below and the SessionSummary interface drift apart. The runtime assertion only
// keeps vitest honest.
const SESSION_STATES: readonly SessionState[] = ['done', 'waiting', 'working', 'stale', 'idle'];
const WAITING_FOR: readonly WaitingFor[] = ['permission', 'question', 'reply'];

describe('SessionSummary', () => {
  it('carries a state that is one of the five SessionState values', () => {
    const session: SessionSummary = {
      sessionId: '8f1c2d3e-5a4b-4c6d-9e7f-0a1b2c3d4e5f',
      pid: 4242,
      alive: true,
      agentsId: 'a1b2c3d4',
      name: 'nightly-refactor',
      title: 'Refactor the ledger reader',
      cwd: '/Users/meet/workspace/meet-taskmaster',
      repo: 'meet-taskmaster',
      kind: 'background',
      state: 'working',
      staleAged: false,
      startedAt: 1_761_130_000_000,
      updatedAt: 1_761_130_060_000,
      activity: 'Running Bash: npm test',
      model: 'claude-sonnet-5-5',
      effort: null,
      tokens: { context: 51_234, windowSize: 1_000_000, windowSource: 'model' },
      subagents: [
        {
          toolUseId: 'toolu_01ABC',
          agentId: null,
          type: 'general-purpose',
          description: 'Survey the transcript row shapes',
          model: null,
          effort: null,
          tokens: null,
          status: 'running',
          activity: null,
          startedAt: 1_761_130_010_000,
          finishedAt: null,
          transcriptPath: null,
          transcriptBytes: null,   // no transcript of its own to read yet
        },
        {
          // A subagent whose own transcript has been read: exact model id, effort, and the window it is measured against.
          toolUseId: 'toolu_01DEF',
          agentId: 'a5c2e91f7b3d40a68',
          type: 'researcher',
          description: 'Survey hydrate retry behaviour',
          model: 'claude-future-9',
          effort: 'xhigh',
          tokens: { context: 18_652, windowSize: 200_000, windowSource: 'default' },
          status: 'done',
          activity: null,
          startedAt: 1_761_130_020_000,
          finishedAt: 1_761_130_050_000,
          transcriptPath: '/Users/meet/.claude/projects/-x/s/subagents/agent-a5c2e91f7b3d40a68.jsonl',
          transcriptBytes: 20_480,   // how much of it the server has read
        },
      ],
      pendingDecision: false,
      waitingFor: null,
      askLine: null,
      ticket: null,
      lastApiError: null,
      transcriptPath: null,
      transcriptBytes: 0,
      endedAt: null,
      endReason: null,
      job: { id: 'job-1', state: 'running', detail: 'step 2 of 5', result: null },
    };

    expect(SESSION_STATES).toContain(session.state);
  });

  it('says what a waiting session waits for, and for a reply the line that asks', () => {
    const waitingFor: Pick<SessionSummary, 'state' | 'waitingFor' | 'askLine'>[] = [
      { state: 'waiting', waitingFor: 'permission', askLine: null },
      { state: 'waiting', waitingFor: 'question', askLine: null },
      { state: 'waiting', waitingFor: 'reply', askLine: 'Which one do you want me to ship first?' },
      { state: 'waiting', waitingFor: null, askLine: null },   // the agents list says it waits, and not for what
      { state: 'idle', waitingFor: null, askLine: null },
    ];

    expect(waitingFor.flatMap((summary) => (summary.waitingFor === null ? [] : [summary.waitingFor]))).toEqual(WAITING_FOR);
  });
});

describe('TokenUsage', () => {
  it('says where the window size came from: the statusline of the session, the config entry of its model, or the config default', () => {
    const sources: TokenUsage['windowSource'][] = ['statusline', 'model', 'default'];
    const usage: TokenUsage[] = [
      { context: 132_400, windowSize: 1_000_000, windowSource: 'statusline' },   // what Claude Code gave the statusLine command (ruling R54)
      { context: 132_400, windowSize: 1_000_000, windowSource: 'model' },
      { context: 132_400, windowSize: 200_000, windowSource: 'default' },
    ];

    expect(usage.map((tokens) => tokens.windowSource)).toEqual(sources);
  });
});

describe('TranscriptPage', () => {
  it('holds rows of the four roles, a tool call and a tool result, and a cursor that is a byte offset or null', () => {
    const rows: TranscriptRow[] = [
      { at: 1_761_130_000_000, role: 'user', text: 'Why do hydrate tasks keep failing?', uuid: '3ca9b21a-99d6-4418-90df-5ee0d715eee3' },
      { at: 1_761_130_004_000, role: 'assistant', text: "I'll start by listing the orchestrator sources.", uuid: null },
      {
        at: 1_761_130_007_000,
        role: 'tool',
        text: '{\n  "command": "ls src/orchestrator"\n}',
        tool: { name: 'Bash', summary: 'List orchestrator sources', id: 'toolu_01Bk4TnQw8LzRx2YpVd6MfCe' },
        uuid: '7dd53740-588a-4682-879c-fb389e228cc6',
      },
      {
        at: 1_761_130_008_000,
        role: 'tool',
        text: 'hydrate.ts\nretry.ts\nstatus.ts',
        result: { forToolUseId: 'toolu_01Bk4TnQw8LzRx2YpVd6MfCe', summary: 'hydrate.ts\nretry.ts\nstatus.ts', isError: false },
        uuid: '0ecf0e08-4697-472a-a798-2546e8c33e78',
      },
      { at: 0, role: 'meta', text: 'Context compacted', uuid: null },
    ];
    const page: TranscriptPage = { rows, nextBefore: 4_096 };
    const first: TranscriptPage = { rows: [], nextBefore: null };

    expect(page.rows.map((row) => row.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'meta']);
    expect(first.nextBefore).toBeNull();
  });
});

describe('NOTIFICATION_DEFAULTS', () => {
  it('has the fourteen notification kinds, with only kbWritten and stale off', () => {
    const expected: Record<NotificationKind, boolean> = {
      proposal: true, waiting: true, backgroundDone: true, processGone: true,
      injectionOverCap: true, usageLimit: true, kbWritten: false, stale: false,
      decision: true, finished: true, dispatchFallback: true, dispatchFailed: true, dispatchBranchDrift: true, gate: true,
    };

    expect(NOTIFICATION_DEFAULTS).toEqual(expected);
  });

  it('turns decision and finished on', () => {
    expect(NOTIFICATION_DEFAULTS.decision).toBe(true);
    expect(NOTIFICATION_DEFAULTS.finished).toBe(true);
  });
});

describe('dispatch notifications', () => {
  it('are on by default', () => {
    expect(NOTIFICATION_DEFAULTS.dispatchFallback).toBe(true);
    expect(NOTIFICATION_DEFAULTS.dispatchFailed).toBe(true);
    expect(NOTIFICATION_DEFAULTS.dispatchBranchDrift).toBe(true);
  });
});
