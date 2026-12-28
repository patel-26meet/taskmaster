import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NOTIFICATION_DEFAULTS, type SessionSummary, type SubagentSummary } from '@taskmaster/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../src/config';
import { loadConfig, resolveConfigPath } from '../../src/config';
import type { AgentsEntry } from '../../src/sources/agents';
import { deriveStatus, isStaleAged } from '../../src/store/derive';
import type { DeriveInput } from '../../src/store/sessions';
import { deriveState } from '../../src/store/sessions';
import { windowFor } from '../../src/store/summary';
import type { EventLog, Harness } from '../helpers/sessions';
import { DAY, HOUR, MINUTE, REPO_DIR, SID, T0, WORKSPACE, agent, agentCallRow, agentResultRow, harness, hook, iso, jsonl, promptRow, record, tempDir, transcriptPathFor } from '../helpers/sessions';

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures and helpers. Every store runs over a temp claudeHome and a temp dataDir (never the real ~/.claude, never the
// repo's data/), with the clock, the pid check and the agents list injected. The helpers that the other store test files share
// (the harness, the clock, the row builders, `hook`) are in helpers/sessions.ts.
// ---------------------------------------------------------------------------------------------------------------------

const OTHER = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';

// The Task 4 fixture: 12 complete rows (one prompt, one Agent call whose result is in the file, one unanswered
// AskUserQuestion) and a half-written 13th.
const fixturePath = fileURLToPath(new URL('../fixtures/transcript-small.jsonl', import.meta.url));
// The repo's own config file (read, never written): the file Meet edits and the store is run with.
const repoConfigPath = resolveConfigPath(fileURLToPath(new URL('../../..', import.meta.url)));
const FIXTURE_PROMPT = 'Why do hydrate tasks keep failing? Look at the orchestrator and tell me what to build.';
const FIXTURE_AGENT_PROMPT =
  'Read the background-job-runner hydrate_task code and report how transient errors are retried. Cite file paths and line numbers.';
const FIXTURE_AGENT_CALL = 'toolu_01Hn7VcZq3XsWm9DaRt5JyUe';
const FIXTURE_AGENT_ID = 'a5c2e91f7b3d40a68';

/** A finished `claude --bg` worker that lingers: the agents list says state done, status idle, and gives a live pid. */
function lingeringWorker(over: Partial<AgentsEntry> = {}): AgentsEntry {
  return agent(SID, { id: 'ee725238', kind: 'background', state: 'done', status: 'idle', pid: 41001, startedAt: T0 - 2 * HOUR, ...over });
}

function writeRegistry(claudeHome: string, over: Record<string, unknown> & { sessionId: string }): void {
  const entry = {
    pid: 41001,
    cwd: REPO_DIR,
    startedAt: T0 - HOUR,
    updatedAt: T0 - 5 * MINUTE,
    kind: 'interactive',
    name: 'reg-name',
    status: 'idle',
    version: '2.1.308',
    ...over,
  };
  const dir = join(claudeHome, 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${String(entry.pid)}.json`), JSON.stringify(entry));
}

/** A complete SessionSummary, as the store itself would write it to data/sessions/. */
function savedSummary(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    pid: 41001,
    alive: true,
    agentsId: null,
    name: 'saved-name',
    title: 'Saved title',
    cwd: REPO_DIR,
    repo: 'Backend/storefront-server',
    kind: 'interactive',
    state: 'idle',
    staleAged: false,
    startedAt: T0 - 3 * HOUR,
    updatedAt: T0 - 2 * HOUR,
    activity: 'Editing /repo/a.ts',
    model: 'claude-opus-5-5',
    effort: 'high',
    tokens: { context: 51_000, windowSize: 1_000_000, windowSource: 'model' },
    subagents: [],
    pendingDecision: false,
    waitingFor: null,
    askLine: null,
    ticket: null,
    lastApiError: null,
    transcriptPath: null,
    transcriptBytes: 0,
    endedAt: null,
    endReason: null,
    job: null,
    ...over,
  };
}

function writeSaved(dataDir: string, summary: SessionSummary): void {
  const dir = join(dataDir, 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${summary.sessionId}.json`), JSON.stringify(summary));
}

function placeFixture(claudeHome: string, sessionId = SID): string {
  const path = transcriptPathFor(claudeHome, sessionId);
  copyFileSync(fixturePath, path);
  return path;
}

/** <claudeHome>/projects/-y/<name>: a path a hook may report for a transcript, as Claude Code would. The directory is made, the file is not. */
function projectPath(claudeHome: string, ...name: string[]): string {
  const path = join(claudeHome, 'projects', '-y', ...name);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

// Transcript rows that only this file uses (the shared ones are in helpers/sessions.ts). Only the fields the store's sources read are set.
const subagentAssistantRow = (model: string, usage: Record<string, unknown> | undefined, at: number, extra: Record<string, unknown> = {}): object => ({
  type: 'assistant',
  isSidechain: true,
  agentId: 'a1',
  timestamp: iso(at),
  message: { id: `msg_${String(at)}`, model, role: 'assistant', content: [{ type: 'text', text: 'Reading the retry code' }], ...(usage ? { usage } : {}) },
  ...extra,
});

// ---------------------------------------------------------------------------------------------------------------------
// deriveState: precedence done > waiting > working > stale > idle
// ---------------------------------------------------------------------------------------------------------------------

describe('deriveState', () => {
  const NOW = T0;
  const BASE: DeriveInput = {
    ended: false,
    present: true,
    agentsStatus: null,
    agentsState: null,
    waitingFor: null,
    registryStatus: null,
    alive: true,
    updatedAt: NOW,
    now: NOW,
    staleAfterMs: 7 * DAY,
    staleSkipsWeekends: false,
    pendingDecision: false,
    pendingQuestion: false,
    askedForReply: false,
  };
  const derive = (over: Partial<DeriveInput> = {}) => deriveState({ ...BASE, ...over });
  const status = (over: Partial<DeriveInput> = {}) => deriveStatus({ ...BASE, ...over });

  it('is idle when nothing says otherwise', () => {
    expect(derive()).toBe('idle');
    expect(derive({ agentsStatus: 'idle' })).toBe('idle');
  });

  describe('done', () => {
    it('is done once a SessionEnd was seen, even if the agents list still says busy', () => {
      expect(derive({ ended: true })).toBe('done');
      expect(derive({ ended: true, agentsStatus: 'busy' })).toBe('done');
    });

    it.each(['done', 'failed', 'stopped'])('is done when the agents list state is %s, even if it is busy', (agentsState) => {
      expect(derive({ agentsState })).toBe('done');
      expect(derive({ agentsState, agentsStatus: 'busy' })).toBe('done');
    });

    it('is not done for the other agents list states', () => {
      expect(derive({ agentsState: 'working', agentsStatus: 'busy' })).toBe('working');
      expect(derive({ agentsState: 'blocked' })).toBe('waiting');
      expect(derive({ agentsState: 'something-new' })).toBe('idle');
    });

    it('is done when the session is not present, though no end was seen', () => {
      expect(derive({ present: false })).toBe('done');
      expect(derive({ present: false, agentsStatus: 'busy', alive: true })).toBe('done');
    });
  });

  describe('waiting', () => {
    it('is waiting when the agents list has a waitingFor, even if it is busy', () => {
      expect(derive({ waitingFor: 'permission prompt' })).toBe('waiting');
      expect(derive({ waitingFor: 'input needed', agentsStatus: 'busy' })).toBe('waiting');
    });

    it('is waiting when the agents list status is waiting', () => {
      expect(derive({ agentsStatus: 'waiting' })).toBe('waiting');
    });

    it('is waiting on a pending decision, even if it is busy', () => {
      expect(derive({ pendingDecision: true })).toBe('waiting');
      expect(derive({ pendingDecision: true, agentsStatus: 'busy' })).toBe('waiting');
    });

    it('is waiting when it is alive and idle with an unanswered question in the transcript', () => {
      expect(derive({ pendingQuestion: true, agentsStatus: 'idle' })).toBe('waiting');
      expect(derive({ pendingQuestion: true, agentsStatus: 'busy' })).toBe('waiting');
    });

    it('does not wait on a question for a process that is gone', () => {
      expect(derive({ pendingQuestion: true, alive: false })).toBe('idle');
    });

    // The agents list is the authority for a background session: it knows when its worker is blocked, and it goes on knowing
    // when the process that was running it has exited.
    it.each([true, false])('is waiting when the agents list state is blocked, whether or not the process is alive (alive: %s)', (alive) => {
      expect(derive({ agentsState: 'blocked', alive })).toBe('waiting');
      expect(derive({ agentsState: 'blocked', alive, agentsStatus: 'idle' })).toBe('waiting');
      expect(derive({ agentsState: 'blocked', alive, agentsStatus: 'busy' })).toBe('waiting');
    });
  });

  describe('working', () => {
    it('is working when the agents list says busy and the process is alive', () => {
      expect(derive({ agentsStatus: 'busy' })).toBe('working');
    });

    it('takes the registry status when the agents list has none', () => {
      expect(derive({ agentsStatus: null, registryStatus: 'busy' })).toBe('working');
    });

    it('lets the agents list status win over the registry status', () => {
      expect(derive({ agentsStatus: 'idle', registryStatus: 'busy' })).toBe('idle');
      expect(derive({ agentsStatus: 'busy', registryStatus: 'idle' })).toBe('working');
    });

    it('is not working for a busy status on a process that is not alive', () => {
      expect(derive({ agentsStatus: 'busy', alive: false })).toBe('idle');
      expect(derive({ registryStatus: 'busy', alive: false })).toBe('idle');
    });

    it.each([true, false])('is working when the agents list state is working, whether or not the process is alive (alive: %s)', (alive) => {
      expect(derive({ agentsState: 'working', alive })).toBe('working');
      expect(derive({ agentsState: 'working', alive, agentsStatus: 'idle' })).toBe('working');
      expect(derive({ agentsState: 'working', alive, agentsStatus: null, registryStatus: 'idle' })).toBe('working');
    });
  });

  describe('stale', () => {
    const eightDaysAgo = NOW - 8 * DAY;

    it('is stale when it is alive and idle and last updated more than staleAfterDays ago', () => {
      expect(derive({ updatedAt: eightDaysAgo })).toBe('stale');
      expect(derive({ updatedAt: eightDaysAgo, agentsStatus: 'idle', registryStatus: 'idle' })).toBe('stale');
    });

    it('is idle at exactly the limit and stale one millisecond past it', () => {
      expect(derive({ updatedAt: NOW - 7 * DAY })).toBe('idle');
      expect(derive({ updatedAt: NOW - 7 * DAY - 1 })).toBe('stale');
    });

    it('skips Saturday and Sunday when staleSkipsWeekends is on, and counts them when it is off', () => {
      const friday = new Date(2026, 10, 6, 18).getTime();
      const wednesday = new Date(2026, 10, 11, 18).getTime();
      const weekends = { ...BASE, updatedAt: friday, staleAfterMs: 3 * DAY, staleSkipsWeekends: true };
      expect(isStaleAged({ ...weekends, now: wednesday })).toBe(false);
      expect(isStaleAged({ ...weekends, now: wednesday + 1 })).toBe(true);
      expect(isStaleAged({ ...weekends, staleSkipsWeekends: false, now: wednesday })).toBe(true);
    });

    it('needs a live process: a dead one that is still listed is idle, not stale', () => {
      expect(derive({ updatedAt: eightDaysAgo, alive: false })).toBe('idle');
    });

    // `staleAged` says the same of the process whatever the state is: a session parked on a question that long is waiting, and as old.
    it('is what isStaleAged says of an idle process, which says it of a waiting one too, and of none that is done, busy, dead or younger', () => {
      expect(isStaleAged({ ...BASE, updatedAt: eightDaysAgo })).toBe(true);
      expect(isStaleAged({ ...BASE, updatedAt: eightDaysAgo, askedForReply: true })).toBe(true);
      expect(isStaleAged({ ...BASE, updatedAt: eightDaysAgo, pendingQuestion: true })).toBe(true);
      expect(isStaleAged({ ...BASE, updatedAt: eightDaysAgo, pendingDecision: true, agentsStatus: 'waiting', waitingFor: 'permission prompt' })).toBe(true);
      expect(isStaleAged({ ...BASE, updatedAt: NOW - 7 * DAY })).toBe(false);
      expect(isStaleAged({ ...BASE, updatedAt: NOW - 7 * DAY - 1 })).toBe(true);
      for (const over of [{ ended: true }, { present: false }, { agentsState: 'done' }, { agentsState: 'working' }, { agentsStatus: 'busy' }, { registryStatus: 'busy' }, { alive: false }]) {
        expect(isStaleAged({ ...BASE, updatedAt: eightDaysAgo, ...over }), JSON.stringify(over)).toBe(false);
      }
    });
  });

  describe('precedence', () => {
    const old = NOW - 30 * DAY;

    it('done beats waiting', () => {
      expect(derive({ ended: true, pendingDecision: true, waitingFor: 'permission prompt', pendingQuestion: true })).toBe('done');
      expect(derive({ agentsState: 'failed', pendingDecision: true })).toBe('done');
      expect(derive({ present: false, pendingDecision: true })).toBe('done');
    });

    it('waiting beats working', () => {
      expect(derive({ pendingDecision: true, agentsStatus: 'busy' })).toBe('waiting');
      expect(derive({ waitingFor: 'dialog open', registryStatus: 'busy' })).toBe('waiting');
    });

    it('working beats stale', () => {
      expect(derive({ agentsStatus: 'busy', updatedAt: old })).toBe('working');
    });

    it('waiting beats stale', () => {
      expect(derive({ pendingDecision: true, updatedAt: old })).toBe('waiting');
    });

    it('the agents list state working is working, and beats stale', () => {
      expect(derive({ agentsState: 'working', updatedAt: old })).toBe('working');
    });

    it('done beats the agents list states blocked and working', () => {
      for (const agentsState of ['blocked', 'working']) {
        expect(derive({ agentsState, ended: true })).toBe('done');
        expect(derive({ agentsState, present: false })).toBe('done');
      }
    });

    it('waiting beats working: a blocked list state, a pending decision or a waitingFor over a working one', () => {
      expect(derive({ agentsState: 'blocked', agentsStatus: 'busy' })).toBe('waiting');
      expect(derive({ agentsState: 'working', pendingDecision: true })).toBe('waiting');
      expect(derive({ agentsState: 'working', waitingFor: 'permission prompt' })).toBe('waiting');
      expect(derive({ agentsState: 'working', agentsStatus: 'waiting' })).toBe('waiting');
      expect(derive({ agentsState: 'working', pendingQuestion: true })).toBe('waiting');
    });
  });

  // An otherwise idle session whose last turn ended by asking the human something (ruling R53): store/ask.ts reads the final paragraph of the
  // transcript's last row, buildSummary passes the verdict in as `askedForReply`.
  describe('awaiting a reply', () => {
    const ASKED = { askedForReply: true };

    it('is waiting, for a reply, when the last turn asked, the process is alive and nothing else is going on', () => {
      expect(derive(ASKED)).toBe('waiting');
      expect(status(ASKED)).toEqual({ state: 'waiting', waitingFor: 'reply' });
      expect(status({ ...ASKED, agentsStatus: 'idle', registryStatus: 'idle' })).toEqual({ state: 'waiting', waitingFor: 'reply' });
    });

    it('is idle, waiting for nothing, when the last turn did not ask', () => {
      expect(status()).toEqual({ state: 'idle', waitingFor: null });
    });

    it('needs the process to be alive', () => {
      expect(status({ ...ASKED, alive: false })).toEqual({ state: 'idle', waitingFor: null });
    });

    it('waits however long ago it asked: it beats stale', () => {
      expect(status({ ...ASKED, updatedAt: NOW - 30 * DAY })).toEqual({ state: 'waiting', waitingFor: 'reply' });
      expect(status({ updatedAt: NOW - 30 * DAY })).toEqual({ state: 'stale', waitingFor: null });
    });

    // It is for a session that is otherwise idle: a turn that is running has text rows in it too (the model writes one, and the tool call it
    // goes on with some seconds later), and the board must not call that a question to the human.
    it.each([
      ['the agents list state is working', { agentsState: 'working' }],
      ['the agents list state is working and the process is gone', { agentsState: 'working', alive: false }],
      ['the agents list status is busy', { agentsStatus: 'busy' }],
      ['the registry status is busy and the list says nothing', { registryStatus: 'busy' }],
    ])('is working, not waiting, when %s', (_label, over: Partial<DeriveInput>) => {
      expect(status({ ...ASKED, ...over })).toEqual({ state: 'working', waitingFor: null });
    });

    it('goes by the agents list status before the registry status, as working does', () => {
      expect(status({ ...ASKED, agentsStatus: 'idle', registryStatus: 'busy' })).toEqual({ state: 'waiting', waitingFor: 'reply' });
      expect(status({ ...ASKED, agentsStatus: 'busy', registryStatus: 'idle' })).toEqual({ state: 'working', waitingFor: null });
    });

    it('is done when the session is done, and says nothing is waited for', () => {
      expect(status({ ...ASKED, ended: true })).toEqual({ state: 'done', waitingFor: null });
      expect(status({ ...ASKED, present: false })).toEqual({ state: 'done', waitingFor: null });
      expect(status({ ...ASKED, agentsState: 'stopped' })).toEqual({ state: 'done', waitingFor: null });
    });

    it.each([
      ['a pending permission request', { pendingDecision: true }, 'permission'],
      ['a pending question in the transcript', { pendingQuestion: true }, 'question'],
      ['a pending question and a pending permission request together', { pendingQuestion: true, pendingDecision: true }, 'question'],
      ['the agents list waitingFor "permission prompt"', { waitingFor: 'permission prompt' }, 'permission'],
      ['the agents list waitingFor "input needed"', { waitingFor: 'input needed' }, null],
      ['the agents list status waiting, with no cause named', { agentsStatus: 'waiting' }, 'reply'],
      ['the agents list state blocked, with no cause named', { agentsState: 'blocked' }, 'reply'],
    ] as const)('yields to %s', (_label, over: Partial<DeriveInput>, waitingFor) => {
      expect(status({ ...ASKED, ...over })).toEqual({ state: 'waiting', waitingFor });
    });

    it('is beaten by blocked even when the list also says busy or working', () => {
      expect(status({ ...ASKED, agentsState: 'blocked', agentsStatus: 'busy' })).toEqual({ state: 'waiting', waitingFor: null });
    });
  });

  // What a waiting session waits for, by what says so: hooks and the transcript first, then the agents list, then the reply rule.
  describe('what it waits for', () => {
    it('is a permission when a permission request is pending, and a question when the transcript has one open', () => {
      expect(status({ pendingDecision: true })).toEqual({ state: 'waiting', waitingFor: 'permission' });
      expect(status({ pendingQuestion: true })).toEqual({ state: 'waiting', waitingFor: 'question' });
    });

    it('is a question, not a permission, when both are there: an AskUserQuestion call raises a permission request of its own', () => {
      expect(status({ pendingQuestion: true, pendingDecision: true }).waitingFor).toBe('question');
    });

    it('is a question only for a process that is alive, as it always was', () => {
      expect(status({ pendingQuestion: true, alive: false })).toEqual({ state: 'idle', waitingFor: null });
      expect(status({ pendingQuestion: true, pendingDecision: true, alive: false })).toEqual({ state: 'waiting', waitingFor: 'permission' });
    });

    it('is a permission when the agents list names a permission prompt, whatever its capitals, and unknown otherwise', () => {
      expect(status({ waitingFor: 'Permission prompt' }).waitingFor).toBe('permission');
      expect(status({ agentsStatus: 'waiting', waitingFor: 'permission prompt' }).waitingFor).toBe('permission');
      expect(status({ agentsStatus: 'waiting', waitingFor: 'dialog open' }).waitingFor).toBeNull();
      expect(status({ agentsStatus: 'waiting' }).waitingFor).toBeNull();
      expect(status({ agentsStatus: 'waiting', closedWithText: true }).waitingFor).toBe('reply');
    });

    it('is nothing when the session is not waiting', () => {
      for (const over of [{}, { agentsStatus: 'busy' }, { agentsState: 'working' }, { ended: true, pendingDecision: true }, { updatedAt: NOW - 30 * DAY }]) {
        expect(status(over).waitingFor, JSON.stringify(over)).toBeNull();
      }
    });

    it('gives the state deriveState gives', () => {
      for (const over of [{}, { pendingDecision: true }, { pendingQuestion: true }, { askedForReply: true }, { agentsState: 'blocked' }, { agentsStatus: 'busy' }, { present: false }]) {
        expect(status(over).state, JSON.stringify(over)).toBe(derive(over));
      }
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The store: sources, presence, state
// ---------------------------------------------------------------------------------------------------------------------

describe('SessionStore: merging the sources', () => {
  it('builds the summary of a session in the agents list', async () => {
    const h = harness({
      agents: [agent(SID, { id: 'b7d91e60', name: 'Fix flaky login test', kind: 'background', state: 'working', status: 'busy', pid: 41002, startedAt: T0 - 2 * HOUR })],
    });

    await h.store.refreshSessions();

    expect(h.store.get(SID)).toEqual({
      sessionId: SID,
      pid: 41002,
      alive: true,
      agentsId: 'b7d91e60',
      name: 'Fix flaky login test',
      title: null,
      cwd: REPO_DIR,
      repo: 'Backend/storefront-server',
      kind: 'background',
      state: 'working',
      staleAged: false,
      startedAt: T0 - 2 * HOUR,
      updatedAt: T0 - 2 * HOUR,
      activity: '',
      model: null,
      effort: null,
      tokens: { context: 0, windowSize: 200_000, windowSource: 'default' },
      subagents: [],
      pendingDecision: false,
      waitingFor: null,
      askLine: null,
      ticket: null,
      lastApiError: null,
      transcriptPath: null,
      transcriptBytes: 0,
      endedAt: null,
      endReason: null,
      job: null,
    });
  });

  it('maps the agents list status and waitingFor onto the state', async () => {
    const h = harness({
      agents: [
        agent('s-idle', { pid: 1, status: 'idle' }),
        agent('s-busy', { pid: 2, status: 'busy' }),
        agent('s-wait', { pid: 3, status: 'waiting', waitingFor: 'permission prompt' }),
        agent('s-old', { pid: 4, status: 'idle', startedAt: T0 - 8 * DAY }),
        agent('s-dead-busy', { pid: 5, status: 'busy' }),
      ],
      alive: [1, 2, 3, 4],
    });

    await h.store.refreshSessions();

    const states = Object.fromEntries(h.store.list().map((summary) => [summary.sessionId, summary.state]));
    expect(states).toEqual({ 's-idle': 'idle', 's-busy': 'working', 's-wait': 'waiting', 's-old': 'stale', 's-dead-busy': 'idle' });
  });

  describe('a background session the agents list calls working or blocked', () => {
    // The list is the authority for a background session, and it goes on speaking for it when the process that ran it has exited.
    it.each([true, false])('is working while the list state is working (process alive: %s)', async (alive) => {
      const h = harness({
        agents: [agent(SID, { id: 'b7d91e60', kind: 'background', state: 'working', status: 'idle', pid: 41002 })],
        alive: alive ? [41002] : [],
      });

      await h.store.refreshSessions();

      expect(h.store.get(SID)).toMatchObject({ state: 'working', alive, pid: 41002, endedAt: null, endReason: null });
    });

    it.each([true, false])('is waiting while the list state is blocked (process alive: %s)', async (alive) => {
      const h = harness({
        agents: [agent(SID, { id: 'b7d91e60', kind: 'background', state: 'blocked', status: null, pid: 41002 })],
        alive: alive ? [41002] : [],
      });

      await h.store.refreshSessions();

      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', alive, pid: 41002, endedAt: null, endReason: null });
    });

    it('is working or waiting with no pid in the list at all', async () => {
      const h = harness({
        agents: [
          agent('s-working', { kind: 'background', state: 'working', status: null, pid: null }),
          agent('s-blocked', { kind: 'background', state: 'blocked', status: null, pid: null }),
        ],
      });

      await h.store.refreshSessions();

      expect(h.store.get('s-working')).toMatchObject({ state: 'working', alive: false });
      expect(h.store.get('s-blocked')).toMatchObject({ state: 'waiting', alive: false });
    });

    it('follows the list from working to blocked to done, and announces each change', async () => {
      const h = harness({ agents: [agent(SID, { kind: 'background', state: 'working', status: null, pid: 41002 })], alive: [] });
      const log = record(h.store);
      await h.store.refreshSessions();

      h.agents[0] = agent(SID, { kind: 'background', state: 'blocked', status: null, pid: 41002 });
      await h.store.refreshSessions();
      h.agents[0] = agent(SID, { kind: 'background', state: 'done', status: null, pid: 41002 });
      h.clock.now = T0 + MINUTE;
      await h.store.refreshSessions();

      expect(log.session.map((summary) => summary.state)).toEqual(['working', 'waiting', 'done']);
    });
  });

  it('is alive only when the pid is known and the process exists', async () => {
    const h = harness({ agents: [agent('a', { pid: 10 }), agent('b', { pid: 11 }), agent('c', { pid: null })], alive: [10] });

    await h.store.refreshSessions();

    expect(h.store.list().map((s) => [s.sessionId, s.pid, s.alive]).toSorted()).toEqual([
      ['a', 10, true],
      ['b', 11, false],
      ['c', null, false],
    ]);
  });

  it('keeps a finished background entry from the agents list as done with its agents state as the reason', async () => {
    const h = harness({
      agents: [agent(SID, { id: 'ee725238', kind: 'background', state: 'done', status: null, pid: null, startedAt: T0 - 2 * HOUR })],
    });

    await h.store.refreshSessions();

    // Found already finished, so it is dated by its start (the latest thing known about it), not by the moment it was seen.
    expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'done', endedAt: T0 - 2 * HOUR, agentsId: 'ee725238', alive: false });
  });

  it.each(['failed', 'stopped'])('uses an agents list state of %s as the end reason', async (state) => {
    const h = harness({ agents: [agent(SID, { kind: 'background', state, status: null, pid: null })] });

    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: state });
  });

  it('takes name from the agents list, then the registry, then the first 8 characters of the session id', async () => {
    const h = harness({ agents: [agent('named-0001', { name: 'From agents', pid: 1 }), agent('regonly-0002', { name: '', pid: 2 }), agent('bare-0003', { name: '', pid: 3 })], alive: [1, 2, 3] });
    writeRegistry(h.claudeHome, { sessionId: 'regonly-0002', pid: 2, name: 'From registry' });

    await h.store.refreshSessions();

    const names = Object.fromEntries(h.store.list().map((s) => [s.sessionId, s.name]));
    expect(names).toEqual({ 'named-0001': 'From agents', 'regonly-0002': 'From registry', 'bare-0003': 'bare-000' });
  });

  it('takes cwd, kind and startedAt from the agents list first and the registry second', async () => {
    const h = harness({ agents: [agent(SID, { cwd: `${WORKSPACE}/Frontend/app`, kind: 'background', startedAt: 0, pid: 41001 })] });
    writeRegistry(h.claudeHome, { sessionId: SID, cwd: '/somewhere/else', kind: 'interactive', startedAt: T0 - 9 * HOUR });

    await h.store.refreshSessions();

    // startedAt is 0 ("unknown") in the agents list, so the registry's value is used; the rest comes from the agents list.
    expect(h.store.get(SID)).toMatchObject({ cwd: `${WORKSPACE}/Frontend/app`, repo: 'Frontend/app', kind: 'background', startedAt: T0 - 9 * HOUR });
  });

  it('does not list or announce a session that runs in the learner directory', async () => {
    const h = harness();
    const seen: string[] = [];
    h.store.on('session', (summary) => seen.push(summary.sessionId));
    h.agents.push(agent(SID, { cwd: join(h.dataDir, 'learn', 'run'), pid: 41001 }), agent('other-0002', { pid: 41002 }));
    await h.store.refreshSessions();
    expect(h.store.list({ all: true }).map((s) => s.sessionId)).toEqual(['other-0002']);
    expect(seen).not.toContain(SID);
  });

  it('lists a session that is only in the registry, with the registry kind "bg" normalised to "background"', async () => {
    const h = harness();
    writeRegistry(h.claudeHome, { sessionId: SID, pid: 41002, kind: 'bg', name: 'Fix flaky login test', status: 'busy', updatedAt: T0 - MINUTE });
    h.alive.add(41002);

    await h.store.refreshSessions();

    expect(h.store.list().map((s) => s.sessionId)).toEqual([SID]);
    expect(h.store.get(SID)).toMatchObject({
      pid: 41002,
      alive: true,
      agentsId: null,
      name: 'Fix flaky login test',
      kind: 'background',
      state: 'working',
      cwd: REPO_DIR,
      updatedAt: T0 - MINUTE,
    });
  });

  it('does not count a registry file whose pid is dead: the registry is only a fallback', async () => {
    const h = harness();
    writeRegistry(h.claudeHome, { sessionId: SID, pid: 41009 });

    await h.store.refreshSessions();

    expect(h.store.list({ all: true })).toEqual([]);
  });

  it('prefers the registry file whose process is alive when two files carry the same session', async () => {
    const h = harness();
    writeRegistry(h.claudeHome, { sessionId: SID, pid: 100, name: 'old process', updatedAt: T0 - 9 * HOUR });
    writeRegistry(h.claudeHome, { sessionId: SID, pid: 200, name: 'new process', updatedAt: T0 - HOUR });
    h.alive.add(200);

    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ pid: 200, name: 'new process' });
  });

  it('sets updatedAt to the latest of the registry update, the transcript, the last hook and the start', async () => {
    const h = harness({ agents: [agent(SID, { startedAt: T0 - 3 * HOUR })] });
    writeRegistry(h.claudeHome, { sessionId: SID, updatedAt: T0 - 20 * MINUTE });
    await h.store.refreshSessions();
    expect(h.store.get(SID)?.updatedAt).toBe(T0 - 20 * MINUTE);

    h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/a' } }, T0 - 2 * MINUTE));
    expect(h.store.get(SID)?.updatedAt).toBe(T0 - 2 * MINUTE);

    appendFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('hello', T0 - MINUTE)));
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)?.updatedAt).toBe(T0 - MINUTE);
  });
});

describe('SessionStore: the workspace filter', () => {
  const outside = agent(SID, { cwd: '/Users/meet/personal/x' });

  it('excludes a session outside the workspace unless asked for all', async () => {
    const h = harness({ agents: [outside] });

    await h.store.refreshSessions();

    expect(h.store.list()).toEqual([]);
    expect(h.store.list({ all: true })).toHaveLength(1);
    expect(h.store.list({ all: false })).toEqual([]);
    expect(h.store.get(SID)).toMatchObject({ cwd: '/Users/meet/personal/x', repo: '/Users/meet/personal/x' });
  });

  it('lists it by default when includeOutsideWorkspace is true', async () => {
    const h = harness({ agents: [outside], config: { includeOutsideWorkspace: true } });

    await h.store.refreshSessions();

    expect(h.store.list()).toHaveLength(1);
  });

  it('does not take a sibling directory that merely starts with the workspace name for a workspace directory', async () => {
    const h = harness({ agents: [agent(SID, { cwd: '/Users/meet/workspace-old/app' })] });

    await h.store.refreshSessions();

    expect(h.store.list()).toEqual([]);
  });

  it('puts the workspace root itself inside, with repo "."', async () => {
    const h = harness({ agents: [agent(SID, { cwd: WORKSPACE })] });

    await h.store.refreshSessions();

    expect(h.store.list().map((s) => s.repo)).toEqual(['.']);
  });

  it('hides a session whose cwd is unknown, since it cannot be placed in the workspace', async () => {
    const h = harness({ agents: [agent(SID, { cwd: '' })] });

    await h.store.refreshSessions();

    expect(h.store.list()).toEqual([]);
    expect(h.store.list({ all: true })).toHaveLength(1);
  });

  it('sorts by updatedAt, newest first', async () => {
    const h = harness({
      agents: [agent('old', { pid: 1, startedAt: T0 - 3 * HOUR }), agent('new', { pid: 2, startedAt: T0 - HOUR }), agent('mid', { pid: 3, startedAt: T0 - 2 * HOUR })],
    });

    await h.store.refreshSessions();

    expect(h.store.list().map((s) => s.sessionId)).toEqual(['new', 'mid', 'old']);
  });
});

describe('SessionStore: a session that goes away', () => {
  it('stays listed as done with "process gone" when it vanishes from both sources, never working', async () => {
    const h = harness({ agents: [agent(SID, { status: 'busy', name: 'Fix flaky login test' })] });
    await h.store.refreshSessions();
    expect(h.store.get(SID)?.state).toBe('working');

    h.agents.length = 0;
    h.clock.now = T0 + 5 * MINUTE;
    await h.store.refreshSessions();

    expect(h.store.list().map((s) => s.sessionId)).toEqual([SID]);
    expect(h.store.get(SID)).toMatchObject({
      state: 'done',
      endReason: 'process gone',
      endedAt: T0 + 5 * MINUTE,
      alive: false,
      // what was known about it is kept
      name: 'Fix flaky login test',
      pid: 41001,
      cwd: REPO_DIR,
      startedAt: T0 - HOUR,
    });
  });

  it('sets endedAt once: later refreshes do not move it', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.agents.length = 0;
    h.clock.now = T0 + MINUTE;
    await h.store.refreshSessions();
    const log = record(h.store);

    h.clock.now = T0 + 3 * HOUR;
    await h.store.refreshSessions();
    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'done', endedAt: T0 + MINUTE, endReason: 'process gone' });
    expect(log.session).toEqual([]); // nothing changed, so nothing was emitted
  });

  it('emits the change to done once', async () => {
    const h = harness({ agents: [agent(SID)] });
    const log = record(h.store);
    await h.store.refreshSessions();
    h.agents.length = 0;

    await h.store.refreshSessions();
    await h.store.refreshSessions();

    expect(log.session.map((s) => s.state)).toEqual(['idle', 'done']);
  });

  it('goes done when the registry file is left behind but its process is dead', async () => {
    const h = harness();
    writeRegistry(h.claudeHome, { sessionId: SID, pid: 41001, status: 'busy' });
    h.alive.add(41001);
    await h.store.refreshSessions();
    expect(h.store.get(SID)?.state).toBe('working');

    h.alive.delete(41001);
    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'process gone' });
  });

  it('never replaces a real end reason with "process gone"', async () => {
    const h = harness({ agents: [agent(SID, { pid: 1 }), agent(OTHER, { pid: 2, kind: 'background' })], alive: [1, 2] });
    await h.store.refreshSessions();
    h.store.applyHook(hook('SessionEnd', { reason: 'prompt_input_exit' }));
    h.agents[1] = agent(OTHER, { pid: 2, kind: 'background', state: 'failed', status: null });
    await h.store.refreshSessions();

    h.agents.length = 0;
    h.clock.now = T0 + HOUR;
    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'prompt_input_exit', endedAt: T0 });
    expect(h.store.get(OTHER)).toMatchObject({ state: 'done', endReason: 'failed' });
  });

  it('removes a done session after retainEndedHours: gone from list(), its file deleted, "removed" emitted', async () => {
    const h = harness({ agents: [agent(SID)] });
    const log = record(h.store);
    await h.store.refreshSessions();
    h.agents.length = 0;
    await h.store.refreshSessions();
    h.store.flush();
    const file = join(h.savedDir, `${SID}.json`);
    expect(existsSync(file)).toBe(true);

    // exactly 24 h after it ended it is still kept: it goes once it is older than that
    h.clock.now = T0 + 24 * HOUR;
    await h.store.refreshSessions();
    expect(h.store.list().map((s) => s.sessionId)).toEqual([SID]);
    expect(log.removed).toEqual([]);

    h.clock.now = T0 + 24 * HOUR + 1;
    await h.store.refreshSessions();

    expect(h.store.list({ all: true })).toEqual([]);
    expect(h.store.get(SID)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    expect(log.removed).toEqual([SID]);
  });

  it('uses the configured retainEndedHours', async () => {
    const h = harness({ agents: [agent(SID)], config: { retainEndedHours: 1 } });
    await h.store.refreshSessions();
    h.agents.length = 0;
    await h.store.refreshSessions();

    h.clock.now = T0 + HOUR + 1;
    await h.store.refreshSessions();

    expect(h.store.list({ all: true })).toEqual([]);
  });

  describe('a done session whose process lingers', () => {
    // A finished `claude --bg` worker can stay up: see lingeringWorker().
    it('is removed after retainEndedHours like any other done card, though its pid is still alive', async () => {
      const h = harness({ agents: [lingeringWorker()] });
      const log = record(h.store);
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toMatchObject({ state: 'done', alive: true, endReason: 'done', endedAt: T0 - 2 * HOUR });
      h.store.flush();
      const file = join(h.savedDir, `${SID}.json`);
      expect(existsSync(file)).toBe(true);

      // exactly retainEndedHours after it ended it is still kept; one millisecond later it is older than that, and goes
      h.clock.now = T0 - 2 * HOUR + 24 * HOUR;
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toBeDefined();
      h.clock.now += 1;
      await h.store.refreshSessions();

      expect(h.alive.has(41001)).toBe(true); // the worker is still running
      expect(h.store.get(SID)).toBeUndefined();
      expect(h.store.list({ all: true })).toEqual([]);
      expect(existsSync(file)).toBe(false);
      expect(log.removed).toEqual([SID]);
    });

    it('does not come back while the agents list still lists it', async () => {
      const h = harness({ agents: [lingeringWorker()] });
      const log = record(h.store);
      await h.store.refreshSessions();
      h.clock.now = T0 + 23 * HOUR; // 25 hours after it ended
      await h.store.refreshSessions();
      expect(log.removed).toEqual([SID]);
      const emitted = log.session.length;

      for (let poll = 1; poll <= 3; poll += 1) {
        h.clock.now += 3000;
        await h.store.refreshSessions();
      }

      expect(h.store.list({ all: true })).toEqual([]);
      expect(log.session).toHaveLength(emitted); // not created again, so nothing announced and nothing removed again
      expect(log.removed).toEqual([SID]);
    });

    it('is not created at all when it finished before the retention window, alive or not', async () => {
      const h = harness({ agents: [lingeringWorker({ startedAt: T0 - 9 * DAY })] });
      const log = record(h.store);

      await h.store.refreshSessions();
      await h.store.refreshSessions();

      expect(h.store.list({ all: true })).toEqual([]);
      expect(log.session).toEqual([]);
      expect(log.removed).toEqual([]);
    });

    it('is removed at the first refresh after a restart when its saved end is past retention', async () => {
      const dataDir = tempDir();
      writeSaved(dataDir, savedSummary(SID, { state: 'done', kind: 'background', endedAt: T0 - 25 * HOUR, endReason: 'done', alive: true }));
      const h = harness({ dirs: { claudeHome: tempDir(), dataDir }, agents: [lingeringWorker({ startedAt: T0 - 30 * HOUR })] });
      const log = record(h.store);
      expect(h.store.get(SID)).toMatchObject({ state: 'done', alive: true }); // listed as saved until the first refresh

      await h.store.refreshSessions();
      await h.store.refreshSessions();

      expect(h.store.list({ all: true })).toEqual([]);
      expect(existsSync(join(dataDir, 'sessions', `${SID}.json`))).toBe(false);
      expect(log.removed).toEqual([SID]);
    });
  });

  describe('a session that retention retired stays retired', () => {
    // The worker ended at T0 - 2 h; it is created at T0 and swept at T0 + 23 h (25 h after it ended). Besides the agents
    // list entry (state done), a registry file with a live pid and kind "bg" still describes it.
    async function retiredWorker(): Promise<{ h: Harness; log: EventLog }> {
      const h = harness({ agents: [lingeringWorker()] });
      writeRegistry(h.claudeHome, { sessionId: SID, pid: 41001, kind: 'bg', status: 'idle', name: 'demo' });
      const log = record(h.store);
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toMatchObject({ state: 'done', alive: true });
      h.clock.now = T0 + 23 * HOUR;
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toBeUndefined();
      expect(log.removed).toEqual([SID]);
      return { h, log };
    }

    // One transient event is enough to make a source mention the worker without the agents list saying it is finished.
    const TRIGGERS: [string, (h: Harness) => Promise<void>][] = [
      [
        'a poll that returns an empty list',
        async (h) => {
          h.agents.length = 0;
          await h.store.refreshSessions();
        },
      ],
      [
        'a poll that is rejected',
        async (h) => {
          h.listAgents.mockRejectedValueOnce(new Error('spawn claude ETIMEDOUT'));
          await h.store.refreshSessions();
        },
      ],
      [
        'one stray Notification hook',
        async (h) => {
          h.store.applyHook(hook('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }, h.clock.now));
        },
      ],
    ];
    const MOMENTS: [string, number][] = [
      ['right after it was swept (T0+23h)', 23],
      ['long after it was swept (T0+40h)', 40],
    ];
    const CASES = TRIGGERS.flatMap(([trigger, fire]) => MOMENTS.map(([moment, hours]) => [`${trigger}, ${moment}`, fire, hours] as const));

    it.each(CASES)('is not created again by %s, not even for one poll', async (_label, fire, hours) => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {}); // a rejected poll is logged once
      const { h, log } = await retiredWorker();
      const emitted = log.session.length;
      h.clock.now = T0 + hours * HOUR;

      await fire(h);

      expect(h.store.get(SID)).toBeUndefined(); // no idle card, however short
      expect(h.store.list({ all: true })).toEqual([]);
      expect(log.session).toHaveLength(emitted);

      // The sources are back to normal and the agents list still lists the worker as finished: it stays retired, later too.
      if (!h.agents.some((entry) => entry.sessionId === SID)) h.agents.push(lingeringWorker());
      for (const step of [3000, 20 * HOUR]) {
        h.clock.now += step;
        await h.store.refreshSessions();
        expect(h.store.get(SID), `${String(step)} ms later`).toBeUndefined();
      }
      expect(log.session).toHaveLength(emitted);
      expect(log.removed).toEqual([SID]);

      // Seeing it listed as finished does not make it eligible again: a second transient event changes nothing either.
      await fire(h);
      expect(h.store.get(SID)).toBeUndefined();
      expect(log.session).toHaveLength(emitted);
      expect(errors.mock.calls.length).toBeLessThanOrEqual(1); // a failed poll is logged once, however often it happens
    });

    it('comes back when a SessionStart hook says the session started again, and ordinary events reach it from then on', async () => {
      const { h, log } = await retiredWorker();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/ignored' } }, h.clock.now));
      expect(h.store.get(SID)).toBeUndefined();

      h.store.applyHook(hook('SessionStart', { source: 'resume' }, h.clock.now));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', activity: 'Session started', endedAt: null, endReason: null });
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/a' } }, h.clock.now));
      expect(h.store.get(SID)?.activity).toBe('Running Read: /a');

      // the agents list shows it running again, so it stays
      h.agents[0] = lingeringWorker({ state: 'working', status: 'busy' });
      h.clock.now += 3000;
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toMatchObject({ state: 'working', endedAt: null });
      expect(log.removed).toEqual([SID]);
    });

    it('comes back when the agents list shows it running again, and is dated by the moment it finishes again', async () => {
      const { h } = await retiredWorker();

      h.agents[0] = lingeringWorker({ state: 'working', status: 'busy' });
      h.clock.now += 3000;
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toMatchObject({ state: 'working', endedAt: null, endReason: null });

      h.agents[0] = lingeringWorker({ state: 'done', status: 'idle' });
      h.clock.now += 10 * MINUTE;
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'done', endedAt: h.clock.now });
    });

    it('is not brought back by a SessionStart for a different session, or by a hook event of any kind that is not a SessionStart', async () => {
      const { h } = await retiredWorker();

      for (const event of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Notification', 'SessionEnd']) {
        h.store.applyHook(hook(event, { tool_name: 'Bash', prompt: 'x', reason: 'logout' }, h.clock.now));
      }
      h.store.applyHook(hook('SessionStart', { session_id: OTHER }, h.clock.now));

      expect(h.store.get(SID)).toBeUndefined();
      expect(h.store.list({ all: true }).map((summary) => summary.sessionId)).toEqual([OTHER]);
    });

    it('worker() still finds the live background worker of a retired session, by session id or agents id', async () => {
      const { h } = await retiredWorker();
      const found = { sessionId: SID, agentsId: 'ee725238', cwd: REPO_DIR };
      expect(h.store.worker(SID, null)).toEqual(found);
      expect(h.store.worker(null, 'ee725238')).toEqual(found);
      expect(h.store.worker('other', 'nope')).toBeUndefined();
    });

    it('worker() is undefined once the pid is dead, and keeps the last good list after a failed poll', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { h } = await retiredWorker();
      h.listAgents.mockRejectedValueOnce(new Error('spawn claude ETIMEDOUT'));
      await h.store.refreshSessions();
      expect(h.store.worker(SID, null)).toBeDefined();
      h.alive.delete(41001);
      expect(h.store.worker(SID, null)).toBeUndefined();
      errors.mockRestore();
    });

    it('remembers the 1,000 most recently retired sessions and forgets older ones', async () => {
      const ids = Array.from({ length: 1001 }, (_unused, i) => `retired-${String(i).padStart(4, '0')}`);
      const h = harness({
        agents: ids.map((id) => agent(id, { kind: 'background', state: 'done', status: null, pid: null, startedAt: T0 - HOUR })),
      });
      await h.store.refreshSessions();
      expect(h.store.list({ all: true })).toHaveLength(1001); // all finished within the retention window

      h.clock.now = T0 + 24 * HOUR; // 25 h after they ended: all retired in one refresh, in the order they were created
      await h.store.refreshSessions();
      expect(h.store.list({ all: true })).toEqual([]);

      // The first one has been forgotten (first in, first out), the 1,000 after it are remembered.
      for (const id of [ids[0], ids[1], ids[1000]] as string[]) h.store.applyHook(hook('Notification', { session_id: id }, h.clock.now));
      expect(h.store.get(ids[0] as string)).toBeDefined();
      expect(h.store.get(ids[1] as string)).toBeUndefined();
      expect(h.store.get(ids[1000] as string)).toBeUndefined();
    });

    it('is retired again at the next good poll after a restart, even if a stray empty poll shows it through its registry file first', async () => {
      const { h: first } = await retiredWorker();
      first.store.close();

      // A restart forgets which sessions were retired. The agents list is empty on the first poll (a hiccup), so only the
      // registry file with the live pid mentions the worker.
      const second = harness({ dirs: { claudeHome: first.claudeHome, dataDir: first.dataDir }, alive: [41001], now: T0 + 23 * HOUR });
      const log = record(second.store);
      await second.store.refreshSessions();

      second.agents.push(lingeringWorker());
      second.clock.now += 3000;
      await second.store.refreshSessions();

      // The good poll says it finished long ago: it is past retention at once, not dated "now" and kept for 24 h more.
      expect(second.store.get(SID)).toBeUndefined();
      expect(log.removed).toEqual([SID]);
      second.clock.now += 20 * HOUR;
      await second.store.refreshSessions();
      expect(second.store.get(SID)).toBeUndefined();
    });
  });

  describe('a session first seen finished is dated by its start or its job, not by now', () => {
    it('when the store knew of it from hooks only before the agents list first showed it', async () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart', {}, T0)); // an entry exists, as a stray or early hook makes one
      h.agents.push(agent(SID, { kind: 'background', state: 'done', status: null, pid: null, startedAt: T0 - 30 * HOUR }));
      const log = record(h.store);

      await h.store.refreshSessions();

      // finished 30 hours ago by its start: past retention at once, not "finished just now"
      expect(h.store.get(SID)).toBeUndefined();
      expect(log.removed).toEqual([SID]);
    });

    it('when it was saved as working and is first listed as finished after a restart', async () => {
      const dataDir = tempDir();
      writeSaved(dataDir, savedSummary(SID, { state: 'working', kind: 'background', startedAt: T0 - 3 * HOUR }));
      const h = harness({
        dirs: { claudeHome: tempDir(), dataDir },
        agents: [agent(SID, { id: 'cccccccc', kind: 'background', state: 'done', status: null, pid: null, startedAt: T0 - 3 * HOUR })],
      });
      const jobDir = join(h.claudeHome, 'jobs', 'cccccccc');
      mkdirSync(jobDir, { recursive: true });
      writeFileSync(join(jobDir, 'state.json'), JSON.stringify({ sessionId: SID, state: 'done', detail: 'ok', updatedAt: iso(T0 - 30 * MINUTE) }));

      await h.store.refreshSessions();

      // the agents list never showed it running in this run, so its job (finished 30 minutes ago) dates it, not the first poll
      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'done', endedAt: T0 - 30 * MINUTE });
    });

    it('still counts a session as seen running when one poll did not list it before it was listed as finished', async () => {
      const h = harness({ agents: [agent(SID, { kind: 'background', state: 'working', status: 'busy', startedAt: T0 - 2 * DAY })] });
      await h.store.refreshSessions(); // the agents list showed it running, in this run
      h.agents.length = 0; // a poll that does not list it (a hiccup)
      h.clock.now = T0 + MINUTE;
      await h.store.refreshSessions();

      h.agents.push(agent(SID, { kind: 'background', state: 'done', status: null, pid: null, startedAt: T0 - 2 * DAY }));
      h.clock.now = T0 + 10 * MINUTE;
      await h.store.refreshSessions();

      // The finish is one the store saw, so it is dated by that moment and not by the two-day-old start.
      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'done', endedAt: T0 + 10 * MINUTE });
    });
  });

  it('never removes a session that is not done, however long it has been idle', async () => {
    const h = harness({ agents: [agent(SID, { startedAt: T0 - 30 * DAY })] }); // alive and idle, 30 days old: stale
    await h.store.refreshSessions();
    expect(h.store.get(SID)).toMatchObject({ state: 'stale', alive: true });

    h.clock.now = T0 + 200 * DAY;
    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'stale', alive: true });
  });

  it('does not take a finished background session that is long past retention back from the agents list', async () => {
    // `claude agents --all` keeps listing completed background sessions; retention must not add them back every poll.
    const h = harness({
      agents: [
        agent('old-done', { id: 'aaaaaaaa', kind: 'background', state: 'done', status: null, pid: null, startedAt: T0 - 23 * DAY }),
        agent('fresh-done', { id: 'bbbbbbbb', kind: 'background', state: 'done', status: null, pid: null, startedAt: T0 - 2 * HOUR }),
      ],
    });
    const log = record(h.store);

    await h.store.refreshSessions();
    await h.store.refreshSessions();

    expect(h.store.list({ all: true }).map((s) => s.sessionId)).toEqual(['fresh-done']);
    expect(log.session.map((s) => s.sessionId)).toEqual(['fresh-done']);
  });

  it('dates a finished background session by its job when that is later than its start', async () => {
    const h = harness({
      agents: [agent(SID, { id: 'cccccccc', kind: 'background', state: 'done', status: null, pid: null, startedAt: T0 - 5 * DAY })],
    });
    const jobDir = join(h.claudeHome, 'jobs', 'cccccccc');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, 'state.json'), JSON.stringify({ sessionId: SID, state: 'done', detail: 'ok', updatedAt: iso(T0 - 3 * HOUR) }));

    await h.store.refreshSessions();

    // started 5 days ago, but its job says it finished 3 hours ago: still within retention
    expect(h.store.get(SID)).toMatchObject({ state: 'done', endedAt: T0 - 3 * HOUR, endReason: 'done' });
  });

  it('dates a session that is seen finishing by the moment it was seen, not by its start', async () => {
    const h = harness({ agents: [agent(SID, { kind: 'background', state: 'working', status: 'busy', startedAt: T0 - 2 * DAY })] });
    await h.store.refreshSessions();

    h.agents[0] = agent(SID, { kind: 'background', state: 'done', status: null, pid: null, startedAt: T0 - 2 * DAY });
    h.clock.now = T0 + 10 * MINUTE;
    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'done', endedAt: T0 + 10 * MINUTE });
    h.clock.now = T0 + 11 * MINUTE;
    await h.store.refreshSessions();
    expect(h.store.get(SID)?.endedAt).toBe(T0 + 10 * MINUTE);
  });

  it('keeps a finished session that stays in the agents list exactly as it was', async () => {
    const h = harness({ agents: [agent(SID, { kind: 'background', state: 'done', status: null, pid: null })] });
    await h.store.refreshSessions();
    const first = h.store.get(SID);

    h.clock.now = T0 + HOUR;
    await h.store.refreshSessions();

    expect(h.store.get(SID)).toEqual(first);
  });
});

describe('SessionStore: a session that comes back', () => {
  it('stops being done when a session that was only inferred gone shows up in the agents list again', async () => {
    const h = harness({ agents: [agent(SID, { status: 'busy' })] });
    await h.store.refreshSessions();
    h.agents.length = 0;
    await h.store.refreshSessions(); // e.g. one poll of `claude agents` came back empty
    expect(h.store.get(SID)?.state).toBe('done');

    h.agents.push(agent(SID, { status: 'busy' }));
    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'working', endedAt: null, endReason: null });
  });

  it('stops being done when a hook event arrives for a session that was only inferred gone', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.agents.length = 0;
    await h.store.refreshSessions();

    h.store.applyHook(hook('UserPromptSubmit', { prompt: 'continue' }, T0));

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', endedAt: null, endReason: null });
  });

  it('does not bring back a session whose SessionEnd was seen just because the sources still list it', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.store.applyHook(hook('SessionEnd', { reason: 'logout' }));

    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'logout' });
  });

  it('a hook event from Cursor makes no session: its id is a Cursor chat, not a Claude conversation', () => {
    const h = harness({ agents: [] });
    h.store.applyHook(hook('SessionStart', { session_id: 'cccc0000-0000-4000-8000-000000000001', cursor_version: '2026.10.22', conversation_id: 'cccc0000-0000-4000-8000-000000000001' }));
    expect(h.store.get('cccc0000-0000-4000-8000-000000000001')).toBeUndefined();
  });

  it('brings back a session that ended when it starts again (a resume): SessionStart clears the end', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    h.store.applyHook(hook('SessionEnd', { reason: 'logout' }));
    expect(h.store.get(SID)?.state).toBe('done');

    h.store.applyHook(hook('SessionStart', { source: 'resume' }, T0 + HOUR));

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', endedAt: null, endReason: null, activity: 'Session started' });
  });

  it('does not let a failed poll of the agents list flip sessions to done: a failure is not an empty list', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness({ agents: [agent(SID, { status: 'busy' })] });
    await h.store.refreshSessions();

    h.listAgents.mockRejectedValueOnce(new Error('spawn claude ETIMEDOUT'));
    await h.store.refreshSessions();

    expect(h.store.get(SID)?.state).toBe('working');
    expect(errors).toHaveBeenCalledTimes(1);
  });
});

describe('SessionStore: persistence and boot', () => {
  it('lists a saved summary at boot, exactly as it was saved', () => {
    const dataDir = tempDir();
    const saved = savedSummary(SID, { state: 'done', endedAt: T0 - HOUR, endReason: 'prompt_input_exit', alive: false });
    writeSaved(dataDir, saved);

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    expect(h.store.list()).toEqual([saved]);
    expect(h.store.get(SID)).toEqual(saved);
  });

  it('applies the workspace filter to saved summaries too', () => {
    const dataDir = tempDir();
    writeSaved(dataDir, savedSummary(SID, { cwd: '/Users/meet/personal/x', repo: '/Users/meet/personal/x' }));

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    expect(h.store.list()).toEqual([]);
    expect(h.store.list({ all: true })).toHaveLength(1);
  });

  it('loads a file the earlier version wrote while a decision was pending, and does not keep waiting on what only the earlier run knew', async () => {
    const dataDir = tempDir();
    // The hook state (what is pending) is not saved: a restart cannot know whether the prompt is still open.
    const saved = savedSummary(SID, { state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash Push the branch' });
    writeSaved(dataDir, saved);

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir }, agents: [agent(SID, { status: 'idle' })] });

    expect(h.store.get(SID)).toEqual(saved);   // as it was saved, until the sources have been looked at
    await h.store.refreshSessions();
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
  });

  it('skips files it cannot use and still loads the good one', () => {
    const dataDir = tempDir();
    const dir = join(dataDir, 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'garbage.json'), '{ not json');
    writeFileSync(join(dir, 'empty.json'), '');
    writeFileSync(join(dir, 'array.json'), '[1, 2]');
    writeFileSync(join(dir, 'null.json'), 'null');
    writeFileSync(join(dir, 'no-id.json'), JSON.stringify({ name: 'x' }));
    writeFileSync(join(dir, 'blank-id.json'), JSON.stringify({ sessionId: '' }));
    writeFileSync(join(dir, 'notes.txt'), JSON.stringify(savedSummary('from-a-txt-file')));
    mkdirSync(join(dir, 'a-directory.json'));
    writeSaved(dataDir, savedSummary(SID));

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    expect(h.store.list({ all: true }).map((s) => s.sessionId)).toEqual([SID]);
  });

  // Ledger 120: a summary is written to <sessionId>.json and deleted by that name when its session is dropped. A file with another name would
  // be loaded and could never be rewritten or deleted, so it is not loaded.
  it('does not load a saved summary from a file that is not named for its session', () => {
    const dataDir = tempDir();
    const dir = join(dataDir, 'sessions');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'copy-of-it.json'), JSON.stringify(savedSummary(SID)));
    writeFileSync(join(dir, `${OTHER}.json.bak.json`), JSON.stringify(savedSummary(OTHER)));
    writeFileSync(join(dir, 'renamed.json'), JSON.stringify(savedSummary('someone-else')));
    writeSaved(dataDir, savedSummary('right-name'));
    writeFileSync(join(dir, 'wrong-id.json'), JSON.stringify(savedSummary('right-name', { name: 'a second file for the same session' })));

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    expect(h.store.list({ all: true }).map((summary) => summary.sessionId)).toEqual(['right-name']);
    expect(h.store.get('right-name')?.name).toBe('saved-name');   // the file that is named for it
  });

  it('boots with no data directory at all', () => {
    const h = harness({ dirs: { claudeHome: tempDir(), dataDir: join(tempDir(), 'does', 'not', 'exist') } });

    expect(h.store.list({ all: true })).toEqual([]);
  });

  it('fills in what an older or hand-edited file leaves out, instead of listing a broken summary', () => {
    const dataDir = tempDir();
    const dir = join(dataDir, 'sessions');
    mkdirSync(dir, { recursive: true });
    // No windowSource on tokens, no effort/tokens on the subagent (files written before Amendment 1), and wrong types.
    writeFileSync(
      join(dir, `${SID}.json`),
      JSON.stringify({
        sessionId: SID,
        name: 7,
        cwd: REPO_DIR,
        state: 'sleeping',
        tokens: { context: 1200, windowSize: 200_000 },
        subagents: [
          { toolUseId: 'toolu_1', type: 'researcher', model: 'claude-sonnet-5-5', status: 'done', startedAt: 5 },
          { nonsense: true },
          'text',
        ],
        job: 'not an object',
      }),
    );

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    const summary = h.store.get(SID);
    expect(summary).toMatchObject({
      sessionId: SID,
      name: SID.slice(0, 8),
      cwd: REPO_DIR,
      repo: 'Backend/storefront-server',
      state: 'idle',
      pid: null,
      alive: false,
      title: null,
      model: null,
      pendingDecision: false,
      waitingFor: null,   // files from before Amendment 3 have neither
      askLine: null,
      ticket: null,
      lastApiError: null,
      transcriptBytes: 0,
      endedAt: null,
      job: null,
      tokens: { context: 1200, windowSize: 200_000, windowSource: 'default' },
    });
    expect(summary?.subagents).toEqual([
      {
        toolUseId: 'toolu_1',
        agentId: null,
        type: 'researcher',
        description: '',
        model: 'claude-sonnet-5-5',
        effort: null,
        tokens: null,
        status: 'done',
        activity: null,
        startedAt: 5,
        finishedAt: null,
        transcriptPath: null,
        transcriptBytes: null,
      },
    ]);
  });

  it('reads waitingFor and askLine back as they were saved, and takes a value that is not one for none; an ask line belongs to a reply only', () => {
    const dataDir = tempDir();
    const dir = join(dataDir, 'sessions');
    mkdirSync(dir, { recursive: true });
    const write = (id: string, over: Record<string, unknown>): void => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ ...savedSummary(id), ...over }));
    write('reply', { state: 'waiting', waitingFor: 'reply', askLine: 'Which one do you want?' });
    write('permission', { state: 'waiting', waitingFor: 'permission', askLine: 'left over' });
    write('question', { state: 'waiting', waitingFor: 'question' });
    write('unknown', { state: 'waiting', waitingFor: 'something new', askLine: 'Which one?' });
    write('numbers', { waitingFor: 7, askLine: 7 });
    write('blank-line', { state: 'waiting', waitingFor: 'reply', askLine: '   ' });

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    const fields = Object.fromEntries(h.store.list({ all: true }).map((summary) => [summary.sessionId, [summary.waitingFor, summary.askLine]]));
    expect(fields).toEqual({
      reply: ['reply', 'Which one do you want?'],
      permission: ['permission', null],
      question: ['question', null],
      unknown: [null, null],
      numbers: [null, null],
      'blank-line': ['reply', null],
    });
  });

  it('confirms a saved session that is still there at the first refresh', async () => {
    const dataDir = tempDir();
    writeSaved(dataDir, savedSummary(SID, { state: 'working', title: 'Saved title', model: 'claude-opus-5-5' }));
    const h = harness({ dirs: { claudeHome: tempDir(), dataDir }, agents: [agent(SID, { status: 'idle' })] });

    await h.store.refreshSessions();

    // The state comes from the live sources now; what only the transcript knew is kept until the transcript is read again.
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', title: 'Saved title', model: 'claude-opus-5-5', activity: 'Editing /repo/a.ts' });
    expect(h.store.get(SID)?.endReason).toBeNull();
  });

  it('turns a saved session that is gone at the first refresh into done with "process gone"', async () => {
    const dataDir = tempDir();
    writeSaved(dataDir, savedSummary(SID, { state: 'working' }));
    const h = harness({ dirs: { claudeHome: tempDir(), dataDir }, now: T0 });
    expect(h.store.get(SID)?.state).toBe('working'); // listed as saved until the first refresh decides

    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'process gone', endedAt: T0, alive: false, title: 'Saved title' });
  });

  it('keeps the stored reason and time of an already-done saved summary, whatever the sources say', async () => {
    const dataDir = tempDir();
    const saved = savedSummary(SID, { state: 'done', endedAt: T0 - 2 * HOUR, endReason: 'logout', alive: false });
    writeSaved(dataDir, saved);
    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });
    const log = record(h.store);

    await h.store.refreshSessions();

    expect(h.store.get(SID)).toEqual(saved);
    expect(log.session).toEqual([]); // nothing changed since it was saved, so nothing is announced or written again
  });

  it('keeps "process gone" sessions listed across a restart, with the same end time (it was done, not working)', async () => {
    const first = harness({ agents: [agent(SID, { status: 'busy' })] });
    await first.store.refreshSessions();
    first.agents.length = 0;
    first.clock.now = T0 + 5 * MINUTE;
    await first.store.refreshSessions();
    const gone = first.store.get(SID);
    expect(gone).toMatchObject({ state: 'done', endReason: 'process gone' });
    first.store.flush();
    first.store.close();

    const second = harness({ dirs: { claudeHome: first.claudeHome, dataDir: first.dataDir }, now: T0 + 30 * MINUTE });
    expect(second.store.list().map((s) => s.sessionId)).toEqual([SID]); // at boot, before any refresh
    expect(second.store.get(SID)).toEqual(gone);
    await second.store.refreshSessions();

    expect(second.store.get(SID)).toEqual(gone);
  });

  it('does not list a saved done session again once its retention has passed, and deletes its file', async () => {
    const dataDir = tempDir();
    writeSaved(dataDir, savedSummary(SID, { state: 'done', endedAt: T0 - 25 * HOUR, endReason: 'logout', alive: false }));
    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });
    const log = record(h.store);

    await h.store.refreshSessions();

    expect(h.store.list({ all: true })).toEqual([]);
    expect(existsSync(join(dataDir, 'sessions', `${SID}.json`))).toBe(false);
    expect(log.removed).toEqual([SID]);
  });

  it('writes a changed summary to <dataDir>/sessions/<id>.json one second after the change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = harness({ agents: [agent(SID)] });
    const file = join(h.savedDir, `${SID}.json`);

    await h.store.refreshSessions();
    expect(existsSync(file)).toBe(false);
    vi.advanceTimersByTime(999);
    expect(existsSync(file)).toBe(false);
    vi.advanceTimersByTime(1);

    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(h.store.get(SID));
  });

  it('batches the changes of one second into one write, and writes nothing for a refresh that changes nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = harness({ agents: [agent(SID), agent(OTHER, { pid: 41002 })] });

    await h.store.refreshSessions();
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/a' } }));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(readdirSync(h.savedDir).toSorted()).toEqual([`${OTHER}.json`, `${SID}.json`].toSorted());
    expect(JSON.parse(readFileSync(join(h.savedDir, `${SID}.json`), 'utf8')).activity).toBe('Running Read: /a');

    await h.store.refreshSessions();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('flush() writes at once and close() flushes and clears the timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    expect(vi.getTimerCount()).toBe(1);

    h.store.flush();
    expect(existsSync(join(h.savedDir, `${SID}.json`))).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    h.store.applyHook(hook('Stop'));
    expect(vi.getTimerCount()).toBe(1);
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/b' } }));
    h.store.close();

    expect(vi.getTimerCount()).toBe(0);
    expect(JSON.parse(readFileSync(join(h.savedDir, `${SID}.json`), 'utf8')).activity).toBe('Running Read: /b');
  });

  it('can be closed twice', () => {
    const h = harness({ agents: [agent(SID)] });
    h.store.close();

    expect(() => h.store.close()).not.toThrow();
  });

  it('writes nothing after close(), and no timer is left behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const h = harness({ agents: [agent(SID)] });
    h.store.close();

    await h.store.refreshSessions();

    expect(vi.getTimerCount()).toBe(0);
    expect(existsSync(h.savedDir)).toBe(false);
  });

  it('does not write outside the sessions directory for a session id that is not a plain file name', () => {
    const h = harness();
    h.store.applyHook(hook('SessionStart', { session_id: '../../escape' }));
    h.store.applyHook(hook('SessionStart', { session_id: 'a/b' }));

    h.store.flush();

    expect(h.store.get('../../escape')).toBeDefined(); // the session is still tracked in memory
    expect(existsSync(join(h.dataDir, '..', 'escape.json'))).toBe(false);
    expect(existsSync(join(h.dataDir, 'escape.json'))).toBe(false);
    expect(existsSync(h.savedDir) ? readdirSync(h.savedDir) : []).toEqual([]);
  });

  it('survives a data directory it cannot write to: the failure is logged once and nothing throws', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const blocker = join(tempDir(), 'blocker');
    writeFileSync(blocker, 'a file where the data directory should be');
    const h = harness({ agents: [agent(SID), agent(OTHER, { pid: 41002 })], dirs: { claudeHome: tempDir(), dataDir: blocker } });

    await h.store.refreshSessions();
    expect(() => h.store.flush()).not.toThrow();
    h.store.applyHook(hook('Stop'));
    expect(() => h.store.flush()).not.toThrow();

    expect(errors).toHaveBeenCalledTimes(1);
    expect(h.store.list()).toHaveLength(2);
  });
});

describe('SessionStore: refreshing the sources', () => {
  it('never runs two refreshSessions at once: a call made while one is in flight awaits the same promise', async () => {
    const h = harness({ agents: [agent(SID)] });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.listAgents.mockImplementation(async () => {
      await gate;
      return h.agents;
    });

    const first = h.store.refreshSessions();
    const second = h.store.refreshSessions();
    expect(second).toBe(first);
    expect(h.listAgents).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(h.listAgents).toHaveBeenCalledTimes(1);

    await h.store.refreshSessions();
    expect(h.listAgents).toHaveBeenCalledTimes(2);
  });

  it('logs the first failure of the agents list once to stderr, and keeps going with the registry', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness();
    writeRegistry(h.claudeHome, { sessionId: SID });
    h.alive.add(41001);
    h.listAgents.mockRejectedValue(new Error('spawn claude ENOENT'));

    await h.store.refreshSessions();
    await h.store.refreshSessions();
    await h.store.refreshSessions();

    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('spawn claude ENOENT');
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', name: 'reg-name' });
  });

  it('treats a listAgents that throws before returning a promise, or returns junk, as a failure', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness();
    h.listAgents.mockImplementationOnce(() => {
      throw new Error('synchronous failure');
    });
    await expect(h.store.refreshSessions()).resolves.toBeUndefined();

    h.listAgents.mockResolvedValueOnce('not a list' as unknown as AgentsEntry[]);
    await expect(h.store.refreshSessions()).resolves.toBeUndefined();

    expect(errors).toHaveBeenCalledTimes(1); // once, not once per failure
  });

  it('emits "session" only when the summary changed', async () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    const log = record(h.store);

    await h.store.refreshSessions();
    await h.store.refreshSessions();
    expect(log.session).toHaveLength(1);

    h.agents[0] = agent(SID, { status: 'busy' });
    await h.store.refreshSessions();
    await h.store.refreshSessions();

    expect(log.session.map((s) => s.state)).toEqual(['idle', 'working']);
  });

  it('emits "session" when time alone changes a session to stale', async () => {
    const h = harness({ agents: [agent(SID, { startedAt: T0 - 6 * DAY })] });
    const log = record(h.store);
    await h.store.refreshSessions();

    h.clock.now = T0 + 2 * DAY;
    await h.store.refreshSessions();

    expect(log.session.map((s) => s.state)).toEqual(['idle', 'stale']);
  });

  it('maps the job of a background session into the summary and follows its changes', async () => {
    const h = harness({ agents: [agent(SID, { id: 'ee725238', kind: 'background', status: 'busy' })] });
    const log = record(h.store);
    await h.store.refreshSessions();
    expect(h.store.get(SID)?.job).toBeNull();

    const jobDir = join(h.claudeHome, 'jobs', 'ee725238');
    mkdirSync(jobDir, { recursive: true });
    const state = { sessionId: SID, state: 'running', detail: 'step 2 of 5', output: null, name: 'x', updatedAt: iso(T0) };
    writeFileSync(join(jobDir, 'state.json'), JSON.stringify(state));
    h.store.refreshJobs();
    expect(h.store.get(SID)?.job).toEqual({ id: 'ee725238', state: 'running', detail: 'step 2 of 5', result: null });
    const emitted = log.session.length;

    h.store.refreshJobs(); // nothing changed
    expect(log.session).toHaveLength(emitted);

    writeFileSync(join(jobDir, 'state.json'), JSON.stringify({ ...state, state: 'done', output: { result: 'Merged the fix' } }));
    h.store.refreshJobs();
    expect(h.store.get(SID)?.job).toEqual({ id: 'ee725238', state: 'done', detail: 'step 2 of 5', result: 'Merged the fix' });
    expect(log.session).toHaveLength(emitted + 1);

    rmSync(jobDir, { recursive: true });
    h.store.refreshJobs();
    expect(h.store.get(SID)?.job).toBeNull();
  });

  it('uses a job that is already on disk for a session it sees for the first time', async () => {
    const h = harness({ agents: [agent(SID, { id: 'ee725238', kind: 'background' })] });
    const jobDir = join(h.claudeHome, 'jobs', 'ee725238');
    mkdirSync(jobDir, { recursive: true });
    writeFileSync(join(jobDir, 'state.json'), JSON.stringify({ sessionId: SID, state: 'running', detail: 'd', updatedAt: iso(T0) }));

    await h.store.refreshSessions();

    expect(h.store.get(SID)?.job).toEqual({ id: 'ee725238', state: 'running', detail: 'd', result: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The transcript: facts, spawn and prompt events, dedupe
// ---------------------------------------------------------------------------------------------------------------------

// Ruling R48: what a page that shows a transcript needs to know is that the transcript grew, which the summary says by how many bytes of it
// the store has read. It changes with every row that is appended (a row that shows nothing too), and with nothing else.
describe('the growth of a transcript, in the summary', () => {
  it('is the offset of the tailer: 0 before the transcript is read, then the bytes of its complete lines, growing with each row', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(promptRow('first', T0), promptRow('second', T0 + 1000)));
    await h.store.refreshSessions();
    expect(h.store.get(SID)?.transcriptBytes).toBe(0);

    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)?.transcriptBytes).toBe(statSync(path).size);

    appendFileSync(path, jsonl(promptRow('third', T0 + 2000)));
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)?.transcriptBytes).toBe(statSync(path).size);
  });

  it('does not count a last line that is still being written, and counts it when it is finished', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);
    const whole = jsonl(promptRow('first', T0));
    writeFileSync(path, `${whole}{"type":"user","message":{"role":"user","content":"cut of`);
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)?.transcriptBytes).toBe(Buffer.byteLength(whole));

    appendFileSync(path, 'f"}}\n');
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)?.transcriptBytes).toBe(statSync(path).size);
  });

  it('changes the summary, and announces it, for a row that changes nothing else', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(promptRow('first', T0)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    const log = record(h.store);

    appendFileSync(path, jsonl({ type: 'attachment', attachment: { type: 'hook_success' }, timestamp: iso(T0) }));   // nothing a page shows
    h.store.refreshTranscript(SID);

    expect(log.session).toHaveLength(1);
    expect(log.session[0]?.transcriptBytes).toBe(statSync(path).size);
    const before = h.store.get(SID);
    h.store.refreshTranscript(SID);   // nothing was appended: nothing is announced
    expect(h.store.get(SID)).toBe(before);
    expect(log.session).toHaveLength(1);
  });

  it('starts again from the top of a transcript that was replaced by a shorter one', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(promptRow('first', T0), promptRow('second', T0 + 1000), promptRow('third', T0 + 2000)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    const long = h.store.get(SID)?.transcriptBytes ?? 0;

    writeFileSync(path, jsonl(promptRow('only', T0 + 5000)));
    h.store.refreshTranscript(SID);

    expect(h.store.get(SID)?.transcriptBytes).toBe(statSync(path).size);
    expect(h.store.get(SID)?.transcriptBytes).toBeLessThan(long);
  });

  it('is what was saved until the transcript has been read again after a restart, so that it does not fall to 0 and rise again', async () => {
    const dataDir = tempDir();
    const claudeHome = tempDir();
    const path = transcriptPathFor(claudeHome, SID);
    writeFileSync(path, jsonl(promptRow('first', T0), promptRow('second', T0 + 1000)));
    const size = statSync(path).size;
    writeSaved(dataDir, savedSummary(SID, { transcriptBytes: size }));
    const h = harness({ dirs: { claudeHome, dataDir }, agents: [agent(SID)] });
    expect(h.store.get(SID)?.transcriptBytes).toBe(size);

    await h.store.refreshSessions();
    expect(h.store.get(SID)?.transcriptBytes).toBe(size);   // the sources were looked at, the transcript was not

    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)?.transcriptBytes).toBe(size);   // read from the top: the same file, the same offset
  });

  it('is 0 for a file saved by the earlier version, which had no such field', () => {
    const dataDir = tempDir();
    const { transcriptBytes: _left, ...older } = savedSummary(SID);
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    writeFileSync(join(dataDir, 'sessions', `${SID}.json`), JSON.stringify(older));

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    expect(h.store.get(SID)).toMatchObject({ sessionId: SID, transcriptBytes: 0 });
  });

  it('keeps what was saved, and nothing else, of a number that is not a number (a hand-edited file)', () => {
    const dataDir = tempDir();
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    for (const [name, value] of [['text', 'big'], ['nan', null], ['negative', -5], ['float', 12.5]] as const) {
      writeFileSync(join(dataDir, 'sessions', `${name}.json`), JSON.stringify({ ...savedSummary(name), transcriptBytes: value }));
    }

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    expect(h.store.list({ all: true }).map((summary) => [summary.sessionId, summary.transcriptBytes]).toSorted()).toEqual([
      ['float', 12],
      ['nan', 0],
      ['negative', 0],
      ['text', 0],
    ]);
  });
});

describe('the growth of a subagent\'s transcript, in its summary', () => {
  /** A parent transcript with one Agent call, its meta file and (when `rows` is given) the subagent's own transcript. */
  function withSubagent(h: Harness, rows?: object[]): { subagentPath: string; parentPath: string } {
    const parentPath = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(parentPath, jsonl(promptRow('go', T0), agentCallRow('toolu_A', T0 + 1000, 'u2'), agentResultRow('toolu_A', T0 + 2000, { status: 'async_launched', agentId: 'a1' })));
    const subagentsDir = join(dirname(parentPath), SID, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(join(subagentsDir, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'researcher', description: 'Survey', toolUseId: 'toolu_A' }));
    const subagentPath = join(subagentsDir, 'agent-a1.jsonl');
    if (rows !== undefined) writeFileSync(subagentPath, jsonl(...rows));
    return { subagentPath, parentPath };
  }

  const subagentOf = (h: Harness): SubagentSummary => {
    const [subagent] = h.store.get(SID)?.subagents ?? [];
    if (!subagent) throw new Error('the session has no subagent');
    return subagent;
  };

  it('is the offset of the tailer of its own transcript, and grows with it, apart from the session\'s', async () => {
    const h = harness({ agents: [agent(SID)] });
    const { subagentPath, parentPath } = withSubagent(h, [subagentAssistantRow('claude-sonnet-5-5', { input_tokens: 5 }, T0 + 3000)]);
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);
    const first = subagentOf(h).transcriptBytes;
    appendFileSync(subagentPath, jsonl(subagentAssistantRow('claude-sonnet-5-5', { input_tokens: 6 }, T0 + 4000)));
    h.store.refreshTranscript(SID);

    expect(first).toBe(statSync(subagentPath).size - Buffer.byteLength(jsonl(subagentAssistantRow('claude-sonnet-5-5', { input_tokens: 6 }, T0 + 4000))));
    expect(subagentOf(h).transcriptBytes).toBe(statSync(subagentPath).size);
    expect(h.store.get(SID)?.transcriptBytes).toBe(statSync(parentPath).size);   // the parent's own did not move
  });

  it('is null while the subagent has no transcript of its own to read, and 0 for one that is empty', async () => {
    const h = harness({ agents: [agent(SID)] });
    const { subagentPath } = withSubagent(h);   // the meta file names a transcript that is not written yet
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);
    expect(subagentOf(h)).toMatchObject({ transcriptPath: subagentPath, transcriptBytes: 0 });   // a tailer that read nothing

    const bare = harness({ agents: [agent(OTHER, { pid: 41002 })] });
    bare.store.applyHook(hook('SubagentStart', { session_id: OTHER, agent_id: 'h1', agent_type: 'Explore' }));
    await bare.store.refreshSessions();
    expect(bare.store.get(OTHER)?.subagents[0]).toMatchObject({ agentId: 'h1', transcriptPath: null, transcriptBytes: null });   // a subagent known from hooks only
  });

  it('is null for a subagent whose transcript has not been looked for, and null in a file saved by the earlier version', () => {
    const dataDir = tempDir();
    mkdirSync(join(dataDir, 'sessions'), { recursive: true });
    const saved = savedSummary(SID, {
      subagents: [{ toolUseId: 'toolu_1', agentId: 'a1', type: 'researcher', description: '', model: null, effort: null, tokens: null, status: 'done', activity: null, startedAt: 5, finishedAt: 6, transcriptPath: null, transcriptBytes: 321 }],
    });
    writeFileSync(join(dataDir, 'sessions', `${SID}.json`), JSON.stringify(saved));
    const older = { ...saved, sessionId: OTHER, subagents: saved.subagents.map(({ transcriptBytes: _left, ...rest }) => rest) };
    writeFileSync(join(dataDir, 'sessions', `${OTHER}.json`), JSON.stringify(older));

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    expect(h.store.get(SID)?.subagents[0]?.transcriptBytes).toBe(321);
    expect(h.store.get(OTHER)?.subagents[0]?.transcriptBytes).toBeNull();
  });
});

describe('SessionStore.cliVersionOf', () => {
  it('is the version in the registry file of the session', async () => {
    const h = harness({ agents: [agent(SID)] });
    writeRegistry(h.claudeHome, { sessionId: SID, version: '2.1.299' });
    await h.store.refreshSessions();

    expect(h.store.cliVersionOf(SID)).toBe('2.1.299');
  });

  it('follows the registry: a session that is upgraded and started again has the version of its new process', async () => {
    const h = harness({ agents: [agent(SID)] });
    writeRegistry(h.claudeHome, { sessionId: SID, version: '2.1.299' });
    await h.store.refreshSessions();

    writeRegistry(h.claudeHome, { sessionId: SID, version: '2.1.305' });
    await h.store.refreshSessions();

    expect(h.store.cliVersionOf(SID)).toBe('2.1.305');
  });

  it('is null for a session the store does not know, for one with no registry file, and for a file that names no version', async () => {
    const h = harness({ agents: [agent(SID), agent(OTHER, { pid: 41002 })] });
    writeRegistry(h.claudeHome, { sessionId: OTHER, pid: 41002, version: '' });
    h.store.applyHook(hook('SessionStart', { session_id: 'known-from-a-hook-only' }));
    await h.store.refreshSessions();

    expect(h.store.cliVersionOf(SID)).toBeNull();
    expect(h.store.cliVersionOf(OTHER)).toBeNull();
    expect(h.store.cliVersionOf('known-from-a-hook-only')).toBeNull();
    expect(h.store.cliVersionOf('nobody')).toBeNull();
  });
});

// Final minor 7: a transcript whose rows the reader cannot make sense of, or whose assistant rows give it no model, is the first sign that
// the row format has changed. The store says so, once for each session, and does not stop reading.
describe('a transcript that the reader makes little sense of', () => {
  const noModel = (at: number): object => ({ type: 'assistant', timestamp: iso(at), message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } });
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

  async function readOnce(h: Harness, sessionId: string, ...lines: string[]): Promise<void> {
    appendFileSync(transcriptPathFor(h.claudeHome, sessionId), lines.join(''));
    await h.store.refreshSessions();
    h.store.refreshTranscript(sessionId);
  }

  it('says once, for the session, that rows were skipped, with how many, and where the transcript is', async () => {
    const errors = quiet();
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);

    await readOnce(h, SID, jsonl(promptRow('first', T0)), 'this line is not json\n', '[1, 2]\n', jsonl({ no: 'type at all' }));

    expect(errors).toHaveBeenCalledTimes(1);
    const [message] = errors.mock.calls[0] ?? [];
    expect(message).toContain('3 rows');
    expect(message).toContain(SID);
    expect(message).toContain(path);
    expect(message).toMatch(/skipped/);
    expect(h.store.get(SID)?.state).toBeDefined();   // and the transcript is read all the same
    expect(h.store.get(SID)?.transcriptBytes).toBe(statSync(path).size);
  });

  it('does not say it again when more rows are skipped, and says it for another session once as well', async () => {
    const errors = quiet();
    const h = harness({ agents: [agent(SID), agent(OTHER, { pid: 41002 })] });
    await readOnce(h, SID, 'junk one\n');
    expect(errors).toHaveBeenCalledTimes(1);

    await readOnce(h, SID, 'junk two\n', 'junk three\n');
    h.store.refreshTranscript(SID);
    expect(errors).toHaveBeenCalledTimes(1);

    await readOnce(h, OTHER, 'junk\n');
    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors.mock.calls[1]?.[0]).toContain(OTHER);
    await readOnce(h, OTHER, 'more junk\n');
    expect(errors).toHaveBeenCalledTimes(2);
  });

  it('says nothing for a transcript that is read without trouble, a half-written last line and rows of types it does not know included', async () => {
    const errors = quiet();
    const h = harness({ agents: [agent(SID)] });
    const path = placeFixture(h.claudeHome);   // 12 whole rows, an unknown kind of row among them, and a 13th that is cut off

    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)?.transcriptBytes).toBeLessThan(statSync(path).size);   // the cut off line is held back, not skipped
    appendFileSync(path, '"},"type":"attachment"}\n');   // the cut off line is finished: an attachment, a row the board has no use for, and not a trouble
    appendFileSync(path, jsonl({ type: 'some-type-nobody-has-met-yet', x: 1 }));
    h.store.refreshTranscript(SID);

    expect(h.store.get(SID)?.model).toBe('claude-opus-5-5');
    expect(errors).not.toHaveBeenCalled();
  });

  it('says once, for the session, that its assistant rows have no model', async () => {
    const errors = quiet();
    const h = harness({ agents: [agent(SID)] });

    await readOnce(h, SID, jsonl(promptRow('first', T0), noModel(T0 + 1000), noModel(T0 + 2000)));

    expect(errors).toHaveBeenCalledTimes(1);
    const [message] = errors.mock.calls[0] ?? [];
    expect(message).toContain(SID);
    expect(message).toMatch(/no model/);
    await readOnce(h, SID, jsonl(noModel(T0 + 3000)));
    expect(errors).toHaveBeenCalledTimes(1);
    expect(h.store.get(SID)?.model).toBeNull();
  });

  it('says nothing about the model of a transcript that has none yet, of one whose assistant rows have it, and of one with only API errors and synthetic rows', async () => {
    const errors = quiet();
    const withModel = harness({ agents: [agent(SID)] });
    await readOnce(withModel, SID, jsonl(promptRow('first', T0)));   // no assistant row at all
    await readOnce(withModel, SID, jsonl(subagentAssistantRow('claude-opus-5-5', { input_tokens: 1 }, T0 + 1000, { isSidechain: false })));
    const hollow = harness({ agents: [agent(OTHER, { pid: 41002 })] });
    await readOnce(
      hollow,
      OTHER,
      jsonl(
        { type: 'assistant', isApiErrorMessage: true, timestamp: iso(T0), message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] } },
        { type: 'assistant', timestamp: iso(T0 + 1000), message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } },
      ),
    );

    expect(errors).not.toHaveBeenCalled();
    expect(withModel.store.get(SID)?.model).toBe('claude-opus-5-5');
  });

  it('says both things when both are true, each once', async () => {
    const errors = quiet();
    const h = harness({ agents: [agent(SID)] });

    await readOnce(h, SID, 'junk\n', jsonl(noModel(T0)));
    await readOnce(h, SID, 'more junk\n', jsonl(noModel(T0 + 1000)));

    expect(errors.mock.calls.map(([message]) => String(message).includes('skipped') ? 'skipped' : 'model').toSorted()).toEqual(['model', 'skipped']);
  });
});

describe('SessionStore.refreshTranscript', () => {
  it('emits exactly one spawn (type researcher, the prompt from the tool_use input) and one prompt for the Task 4 fixture', async () => {
    const h = harness({ agents: [agent(SID)] });
    placeFixture(h.claudeHome);
    await h.store.refreshSessions();
    const log = record(h.store);

    h.store.refreshTranscript(SID);

    // each event carries the version of the Claude Code that wrote the transcript row it was found in
    expect(log.prompt).toEqual([{ sessionId: SID, text: FIXTURE_PROMPT, at: Date.parse('2026-09-24T08:03:41.120Z'), version: '2.1.281' }]);
    expect(log.spawn).toHaveLength(1);
    expect(log.spawn[0]).toEqual({
      sessionId: SID,
      prompt: FIXTURE_AGENT_PROMPT,
      version: '2.1.281',
      subagent: {
        toolUseId: FIXTURE_AGENT_CALL,
        agentId: FIXTURE_AGENT_ID,
        type: 'researcher',
        description: 'Survey hydrate retry behaviour',
        model: 'claude-sonnet-5-5',
        effort: null,
        tokens: null,
        status: 'done',
        activity: null,
        startedAt: Date.parse('2026-09-24T08:03:52.640Z'),
        finishedAt: Date.parse('2026-09-24T08:03:53.281Z'),
        transcriptPath: null,
        transcriptBytes: null,
      },
    });
  });

  it('announces the prompt and the spawn before the session change they are part of', async () => {
    const h = harness({ agents: [agent(SID)] });
    placeFixture(h.claudeHome);
    await h.store.refreshSessions();
    const order: string[] = [];
    h.store.on('prompt', () => order.push('prompt'));
    h.store.on('spawn', () => order.push('spawn'));
    h.store.on('session', () => order.push('session'));

    h.store.refreshTranscript(SID);

    expect(order).toEqual(['prompt', 'spawn', 'session']);
  });

  it('emits nothing for a second refresh when no bytes were appended', async () => {
    const h = harness({ agents: [agent(SID)] });
    placeFixture(h.claudeHome);
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    const log = record(h.store);

    h.store.refreshTranscript(SID);
    h.store.refreshTranscript(SID);

    expect(log.prompt).toEqual([]);
    expect(log.spawn).toEqual([]);
    expect(log.session).toEqual([]);
  });

  it('takes title, model, effort, context size, activity and the pending question from the facts', async () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    const path = placeFixture(h.claudeHome);
    await h.store.refreshSessions();
    const log = record(h.store);

    h.store.refreshTranscript(SID);

    expect(log.session.at(-1)).toEqual(h.store.get(SID));
    expect(h.store.get(SID)).toMatchObject({
      title: 'Plan the orchestrator retry fix',
      model: 'claude-opus-5-5',
      effort: 'high',
      tokens: { context: 3 + 905 + 18_652, windowSize: 1_000_000, windowSource: 'model' },
      activity: 'Asking you: Orch fix',
      state: 'waiting', // alive and idle with an AskUserQuestion that has no result yet
      transcriptPath: path,
    });
    expect(h.store.get(SID)?.subagents).toHaveLength(1);
  });

  it('shows the agents list startedAt as updatedAt while the transcript is older than that', async () => {
    const h = harness({ agents: [agent(SID)] });
    placeFixture(h.claudeHome);
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);

    expect(h.store.get(SID)?.updatedAt).toBe(T0 - HOUR);
  });

  it('finds the transcript under <claudeHome>/projects/*/<sessionId>.jsonl and stores its path', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = placeFixture(h.claudeHome);
    await h.store.refreshSessions();
    expect(h.store.get(SID)?.transcriptPath).toBeNull();

    h.store.refreshTranscript(SID);

    expect(h.store.get(SID)?.transcriptPath).toBe(path);
  });

  it('does nothing for a session without a transcript, and retries the search on the next refresh', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();
    const log = record(h.store);

    expect(() => h.store.refreshTranscript(SID)).not.toThrow();
    expect(log.session).toEqual([]);

    // a new session's transcript appears a moment after it starts
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(promptRow('first words', T0)));
    h.store.refreshTranscript(SID);

    expect(h.store.get(SID)?.transcriptPath).toBe(path);
    expect(log.prompt.map((p) => p.text)).toEqual(['first words']);
  });

  it('does nothing for a session it does not know', () => {
    const h = harness();

    expect(() => h.store.refreshTranscript('nope')).not.toThrow();
  });

  it('prefers the transcript path a hook reported over a search of the projects directory', async () => {
    const h = harness({ agents: [agent(SID)] });
    placeFixture(h.claudeHome); // would be found by the search
    const reported = projectPath(h.claudeHome, 'reported.jsonl');
    writeFileSync(reported, jsonl(promptRow('from the reported file', T0)));
    await h.store.refreshSessions();
    h.store.applyHook(hook('SessionStart', { transcript_path: reported }));
    const log = record(h.store);

    h.store.refreshTranscript(SID);

    expect(h.store.get(SID)?.transcriptPath).toBe(reported);
    expect(log.prompt.map((p) => p.text)).toEqual(['from the reported file']);
  });

  it('starts reading the transcript a hook reports when it is a different file from the one found by searching', async () => {
    const h = harness({ agents: [agent(SID)] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('from the searched file', T0)));
    await h.store.refreshSessions();
    const log = record(h.store);
    h.store.refreshTranscript(SID);

    const reported = projectPath(h.claudeHome, 'reported.jsonl');
    writeFileSync(reported, jsonl(promptRow('from the reported file', T0 + 1000)));
    h.store.applyHook(hook('SessionStart', { transcript_path: reported }));
    h.store.refreshTranscript(SID);

    expect(log.prompt.map((p) => p.text)).toEqual(['from the searched file', 'from the reported file']);
    expect(h.store.get(SID)?.transcriptPath).toBe(reported);
  });

  it('reads the transcript path a saved summary carried, even where the projects directory has no such file', async () => {
    const dataDir = tempDir();
    const elsewhere = join(tempDir(), 'kept.jsonl');
    writeFileSync(elsewhere, jsonl(promptRow('remembered path', T0)));
    writeSaved(dataDir, savedSummary(SID, { transcriptPath: elsewhere }));
    const h = harness({ dirs: { claudeHome: tempDir(), dataDir }, agents: [agent(SID)] });
    await h.store.refreshSessions();
    const log = record(h.store);

    h.store.refreshTranscript(SID);

    expect(log.prompt.map((p) => p.text)).toEqual(['remembered path']);
    expect(h.store.get(SID)?.transcriptPath).toBe(elsewhere);
  });

  it('reads only what was appended, and emits a prompt that arrives later exactly once', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(promptRow('one', T0)));
    await h.store.refreshSessions();
    const log = record(h.store);
    h.store.refreshTranscript(SID);

    appendFileSync(path, jsonl(promptRow('two', T0 + 1000)));
    h.store.refreshTranscript(SID);
    h.store.refreshTranscript(SID);

    expect(log.prompt.map((p) => p.text)).toEqual(['one', 'two']);
    expect(h.store.get(SID)?.activity).toBe(''); // prompts are not activity
  });

  it('uses the model window size for a configured model and the default window for any other', async () => {
    const h = harness({ agents: [agent(SID), agent(OTHER, { pid: 41002 })] });
    const usage = { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 900 };
    const row = (model: string): object => ({ type: 'assistant', message: { model, role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage }, effort: 'low' });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(row('claude-sonnet-5-5')));
    writeFileSync(transcriptPathFor(h.claudeHome, OTHER), jsonl(row('claude-mystery-1')));
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);
    h.store.refreshTranscript(OTHER);

    expect(h.store.get(SID)).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'low', tokens: { context: 1000, windowSize: 1_000_000, windowSource: 'model' } });
    expect(h.store.get(OTHER)).toMatchObject({ model: 'claude-mystery-1', tokens: { context: 1000, windowSize: 200_000, windowSource: 'default' } });
  });

  it('measures a session with no model yet against the default window', async () => {
    const h = harness({ agents: [agent(SID)] });
    await h.store.refreshSessions();

    expect(h.store.get(SID)?.tokens).toEqual({ context: 0, windowSize: 200_000, windowSource: 'default' });
  });

  it('finds the window by the exact model id, then by the id without a trailing date, else the default', async () => {
    const cases = [
      ['claude-opus-5-5', 500_000, 'model'], // the exact id
      ['claude-opus-5-5-20260101', 500_000, 'model'], // a dated id uses the entry of the undated one
      ['claude-opus-5', 123_000, 'default'], // a shorter id is not a match
      ['claude-opus-5-5-2026010', 123_000, 'default'], // 7 digits are not a date suffix
      ['claude-opus-5-5-202601011', 123_000, 'default'], // nor are 9
      ['claude-opus-5-5-20260101-20260202', 123_000, 'default'], // only one trailing date is taken off
      ['toString', 123_000, 'default'],
      ['default', 123_000, 'default'],
      ['default-20251001', 123_000, 'default'], // the default entry is not a model's entry, dated or not
    ] as const;
    const ids = cases.map((_case, i) => `model-${String(i)}`);
    const h = harness({
      agents: ids.map((id, i) => agent(id, { pid: 100 + i })),
      config: { contextWindow: { default: 123_000, 'claude-opus-5-5': 500_000 } },
    });
    cases.forEach(([model], i) => {
      const row = { type: 'assistant', message: { model, role: 'assistant', content: [] } };
      writeFileSync(transcriptPathFor(h.claudeHome, ids[i] as string), jsonl(row));
    });
    await h.store.refreshSessions();

    cases.forEach(([model, size, source], i) => {
      h.store.refreshTranscript(ids[i] as string);
      expect(h.store.get(ids[i] as string)?.tokens, model).toMatchObject({ windowSize: size, windowSource: source });
    });
  });

  it('measures a session on a dated model id (claude-haiku-4-5-20251001) against the entry of the undated id, and shows the dated id', async () => {
    const h = harness({ agents: [agent(SID)], config: { contextWindow: { default: 123_000, 'claude-haiku-4-5': 200_000 } } });
    const usage = { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 900 };
    const row = { type: 'assistant', message: { model: 'claude-haiku-4-5-20251001', role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage }, effort: 'low' };
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(row));
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);

    // The window comes from the haiku-4-5 entry (200,000, not the 123,000 default) and the model is shown exactly as written.
    expect(h.store.get(SID)).toMatchObject({
      model: 'claude-haiku-4-5-20251001',
      tokens: { context: 1000, windowSize: 200_000, windowSource: 'model' },
    });
  });

  describe('subagent metadata that shows up without new transcript rows', () => {
    it('merges a subagent transcript path and agent id that appear after the rows were read, emitting no spawn or prompt', async () => {
      const h = harness({ agents: [agent(SID)] });
      const path = transcriptPathFor(h.claudeHome, SID);
      writeFileSync(path, jsonl(promptRow('go', T0), agentCallRow('toolu_A', T0 + 1000, 'u2')));
      await h.store.refreshSessions();
      h.store.refreshTranscript(SID);
      expect(h.store.get(SID)?.subagents).toMatchObject([{ toolUseId: 'toolu_A', agentId: null, transcriptPath: null, status: 'running' }]);
      const log = record(h.store);

      const subagentsDir = join(dirname(path), SID, 'subagents');
      mkdirSync(subagentsDir, { recursive: true });
      writeFileSync(join(subagentsDir, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'researcher', description: 'Survey', toolUseId: 'toolu_A' }));
      h.store.refreshTranscript(SID); // no new rows

      expect(h.store.get(SID)?.subagents).toMatchObject([{ toolUseId: 'toolu_A', agentId: 'a1', transcriptPath: join(subagentsDir, 'agent-a1.jsonl') }]);
      expect(log.session).toHaveLength(1);
      expect(log.spawn).toEqual([]);
      expect(log.prompt).toEqual([]);
    });
  });
});

describe('SessionStore: spawn and prompt events are not repeated', () => {
  it('does not emit a prompt or an Agent call again when a later batch repeats rows (context compaction rewrites them)', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(promptRow('Fix the bug', T0, 'u1'), agentCallRow('toolu_A', T0 + 1000, 'u2')));
    await h.store.refreshSessions();
    const log = record(h.store);
    h.store.refreshTranscript(SID);
    expect(log.prompt).toHaveLength(1);
    expect(log.spawn).toHaveLength(1);

    // The same rows again, with new uuids but the same timestamps and message ids, then one genuinely new prompt.
    appendFileSync(
      path,
      jsonl(promptRow('Fix the bug', T0, 'u1-rewritten'), agentCallRow('toolu_A', T0 + 1000, 'u2-rewritten'), promptRow('Next thing', T0 + 5000, 'u3')),
    );
    h.store.refreshTranscript(SID);

    expect(log.prompt.map((p) => p.text)).toEqual(['Fix the bug', 'Next thing']);
    expect(log.spawn.map((s) => s.subagent.toolUseId)).toEqual(['toolu_A']);
  });

  it('still emits a repeated prompt text when it was typed again at another time', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(promptRow('continue', T0)));
    await h.store.refreshSessions();
    const log = record(h.store);
    h.store.refreshTranscript(SID);

    appendFileSync(path, jsonl(promptRow('continue', T0 + 60_000)));
    h.store.refreshTranscript(SID);

    expect(log.prompt.map((p) => p.at)).toEqual([T0, T0 + 60_000]);
  });

  it('tells long prompts apart by their whole text, not by their start or their length', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);
    const long = (last: string): string => `${'x'.repeat(4000)}${last}`;
    writeFileSync(path, jsonl(promptRow(long('A'), T0)));
    await h.store.refreshSessions();
    const log = record(h.store);
    h.store.refreshTranscript(SID);

    // The same long prompt again (compaction), then one that differs only in its last character, at the same time.
    appendFileSync(path, jsonl(promptRow(long('A'), T0, 'again'), promptRow(long('B'), T0, 'other')));
    h.store.refreshTranscript(SID);

    expect(log.prompt.map((p) => p.text.slice(-1))).toEqual(['A', 'B']);
  });

  it('dedupes per session: two sessions may carry the same prompt and Agent call', async () => {
    const h = harness({ agents: [agent(SID), agent(OTHER, { pid: 41002 })] });
    for (const id of [SID, OTHER]) writeFileSync(transcriptPathFor(h.claudeHome, id), jsonl(promptRow('same words', T0), agentCallRow('toolu_A', T0 + 1, 'u')));
    await h.store.refreshSessions();
    const log = record(h.store);

    h.store.refreshTranscript(SID);
    h.store.refreshTranscript(OTHER);

    expect(log.prompt.map((p) => p.sessionId)).toEqual([SID, OTHER]);
    expect(log.spawn.map((s) => s.sessionId)).toEqual([SID, OTHER]);
  });

  it('remembers the most recent 5,000 prompts per session and forgets older ones', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = transcriptPathFor(h.claudeHome, SID);
    const rows = Array.from({ length: 5001 }, (_unused, i) => promptRow(`prompt ${String(i)}`, T0 + i));
    writeFileSync(path, jsonl(...rows));
    await h.store.refreshSessions();
    const log = record(h.store);
    h.store.refreshTranscript(SID);
    expect(log.prompt).toHaveLength(5001);

    // The oldest key was evicted to keep 5,000; the newest ones are still remembered.
    appendFileSync(path, jsonl(rows[1], rows[5000], rows[4000], rows[0]));
    h.store.refreshTranscript(SID);

    expect(log.prompt.slice(5001).map((p) => p.text)).toEqual(['prompt 0']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Amendment 1: exact model, effort and context window for sessions and subagents
// ---------------------------------------------------------------------------------------------------------------------

describe('Amendment 1: subagent model, effort and tokens', () => {
  const USAGE = { input_tokens: 10, cache_creation_input_tokens: 5000, cache_read_input_tokens: 20_000, output_tokens: 7 };

  /** A parent transcript with one Agent call (and its result), its meta file and the subagent's own transcript. */
  function withSubagent(
    h: Harness,
    options: { subagentRows?: object[]; resolvedModel?: string; inputModel?: string; result?: boolean } = {},
  ): { subagentPath: string; parentPath: string } {
    const parentPath = transcriptPathFor(h.claudeHome, SID);
    const call = agentCallRow('toolu_A', T0 + 1000, 'u2', options.inputModel === undefined ? {} : { model: options.inputModel });
    const rows: object[] = [promptRow('go', T0), call];
    if (options.result !== false) {
      rows.push(agentResultRow('toolu_A', T0 + 2000, { status: 'async_launched', agentId: 'a1', ...(options.resolvedModel ? { resolvedModel: options.resolvedModel } : {}) }));
    }
    writeFileSync(parentPath, jsonl(...rows));
    const subagentsDir = join(dirname(parentPath), SID, 'subagents');
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(join(subagentsDir, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'researcher', description: 'Survey', toolUseId: 'toolu_A' }));
    const subagentPath = join(subagentsDir, 'agent-a1.jsonl');
    writeFileSync(subagentPath, options.subagentRows ? jsonl(...options.subagentRows) : '');
    return { subagentPath, parentPath };
  }

  const subagentOf = (h: Harness): SubagentSummary => {
    const [subagent] = h.store.get(SID)?.subagents ?? [];
    if (!subagent) throw new Error('the session has no subagent');
    return subagent;
  };

  it('fills the exact model id, effort and tokens from the subagent transcript, measured against the model window', async () => {
    const h = harness({ agents: [agent(SID)] });
    const { subagentPath } = withSubagent(h, {
      subagentRows: [subagentAssistantRow('claude-sonnet-5-5', USAGE, T0 + 3000, { effort: 'high' })],
      resolvedModel: 'claude-haiku-4-5',
      inputModel: 'sonnet',
    });
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);

    expect(subagentOf(h)).toMatchObject({
      toolUseId: 'toolu_A',
      agentId: 'a1',
      transcriptPath: subagentPath,
      model: 'claude-sonnet-5-5', // the subagent's own last assistant row beats the parent's resolvedModel and the input alias
      effort: 'high',
      tokens: { context: 10 + 5000 + 20_000, windowSize: 1_000_000, windowSource: 'model' },
    });
  });

  it('reports windowSource "default" for a model that has no entry in the config map', async () => {
    const h = harness({ agents: [agent(SID)] });
    withSubagent(h, { subagentRows: [subagentAssistantRow('claude-mystery-9', USAGE, T0 + 3000, { effort: 'low' })] });
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);

    expect(subagentOf(h)).toMatchObject({
      model: 'claude-mystery-9',
      effort: 'low',
      tokens: { context: 25_010, windowSize: 200_000, windowSource: 'default' },
    });
  });

  it('measures a subagent on a dated model id against the entry of the undated id, and shows the dated id', async () => {
    const h = harness({ agents: [agent(SID)], config: { contextWindow: { default: 123_000, 'claude-haiku-4-5': 200_000 } } });
    withSubagent(h, { subagentRows: [subagentAssistantRow('claude-haiku-4-5-20251001', USAGE, T0 + 3000, { effort: 'low' })] });
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);

    expect(subagentOf(h)).toMatchObject({
      model: 'claude-haiku-4-5-20251001',
      effort: 'low',
      tokens: { context: 25_010, windowSize: 200_000, windowSource: 'model' },
    });
  });

  it('takes effort from perTurnEffort when the row has no top-level effort', async () => {
    const h = harness({ agents: [agent(SID)] });
    withSubagent(h, { subagentRows: [subagentAssistantRow('claude-sonnet-5-5', USAGE, T0 + 3000, { perTurnEffort: 'xhigh' })] });
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);

    expect(subagentOf(h).effort).toBe('xhigh');
  });

  it('uses the last assistant row of the subagent for model and tokens, and follows appended rows', async () => {
    const h = harness({ agents: [agent(SID)] });
    const { subagentPath } = withSubagent(h, { subagentRows: [subagentAssistantRow('claude-sonnet-5-5', USAGE, T0 + 3000, { effort: 'high' })] });
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    const log = record(h.store);

    appendFileSync(subagentPath, jsonl(subagentAssistantRow('claude-opus-5-5', { input_tokens: 100, cache_read_input_tokens: 60_000 }, T0 + 4000, { effort: 'max' })));
    h.store.refreshTranscript(SID); // the parent transcript has no new rows; the subagent file does

    expect(subagentOf(h)).toMatchObject({ model: 'claude-opus-5-5', effort: 'max', tokens: { context: 60_100, windowSize: 1_000_000, windowSource: 'model' } });
    expect(log.session).toHaveLength(1);
    expect(log.spawn).toEqual([]);
    expect(log.prompt).toEqual([]);

    h.store.refreshTranscript(SID); // nothing appended: nothing emitted
    expect(log.session).toHaveLength(1);
  });

  describe('model precedence when the subagent transcript has no assistant row yet', () => {
    it('falls back to the parent transcript resolvedModel', async () => {
      const h = harness({ agents: [agent(SID)] });
      withSubagent(h, { resolvedModel: 'claude-haiku-4-5', inputModel: 'sonnet' });
      await h.store.refreshSessions();

      h.store.refreshTranscript(SID);

      expect(subagentOf(h)).toMatchObject({ model: 'claude-haiku-4-5', effort: null, tokens: null });
    });

    it('then to the Agent tool_use input.model', async () => {
      const h = harness({ agents: [agent(SID)] });
      withSubagent(h, { inputModel: 'sonnet' });
      await h.store.refreshSessions();

      h.store.refreshTranscript(SID);

      expect(subagentOf(h)).toMatchObject({ model: 'sonnet', effort: null, tokens: null });
    });

    it('then to null', async () => {
      const h = harness({ agents: [agent(SID)] });
      withSubagent(h);
      await h.store.refreshSessions();

      h.store.refreshTranscript(SID);

      expect(subagentOf(h)).toMatchObject({ model: null, effort: null, tokens: null });
    });
  });

  it('keeps tokens null until the subagent has an assistant row with usage', async () => {
    const h = harness({ agents: [agent(SID)] });
    const { subagentPath } = withSubagent(h, { subagentRows: [subagentAssistantRow('claude-sonnet-5-5', undefined, T0 + 3000, { effort: 'high' })] });
    await h.store.refreshSessions();

    h.store.refreshTranscript(SID);
    expect(subagentOf(h)).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high', tokens: null });

    appendFileSync(subagentPath, jsonl(subagentAssistantRow('claude-sonnet-5-5', USAGE, T0 + 4000, { effort: 'high' })));
    h.store.refreshTranscript(SID);
    expect(subagentOf(h).tokens).toMatchObject({ context: 25_010 });
  });

  it('shows the subagent facts activity when no hook line is set, and the hook line when there is one', async () => {
    const h = harness({ agents: [agent(SID)] });
    withSubagent(h, { subagentRows: [subagentAssistantRow('claude-sonnet-5-5', USAGE, T0 + 3000)] });
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    expect(subagentOf(h).activity).toBe('Reading the retry code');

    h.store.applyHook(hook('PreToolUse', { agent_id: 'a1', agent_type: 'researcher', tool_name: 'Bash', tool_input: { description: 'List files' } }));
    expect(subagentOf(h).activity).toBe('Running Bash: List files');

    h.store.applyHook(hook('PostToolUse', { agent_id: 'a1', agent_type: 'researcher', tool_name: 'Bash' }));
    expect(subagentOf(h).activity).toBe('Reading the retry code');
  });

  it('tails the transcript a SubagentStop hook reports for a subagent the parent transcript does not know', async () => {
    const h = harness({ agents: [agent(SID)] });
    const path = projectPath(h.claudeHome, 'agent-zz9.jsonl');
    writeFileSync(path, jsonl(subagentAssistantRow('claude-opus-5-5', USAGE, T0 + 3000, { effort: 'medium' })));
    await h.store.refreshSessions();

    h.store.applyHook(hook('SubagentStart', { agent_id: 'zz9', agent_type: 'Explore' }));
    h.store.applyHook(hook('SubagentStop', { agent_id: 'zz9', agent_type: 'Explore', agent_transcript_path: path }));
    expect(subagentOf(h)).toMatchObject({ transcriptPath: path, model: null, tokens: null }); // not read yet: that happens in refreshTranscript

    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('go', T0))); // a parent transcript to tail
    h.store.refreshTranscript(SID);

    expect(subagentOf(h)).toMatchObject({
      toolUseId: 'hook:zz9',
      agentId: 'zz9',
      model: 'claude-opus-5-5',
      effort: 'medium',
      tokens: { context: 25_010, windowSize: 1_000_000, windowSource: 'model' },
    });
  });

  it('tolerates a subagent transcript that does not exist yet', async () => {
    const h = harness({ agents: [agent(SID)] });
    const { subagentPath } = withSubagent(h);
    rmSync(subagentPath);
    await h.store.refreshSessions();

    expect(() => h.store.refreshTranscript(SID)).not.toThrow();
    expect(subagentOf(h)).toMatchObject({ model: null, tokens: null });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// applyHook
// ---------------------------------------------------------------------------------------------------------------------

describe('SessionStore.applyHook', () => {
  describe('PreToolUse', () => {
    it('sets the running line and stores the transcript path of the session', () => {
      const h = harness();
      const transcript = projectPath(h.claudeHome, 't.jsonl');

      h.store.applyHook({
        event: 'PreToolUse',
        receivedAt: T0,
        payload: {
          session_id: 's1',
          cwd: '/Users/meet/workspace/Backend/x',
          transcript_path: transcript,
          tool_name: 'Bash',
          tool_input: { description: 'List files' },
        },
      });

      expect(h.store.get('s1')).toMatchObject({
        sessionId: 's1',
        activity: 'Running Bash: List files',
        transcriptPath: transcript,
        cwd: '/Users/meet/workspace/Backend/x',
        repo: 'Backend/x',
      });
    });

    it.each([
      ['Bash with a description', 'Bash', { description: 'List files', command: 'ls' }, 'Running Bash: List files'],
      ['Bash with only a command', 'Bash', { command: 'ls -la' }, 'Running Bash: ls -la'],
      ['Bash with only a long, multi-line command', 'Bash', { command: `cd /repo\n${'x'.repeat(100)}` }, `Running Bash: cd /repo ${'x'.repeat(59 - 'cd /repo '.length)}…`],
      ['NotebookEdit', 'NotebookEdit', { notebook_path: '/repo/e.ipynb', new_source: 'x' }, 'Running NotebookEdit: /repo/e.ipynb'],
      ['Agent', 'Agent', { description: 'Survey the retry code', prompt: 'p' }, 'Running Agent: Survey the retry code'],
      ['Read', 'Read', { file_path: '/repo/a.ts' }, 'Running Read: /repo/a.ts'],
      ['Edit', 'Edit', { file_path: '/repo/b.ts', old_string: 'a', new_string: 'b' }, 'Running Edit: /repo/b.ts'],
      ['Write', 'Write', { file_path: '/repo/c.ts', content: '' }, 'Running Write: /repo/c.ts'],
      ['MultiEdit', 'MultiEdit', { file_path: '/repo/d.ts', edits: [] }, 'Running MultiEdit: /repo/d.ts'],
      ['any other tool', 'Grep', { pattern: 'x', path: '/a' }, 'Running Grep'],
      ['an MCP tool', 'mcp__claude-in-chrome__navigate', { url: 'https://example.com' }, 'Running mcp__claude-in-chrome__navigate'],
      ['a tool_input that is not an object', 'Read', 'oops', 'Running Read'],
      ['a description that is not text', 'Bash', { description: 7 }, 'Running Bash'],
      ['a multi-line description', 'Bash', { description: 'First line\nsecond   line' }, 'Running Bash: First line second line'],
    ])('describes %s', (_label, toolName, toolInput, expected) => {
      const h = harness();

      h.store.applyHook(hook('PreToolUse', { tool_name: toolName, tool_input: toolInput }));

      expect(h.store.get(SID)?.activity).toBe(expected);
    });

    it('is ignored when it names no tool', () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart'));

      h.store.applyHook(hook('PreToolUse', { tool_input: { description: 'x' } }));

      expect(h.store.get(SID)?.activity).toBe('Session started');
    });

    it('puts the line on the subagent, not on the session, when the event carries an agent_id', () => {
      const h = harness();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/main.ts' } }));

      h.store.applyHook(
        hook('PreToolUse', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Bash', tool_input: { description: 'List files' } }, T0 + 1000),
      );

      const summary = h.store.get(SID);
      expect(summary?.activity).toBe('Running Read: /main.ts');
      expect(summary?.subagents).toEqual([
        {
          toolUseId: 'hook:a1',
          agentId: 'a1',
          type: 'Explore',
          description: '',
          model: null,
          effort: null,
          tokens: null,
          status: 'running',
          activity: 'Running Bash: List files',
          startedAt: T0 + 1000,
          finishedAt: null,
          transcriptPath: null,
          transcriptBytes: null,
        },
      ]);
    });

    it('does not store the parent transcript_path of a subagent tool event on the subagent', () => {
      const h = harness();
      const parent = projectPath(h.claudeHome, 'parent.jsonl');

      h.store.applyHook(hook('PreToolUse', { agent_id: 'a1', agent_type: 'Explore', transcript_path: parent, tool_name: 'Read', tool_input: { file_path: '/a' } }));

      const summary = h.store.get(SID);
      expect(summary?.transcriptPath).toBe(parent); // it is the session's transcript
      expect(summary?.subagents[0]?.transcriptPath).toBeNull();
    });

    it('keeps the first transcript path the session was given', () => {
      const h = harness();
      const first = projectPath(h.claudeHome, 'first.jsonl');
      h.store.applyHook(hook('PreToolUse', { transcript_path: first, tool_name: 'Read' }));

      h.store.applyHook(hook('PreToolUse', { transcript_path: projectPath(h.claudeHome, 'second.jsonl'), tool_name: 'Read' }));
      h.store.applyHook(hook('PreToolUse', { transcript_path: '', tool_name: 'Read' }));

      expect(h.store.get(SID)?.transcriptPath).toBe(first);
    });
  });

  // Final minor 5: the path a hook reports is the file the store opens and reads, and what the transcript routes serve, and a hook is a POST
  // that anything on the machine can make. Claude Code keeps its transcripts in <claudeHome>/projects/, so a path anywhere else is not one.
  describe('the transcript paths a hook reports', () => {
    const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

    /** What is not a path under the projects directory, each as a function of the claudeHome of the harness. */
    const NOT_UNDER_PROJECTS: [string, (claudeHome: string) => string][] = [
      ['a path in another directory', () => join(tempDir(), 'transcript.jsonl')],
      ['a path in the claudeHome, beside the projects directory', (claudeHome) => join(claudeHome, 'settings.json')],
      ['a relative path', () => 'projects/-y/transcript.jsonl'],
      ['a path that leaves the projects directory by ..', (claudeHome) => `${join(claudeHome, 'projects')}/-y/../../settings.json`],
      ['a path in a directory whose name only begins like projects', (claudeHome) => `${join(claudeHome, 'projects')}-old/-y/transcript.jsonl`],
      ['the projects directory itself', (claudeHome) => join(claudeHome, 'projects')],
    ];

    it.each(NOT_UNDER_PROJECTS)('ignores %s, and goes on with the rest of the event', (_, pathFor) => {
      quiet();
      const h = harness();

      h.store.applyHook(hook('PreToolUse', { transcript_path: pathFor(h.claudeHome), tool_name: 'Bash', tool_input: { description: 'List files' } }));

      expect(h.store.get(SID)).toMatchObject({ activity: 'Running Bash: List files', transcriptPath: null });
    });

    it('does not read the file at such a path: its rows are not announced, and nothing of it is shown', async () => {
      quiet();
      const h = harness({ agents: [agent(SID)] });
      const outside = join(tempDir(), 'transcript.jsonl');
      writeFileSync(outside, jsonl(promptRow('from a file that is not a transcript', T0)));
      await h.store.refreshSessions();
      const log = record(h.store);

      h.store.applyHook(hook('SessionStart', { transcript_path: outside }));
      h.store.refreshTranscript(SID);

      expect(log.prompt).toEqual([]);
      expect(h.store.get(SID)).toMatchObject({ transcriptPath: null, transcriptBytes: 0 });
    });

    it('says so once for the session, on one line that holds the session, the path as text and the directory it should be under', () => {
      const errors = quiet();
      const h = harness();
      const path = '/etc/passwd\n[taskmaster] a line that is not ours';

      h.store.applyHook(hook('PreToolUse', { transcript_path: path, tool_name: 'Read' }));
      h.store.applyHook(hook('PreToolUse', { transcript_path: path, tool_name: 'Read' }));
      h.store.applyHook(hook('PostToolUse', { transcript_path: '/etc/hosts', tool_name: 'Read' }));

      expect(errors).toHaveBeenCalledTimes(1);
      const message = String(errors.mock.calls[0]?.[0]);
      expect(message).toContain(SID);
      expect(message).toContain(JSON.stringify(path));
      expect(message).toContain(join(h.claudeHome, 'projects'));
      expect(message).not.toContain('\n');

      h.store.applyHook(hook('PreToolUse', { session_id: OTHER, transcript_path: '/etc/hosts', tool_name: 'Read' }));
      expect(errors).toHaveBeenCalledTimes(2);
      expect(String(errors.mock.calls[1]?.[0])).toContain(OTHER);
    });

    it('keeps the line short whatever it was given: a session id or a path of any length is cut', () => {
      const errors = quiet();
      const h = harness();

      h.store.applyHook(hook('PreToolUse', { session_id: 's'.repeat(5_000), transcript_path: `/${'p'.repeat(5_000)}`, tool_name: 'Read' }));

      expect(errors).toHaveBeenCalledTimes(1);
      expect(String(errors.mock.calls[0]?.[0]).length).toBeLessThan(800);
    });

    it('does not say a word about a path that is under the projects directory', () => {
      const errors = quiet();
      const h = harness();

      h.store.applyHook(hook('SessionStart', { transcript_path: projectPath(h.claudeHome, 'a.jsonl') }));
      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'Explore', agent_transcript_path: projectPath(h.claudeHome, 'sub', 'agent-a1.jsonl') }));

      expect(errors).not.toHaveBeenCalled();
    });

    it('takes a path under the projects directory that comes after one it ignored', () => {
      quiet();
      const h = harness();
      const path = projectPath(h.claudeHome, 'transcript.jsonl');

      h.store.applyHook(hook('SessionStart', { transcript_path: '/etc/passwd' }));
      expect(h.store.get(SID)?.transcriptPath).toBeNull();
      h.store.applyHook(hook('PreToolUse', { transcript_path: path, tool_name: 'Read' }));

      expect(h.store.get(SID)?.transcriptPath).toBe(path);
    });

    it('keeps the path that is under the projects directory in its normal form: it is the path that was checked that is opened', () => {
      const h = harness();
      const path = projectPath(h.claudeHome, 'transcript.jsonl');

      // (written out, because `join` would work the dots out itself)
      h.store.applyHook(hook('SessionStart', { transcript_path: `${dirname(path)}/../-z/../-y/./transcript.jsonl` }));

      expect(h.store.get(SID)?.transcriptPath).toBe(path);
    });

    it('ignores the agent_transcript_path of a SubagentStop in the same way, and still marks the subagent done', () => {
      const errors = quiet();
      const h = harness();
      h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }, T0));

      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'Explore', agent_transcript_path: '/etc/passwd', transcript_path: '/etc/hosts' }, T0 + 9000));

      expect(h.store.get(SID)).toMatchObject({ transcriptPath: null });
      expect(h.store.get(SID)?.subagents[0]).toMatchObject({ agentId: 'a1', status: 'done', finishedAt: T0 + 9000, transcriptPath: null });
      expect(errors).toHaveBeenCalledTimes(1);   // one line for the session, though two of its paths were wrong
    });

    it('takes the agent_transcript_path under the projects directory when the transcript_path of the same event is not', () => {
      quiet();
      const h = harness();
      const own = projectPath(h.claudeHome, 'sub', 'agent-a1.jsonl');
      writeFileSync(own, '');   // the agent's own transcript, which the Stop names: it is taken when it is on disk
      h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }, T0));

      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'Explore', agent_transcript_path: own, transcript_path: '/etc/hosts' }, T0 + 9000));

      expect(h.store.get(SID)).toMatchObject({ transcriptPath: null });
      expect(h.store.get(SID)?.subagents[0]).toMatchObject({ transcriptPath: own });
    });

    it('leaves the envelope it was given as it was: the same payload goes to the ledger', () => {
      quiet();
      const h = harness();
      const envelope = hook('SubagentStop', { agent_id: 'a1', transcript_path: '/etc/hosts', agent_transcript_path: '/etc/passwd' });
      const before = structuredClone(envelope);

      h.store.applyHook(envelope);

      expect(envelope).toEqual(before);
    });
  });

  describe('PostToolUse and PostToolUseFailure', () => {
    it.each(['PostToolUse', 'PostToolUseFailure'])('%s clears the running line and a pending decision', (event) => {
      const h = harness();
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: { description: 'Push' } }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });

      h.store.applyHook(hook(event, { tool_name: 'Bash' }));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, activity: '', state: 'idle' });
    });

    it('reveals the activity line from the transcript again once the running line is cleared', async () => {
      const h = harness({ agents: [agent(SID)] });
      placeFixture(h.claudeHome);
      await h.store.refreshSessions();
      h.store.refreshTranscript(SID);
      expect(h.store.get(SID)?.activity).toBe('Asking you: Orch fix');

      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: { description: 'List files' } }));
      expect(h.store.get(SID)?.activity).toBe('Running Bash: List files');
      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash' }));

      expect(h.store.get(SID)?.activity).toBe('Asking you: Orch fix');
    });

    it('clears the subagent line, not the session line, when the event carries an agent_id', () => {
      const h = harness();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Agent', tool_input: { description: 'Survey' } }));
      h.store.applyHook(hook('PreToolUse', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Read', tool_input: { file_path: '/a' } }));

      h.store.applyHook(hook('PostToolUse', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Read' }));

      const summary = h.store.get(SID);
      expect(summary?.activity).toBe('Running Agent: Survey');
      expect(summary?.subagents[0]?.activity).toBeNull();
    });

    it('does not bring a subagent back from done', () => {
      const h = harness();
      h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }));
      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'Explore' }, T0 + 1000));

      h.store.applyHook(hook('PreToolUse', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Read', tool_input: { file_path: '/late' } }, T0 + 2000));

      expect(h.store.get(SID)?.subagents[0]).toMatchObject({ status: 'done', activity: null, finishedAt: T0 + 1000 });
    });
  });

  describe('permissions', () => {
    it('PermissionRequest sets pendingDecision and the "Needs permission" line; PermissionDenied clears them', () => {
      const h = harness();
      const log = record(h.store);

      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: { description: 'Push the branch' } }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Needs permission: Bash Push the branch' });

      h.store.applyHook(hook('PermissionDenied', { tool_name: 'Bash' }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: '' });

      expect(log.session.map((s) => s.pendingDecision)).toEqual([true, false]);
    });

    it('leaves out the summary of a tool that has none', () => {
      const h = harness();

      h.store.applyHook(hook('PermissionRequest', { tool_name: 'WebFetch', tool_input: { url: 'https://x' } }));

      expect(h.store.get(SID)?.activity).toBe('Needs permission: WebFetch');
    });

    it('uses a file path for a file tool', () => {
      const h = harness();

      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } }));

      expect(h.store.get(SID)?.activity).toBe('Needs permission: Edit /repo/a.ts');
    });

    it('PermissionRequest from inside a subagent still makes the session wait, and its tool finishing clears it', () => {
      const h = harness();

      h.store.applyHook(hook('PermissionRequest', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Bash', tool_input: { description: 'Deploy' } }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, activity: 'Needs permission: Bash Deploy' });

      h.store.applyHook(hook('PostToolUse', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Bash' }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, activity: '' });
    });

    it('Notification with permission_prompt is a backup signal; other notifications change nothing', () => {
      const h = harness();

      h.store.applyHook(hook('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }));
      expect(h.store.get(SID)?.pendingDecision).toBe(false);

      h.store.applyHook(hook('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' }));
      expect(h.store.get(SID)?.pendingDecision).toBe(true);
      expect(h.store.get(SID)?.state).toBe('waiting');

      h.store.applyHook(hook('Stop'));
      expect(h.store.get(SID)?.pendingDecision).toBe(false);
    });
  });

  // A permission request is one agent's (the main agent's, or a subagent's by its agent_id) for one call (a tool and its input), and it is
  // answered by that agent's own events for that call. The session waits while any request is pending.
  describe('permission requests, one per agent and call', () => {
    const PUSH = { description: 'Push the branch', command: 'git push' };
    const LIST = { description: 'List files', command: 'ls' };
    const request = (h: Harness, payload: Record<string, unknown> = {}, at = T0): void => {
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH, ...payload }, at));
    };
    const sub = { agent_id: 'a1', agent_type: 'Explore' };

    it('keeps the main agent\'s request when a subagent\'s tool finishes, even for the very same call', () => {
      const h = harness();
      request(h);
      h.store.applyHook(hook('PreToolUse', { ...sub, tool_name: 'Bash', tool_input: PUSH }));

      h.store.applyHook(hook('PostToolUse', { ...sub, tool_name: 'Bash', tool_input: PUSH }));
      h.store.applyHook(hook('PostToolUseFailure', { ...sub, tool_name: 'Bash', tool_input: PUSH }));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Needs permission: Bash Push the branch' });

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH }));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: '' });
    });

    it('keeps a subagent\'s request when the main agent\'s tool finishes, and clears it when the subagent\'s own does', () => {
      const h = harness();
      request(h, sub);

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });

      h.store.applyHook(hook('PostToolUse', { ...sub, tool_name: 'Bash', tool_input: PUSH }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: '' });
    });

    it('puts the request on the subagent\'s own line as well, and takes it off when the request is answered', () => {
      const h = harness();

      request(h, sub);
      expect(h.store.get(SID)?.subagents[0]).toMatchObject({ agentId: 'a1', status: 'running', activity: 'Needs permission: Bash Push the branch' });

      h.store.applyHook(hook('PostToolUse', { ...sub, tool_name: 'Bash', tool_input: PUSH }));
      expect(h.store.get(SID)?.subagents[0]?.activity).toBeNull();
    });

    it('tells two requests of one agent apart by the call, and shows the line of the one asked last', () => {
      const h = harness();
      request(h, { tool_input: LIST });
      request(h, { tool_input: PUSH });
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, activity: 'Needs permission: Bash Push the branch' });

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Needs permission: Bash List files' });

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: LIST }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: '' });
    });

    it('does not clear a request for the same tool with another input, or for another tool with the same input', () => {
      const h = harness();
      request(h);

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: LIST }));
      h.store.applyHook(hook('PostToolUse', { tool_name: 'Edit', tool_input: PUSH }));
      h.store.applyHook(hook('PostToolUseFailure', { tool_name: 'Bash', tool_input: LIST }));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });
    });

    it('takes the same input for the same call whatever order its keys come in', () => {
      const h = harness();
      request(h, { tool_input: { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b', nested: { x: 1, y: [1, 2] } }, tool_name: 'Edit' });

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Edit', tool_input: { nested: { y: [1, 2], x: 1 }, new_string: 'b', old_string: 'a', file_path: '/repo/a.ts' } }));

      expect(h.store.get(SID)?.pendingDecision).toBe(false);
    });

    it('lets an event that has no tool_input name the tool alone, and one that has no tool name clear nothing', () => {
      const h = harness();
      request(h);

      h.store.applyHook(hook('PostToolUse', { tool_input: PUSH }));
      h.store.applyHook(hook('PostToolUse', { tool_name: 'Edit' }));
      expect(h.store.get(SID)?.pendingDecision).toBe(true);

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash' }));
      expect(h.store.get(SID)?.pendingDecision).toBe(false);
    });

    it('asking again for a call that is pending is the same request, not a second one', () => {
      const h = harness();
      request(h);
      request(h, {}, T0 + 1000);

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH }));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle' });
    });

    it('PermissionDenied clears the request it is about, and no other', () => {
      const h = harness();
      request(h);

      h.store.applyHook(hook('PermissionDenied', { ...sub, tool_name: 'Bash', tool_input: PUSH }));   // a subagent's call
      h.store.applyHook(hook('PermissionDenied', { tool_name: 'Bash', tool_input: LIST }));          // another call
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });

      h.store.applyHook(hook('PermissionDenied', { tool_name: 'Bash', tool_input: PUSH }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: '' });
    });

    it('PermissionDenied from a subagent clears that subagent\'s request and its line', () => {
      const h = harness();
      request(h, sub);

      h.store.applyHook(hook('PermissionDenied', { ...sub, tool_name: 'Bash', tool_input: PUSH }));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle' });
      expect(h.store.get(SID)?.subagents[0]?.activity).toBeNull();
    });

    it('does not let a PreToolUse that comes later replace "Needs permission", on the session or on a subagent', () => {
      const h = harness();
      request(h);
      request(h, { ...sub, tool_input: LIST });

      h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/repo/late.ts' } }));
      h.store.applyHook(hook('PreToolUse', { ...sub, tool_name: 'Read', tool_input: { file_path: '/repo/late-too.ts' } }));

      const summary = h.store.get(SID);
      expect(summary).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Needs permission: Bash List files' });
      expect(summary?.subagents[0]?.activity).toBe('Needs permission: Bash List files');
    });

    it('shows what the main agent runs once its request is answered, as it does when nothing was pending', () => {
      const h = harness();
      request(h);
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/repo/late.ts' } }));

      h.store.applyHook(hook('PermissionDenied', { tool_name: 'Bash', tool_input: PUSH }));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: '' });
    });

    it('Stop clears the main agent\'s requests and leaves a subagent\'s; SubagentStop clears all of the subagent\'s', () => {
      const h = harness();
      request(h, { tool_input: LIST });
      request(h, { tool_input: PUSH });
      request(h, { ...sub, tool_input: LIST });
      request(h, { ...sub, tool_input: PUSH });

      h.store.applyHook(hook('Stop'));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Needs permission: Bash Push the branch' });

      h.store.applyHook(hook('SubagentStop', sub));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: '' });
      expect(h.store.get(SID)?.subagents[0]).toMatchObject({ status: 'done', activity: null });
    });

    it('UserPromptSubmit from the user clears every request; one from a subagent reporting back clears none', () => {
      const h = harness();
      request(h);
      request(h, { ...sub, tool_input: LIST });

      h.store.applyHook(hook('UserPromptSubmit', { ...sub, prompt: 'Found three retry sites.' }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });

      h.store.applyHook(hook('UserPromptSubmit', { prompt: 'go on' }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: 'Prompt: go on' });
      expect(h.store.get(SID)?.subagents[0]?.activity).toBeNull();
    });

    it('a Notification of type idle_prompt clears every request; another type clears none', () => {
      const h = harness();
      request(h);
      request(h, { ...sub, tool_input: LIST });

      h.store.applyHook(hook('Notification', { notification_type: 'auth_success', message: 'Signed in' }));
      h.store.applyHook(hook('Notification', { message: 'no type at all' }));
      expect(h.store.get(SID)?.pendingDecision).toBe(true);

      h.store.applyHook(hook('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: '' });
      expect(h.store.get(SID)?.subagents[0]?.activity).toBeNull();
    });

    it('a Notification of type permission_prompt is a backup: it makes the session wait when no request is known, and adds nothing to one that is', () => {
      const h = harness();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH }));

      h.store.applyHook(hook('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }));
      // no tool is named, so the line stays what the main agent was running
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Running Bash: Push the branch' });

      // any tool of the main agent finishing is the answer to a request that names no call
      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: '' });

      request(h);
      h.store.applyHook(hook('Notification', { notification_type: 'permission_prompt' }));
      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH }));
      expect(h.store.get(SID)?.pendingDecision).toBe(false);
    });

    it('a request that names no tool is answered by any call of its agent', () => {
      const h = harness();
      h.store.applyHook(hook('PermissionRequest', { tool_name: 5, tool_input: 'x' }));
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, activity: 'Needs permission' });

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Read', tool_input: { file_path: '/a' } }));

      expect(h.store.get(SID)?.pendingDecision).toBe(false);
    });

    it('announces the session when a request is raised and when it is answered, and not otherwise', () => {
      const h = harness();
      const log = record(h.store);

      request(h);
      request(h, {}, T0);   // the same request again: nothing changes
      h.store.applyHook(hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: '/a' } }));   // another call: nothing changes
      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH }));

      expect(log.session.map((summary) => [summary.state, summary.pendingDecision])).toEqual([
        ['waiting', true],
        ['idle', false],
      ]);
    });
  });

  describe('prompts, stops and starts', () => {
    it('SessionStart makes the session known, with the cwd from the payload and the line "Session started"', () => {
      const h = harness();
      const log = record(h.store);

      h.store.applyHook(hook('SessionStart', { session_id: 'fresh-session', cwd: `${WORKSPACE}/meet-taskmaster`, source: 'startup' }));

      expect(h.store.get('fresh-session')).toMatchObject({
        sessionId: 'fresh-session',
        name: 'fresh-se',
        kind: 'interactive',
        cwd: `${WORKSPACE}/meet-taskmaster`,
        repo: 'meet-taskmaster',
        activity: 'Session started',
        state: 'idle',
        pid: null,
        alive: false,
        agentsId: null,
        startedAt: T0,
        updatedAt: T0,
      });
      expect(h.store.list().map((s) => s.sessionId)).toEqual(['fresh-session']);
      expect(log.session).toHaveLength(1);
    });

    it('UserPromptSubmit shows the first 120 characters of the prompt', () => {
      const h = harness();

      h.store.applyHook(hook('UserPromptSubmit', { prompt: 'x'.repeat(200) }));

      expect(h.store.get(SID)?.activity).toBe(`Prompt: ${'x'.repeat(119)}…`);
    });

    it('UserPromptSubmit collapses line breaks so the line stays one line', () => {
      const h = harness();

      h.store.applyHook(hook('UserPromptSubmit', { prompt: 'Fix the\n\nlogin   test\tplease' }));

      expect(h.store.get(SID)?.activity).toBe('Prompt: Fix the login test please');
    });

    it('UserPromptSubmit that fired inside a subagent (an agent_id) is no prompt of the person: it leaves the line alone', () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart'));

      h.store.applyHook(hook('UserPromptSubmit', { agent_id: 'a1', agent_type: 'Explore', prompt: 'Found three retry sites.' }));

      expect(h.store.get(SID)?.activity).toBe('Session started');
    });

    it('UserPromptSubmit without a prompt leaves the line alone', () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart'));

      h.store.applyHook(hook('UserPromptSubmit', {}));

      expect(h.store.get(SID)?.activity).toBe('Session started');
    });

    it('Stop clears the pending decision and the running line', () => {
      const h = harness();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: { description: 'x' } }));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash' }));

      h.store.applyHook(hook('Stop'));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, activity: '' });
    });
  });

  describe('SessionEnd', () => {
    it('makes the session done with the reason from the payload, at the time it was handled', () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart'));
      h.clock.now = T0 + 10 * MINUTE;

      h.store.applyHook(hook('SessionEnd', { reason: 'prompt_input_exit' }, T0 + 10 * MINUTE));

      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'prompt_input_exit', endedAt: T0 + 10 * MINUTE });
    });

    it('is done even when the agents list says the session is busy', async () => {
      const h = harness({ agents: [agent(SID, { status: 'busy' })] });
      await h.store.refreshSessions();

      h.store.applyHook(hook('SessionEnd', { reason: 'logout' }));
      await h.store.refreshSessions();

      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'logout' });
    });

    it('gives a reason of its own when the payload carries none', () => {
      const h = harness();

      h.store.applyHook(hook('SessionEnd', {}));

      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'session ended' });
    });

    it('keeps the time and reason of the first SessionEnd when another one follows', () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart'));
      h.clock.now = T0 + MINUTE;
      h.store.applyHook(hook('SessionEnd', { reason: 'logout' }, T0 + MINUTE));
      const log = record(h.store);

      h.clock.now = T0 + HOUR;
      h.store.applyHook(hook('SessionEnd', { reason: 'logout' }, T0 + HOUR));
      h.store.applyHook(hook('SessionEnd', { reason: 'other' }, T0 + HOUR));

      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'logout', endedAt: T0 + MINUTE });
      // The first repeat only advanced updatedAt (the hook arrived); the second changed nothing, so it announced nothing.
      expect(log.session.map((summary) => [summary.endedAt, summary.updatedAt])).toEqual([[T0 + MINUTE, T0 + HOUR]]);
    });

    it('dates a second end by the second SessionEnd when the session started again in between', () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart'));
      h.clock.now = T0 + MINUTE;
      h.store.applyHook(hook('SessionEnd', { reason: 'logout' }, T0 + MINUTE));

      h.clock.now = T0 + HOUR;
      h.store.applyHook(hook('SessionStart', { source: 'resume' }, T0 + HOUR));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', endedAt: null });
      h.clock.now = T0 + 2 * HOUR;
      h.store.applyHook(hook('SessionEnd', { reason: 'prompt_input_exit' }, T0 + 2 * HOUR));

      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'prompt_input_exit', endedAt: T0 + 2 * HOUR });
    });

    it('replaces an earlier "process gone" with the real reason', async () => {
      const h = harness({ agents: [agent(SID)] });
      await h.store.refreshSessions();
      h.agents.length = 0;
      await h.store.refreshSessions();
      expect(h.store.get(SID)?.endReason).toBe('process gone');

      h.clock.now = T0 + MINUTE;
      h.store.applyHook(hook('SessionEnd', { reason: 'other' }, T0 + MINUTE));

      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'other', endedAt: T0 + MINUTE });
    });
  });

  describe('subagents', () => {
    it('SubagentStart adds a running subagent with the agent type, an empty description and no model', () => {
      const h = harness();

      h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }, T0 + 5000));

      expect(h.store.get(SID)?.subagents).toEqual([
        {
          toolUseId: 'hook:a1',
          agentId: 'a1',
          type: 'Explore',
          description: '',
          model: null,
          effort: null,
          tokens: null,
          status: 'running',
          activity: null,
          startedAt: T0 + 5000,
          finishedAt: null,
          transcriptPath: null,
          transcriptBytes: null,
        },
      ]);
    });

    it('SubagentStop marks it done at the time received, stores agent_transcript_path and clears its line', () => {
      const h = harness();
      const parent = projectPath(h.claudeHome, 'parent.jsonl');
      const own = projectPath(h.claudeHome, 'sub', 'agent-a1.jsonl');
      writeFileSync(own, '');   // the agent's own transcript, on disk when it stops
      h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }, T0));
      h.store.applyHook(hook('PreToolUse', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Bash', tool_input: { description: 'List files' } }, T0 + 1000));

      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'Explore', agent_transcript_path: own, transcript_path: parent }, T0 + 9000));

      expect(h.store.get(SID)?.subagents).toEqual([
        {
          toolUseId: 'hook:a1',
          agentId: 'a1',
          type: 'Explore',
          description: '',
          model: null,
          effort: null,
          tokens: null,
          status: 'done',
          activity: null,
          startedAt: T0,
          finishedAt: T0 + 9000,
          transcriptPath: own,
          transcriptBytes: null,   // nothing has read it
        },
      ]);
      expect(h.store.get(SID)?.transcriptPath).toBe(parent); // the parent's path went to the session
    });

    it('SubagentStop for a subagent it never saw start, and nothing else shows, adds none (ruling R57)', () => {
      const h = harness();
      const path = projectPath(h.claudeHome, 'x.jsonl');

      h.store.applyHook(hook('SubagentStop', { agent_id: 'a9', agent_type: 'reviewer', agent_transcript_path: path }, T0 + 3000));

      expect(h.store.get(SID)?.subagents).toEqual([]);
    });

    it('keeps an earlier transcript path when SubagentStop carries none', () => {
      const h = harness();
      const first = projectPath(h.claudeHome, 'first.jsonl');
      writeFileSync(first, '');
      h.store.applyHook(hook('SubagentStart', { agent_id: 'a1', agent_type: 'Explore' }));
      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'Explore', agent_transcript_path: first }));

      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'Explore' }, T0 + 1));

      expect(h.store.get(SID)?.subagents[0]?.transcriptPath).toBe(first);
    });

    it('ignores a SubagentStart or SubagentStop without an agent_id', () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart'));

      h.store.applyHook(hook('SubagentStart', { agent_type: 'Explore' }));
      h.store.applyHook(hook('SubagentStop', { agent_type: 'Explore' }));

      expect(h.store.get(SID)?.subagents).toEqual([]);
    });

    it('overlays the hook status onto the subagent the transcript already lists, instead of listing it twice', async () => {
      const h = harness({ agents: [agent(SID)] });
      placeFixture(h.claudeHome);
      await h.store.refreshSessions();
      const log = record(h.store);
      h.store.refreshTranscript(SID);
      const fromFacts = log.spawn[0]?.subagent;
      expect(fromFacts).toMatchObject({ agentId: FIXTURE_AGENT_ID, status: 'done' }); // the Agent result row makes it "done" at launch
      const before = structuredClone(fromFacts);

      h.store.applyHook(hook('SubagentStart', { agent_id: FIXTURE_AGENT_ID, agent_type: 'researcher' }, T0 + 1000));
      expect(h.store.get(SID)?.subagents).toHaveLength(1);
      expect(h.store.get(SID)?.subagents[0]).toMatchObject({ toolUseId: FIXTURE_AGENT_CALL, status: 'running', finishedAt: null, description: 'Survey hydrate retry behaviour' });

      h.store.applyHook(hook('PreToolUse', { agent_id: FIXTURE_AGENT_ID, agent_type: 'researcher', tool_name: 'Read', tool_input: { file_path: '/repo/a.ts' } }, T0 + 2000));
      expect(h.store.get(SID)?.subagents[0]?.activity).toBe('Running Read: /repo/a.ts');

      const own = projectPath(h.claudeHome, 'sub', 'agent.jsonl');
      writeFileSync(own, '');
      h.store.applyHook(hook('SubagentStop', { agent_id: FIXTURE_AGENT_ID, agent_type: 'researcher', agent_transcript_path: own }, T0 + 3000));
      expect(h.store.get(SID)?.subagents).toHaveLength(1);
      expect(h.store.get(SID)?.subagents[0]).toMatchObject({
        toolUseId: FIXTURE_AGENT_CALL,
        agentId: FIXTURE_AGENT_ID,
        status: 'done',
        finishedAt: T0 + 3000,
        transcriptPath: own,
        activity: null,
        model: 'claude-sonnet-5-5',
      });
      // The object the transcript reducer produced (and the spawn event carried) is never written onto.
      expect(fromFacts).toEqual(before);
    });

    it('lists the transcript subagents first and the hook-only ones after them', async () => {
      const h = harness({ agents: [agent(SID)] });
      placeFixture(h.claudeHome);
      await h.store.refreshSessions();
      h.store.refreshTranscript(SID);

      h.store.applyHook(hook('SubagentStart', { agent_id: 'hook-only', agent_type: 'Explore' }));

      expect(h.store.get(SID)?.subagents.map((s) => s.toolUseId)).toEqual([FIXTURE_AGENT_CALL, 'hook:hook-only']);
    });

    it('builds a new subagent when a hook finishes one the transcript lists as running, leaving the reducer\'s object alone', async () => {
      const h = harness({ agents: [agent(SID)] });
      const path = transcriptPathFor(h.claudeHome, SID);
      writeFileSync(path, jsonl(promptRow('go', T0), agentCallRow('toolu_A', T0 + 1000, 'u2')));
      await h.store.refreshSessions();
      const log = record(h.store);
      h.store.refreshTranscript(SID);
      const fromFacts = log.spawn[0]?.subagent;
      const before = structuredClone(fromFacts);
      // A hook subagent that matches by agentId needs the transcript entry to know its id: the meta file supplies it.
      const subagentsDir = join(dirname(path), SID, 'subagents');
      mkdirSync(subagentsDir, { recursive: true });
      writeFileSync(join(subagentsDir, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'researcher', description: 'Survey', toolUseId: 'toolu_A' }));
      h.store.refreshTranscript(SID);

      h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'researcher' }, T0 + 4000));

      expect(h.store.get(SID)?.subagents).toHaveLength(1);
      expect(h.store.get(SID)?.subagents[0]).toMatchObject({ toolUseId: 'toolu_A', agentId: 'a1', status: 'done', finishedAt: T0 + 4000 });
      expect(fromFacts).toEqual(before);
      expect(fromFacts?.status).toBe('running');
    });
  });

  describe('which events it handles', () => {
    it.each(['PreCompact', 'PostCompact', 'ConfigChange', 'CwdChanged', 'TaskCreated', 'StopFailure', 'Elicitation', 'SomethingNew'])(
      'ignores %s: no session appears for it',
      (event) => {
        const h = harness();
        const log = record(h.store);

        h.store.applyHook(hook(event, { tool_name: 'Bash', prompt: 'x' }));

        expect(h.store.list({ all: true })).toEqual([]);
        expect(log.session).toEqual([]);
      },
    );

    it('ignores a ledger-only event for a session that exists, leaving it untouched', () => {
      const h = harness();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/a' } }));
      const before = h.store.get(SID);

      h.store.applyHook(hook('ConfigChange', { source: 'user_settings' }, T0 + HOUR));

      expect(h.store.get(SID)).toEqual(before);
    });

    it.each([[{ session_id: undefined }], [{ session_id: '' }], [{ session_id: '   ' }], [{ session_id: '\n' }], [{ session_id: 42 }], [{ session_id: null }]])(
      'ignores a state event without a usable session_id (%j)',
      (payload) => {
        const h = harness();

        h.store.applyHook({ event: 'PreToolUse', receivedAt: T0, payload: { tool_name: 'Read', ...payload } });

        expect(h.store.list({ all: true })).toEqual([]);
      },
    );

    it('copes with payload fields of the wrong type', () => {
      const h = harness();

      h.store.applyHook(hook('PreToolUse', { cwd: 5, transcript_path: {}, tool_name: ['Bash'], tool_input: null, agent_id: 7 }));
      h.store.applyHook(hook('UserPromptSubmit', { prompt: { text: 'x' }, agent_id: [] }));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 5, tool_input: 'x' }));
      h.store.applyHook(hook('SubagentStart', { agent_id: 7, agent_type: {} }));
      h.store.applyHook(hook('SessionEnd', { reason: { code: 1 } }));

      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'session ended' });
    });
  });

  describe('a session known only from hooks', () => {
    it('counts as present for 15 s after its last hook event, then goes done with "process gone" if no source shows it', async () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart', {}, T0));

      h.clock.now = T0 + 15_000;
      await h.store.refreshSessions();
      expect(h.store.get(SID)?.state).toBe('idle');

      h.clock.now = T0 + 15_001;
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toMatchObject({ state: 'done', endReason: 'process gone', endedAt: T0 + 15_001 });
    });

    it('stays present while hook events keep arriving', async () => {
      const h = harness();
      h.store.applyHook(hook('SessionStart', {}, T0));
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Read' }, T0 + 14_000));

      h.clock.now = T0 + 20_000;
      await h.store.refreshSessions();

      expect(h.store.get(SID)?.state).toBe('idle');
    });

    it('is picked up by the sources when they list it: no second session, the source data wins', async () => {
      const h = harness({ agents: [agent(SID, { name: 'Fix flaky login test', status: 'busy', kind: 'background', id: 'b7d91e60' })] });
      h.store.applyHook(hook('SessionStart', { cwd: '/tmp/ignored-for-now' }));
      expect(h.store.get(SID)?.name).toBe(SID.slice(0, 8));

      await h.store.refreshSessions();

      expect(h.store.list({ all: true })).toHaveLength(1);
      expect(h.store.get(SID)).toMatchObject({ name: 'Fix flaky login test', state: 'working', kind: 'background', agentsId: 'b7d91e60', cwd: REPO_DIR, activity: 'Session started' });
    });

    it('is not put in the workspace by a hook cwd outside it', () => {
      const h = harness();

      h.store.applyHook(hook('SessionStart', { cwd: '/Users/meet/personal/x' }));

      expect(h.store.list()).toEqual([]);
      expect(h.store.list({ all: true })).toHaveLength(1);
    });
  });
});

describe('windowFor', () => {
  const configWith = (contextWindow: Config['contextWindow']): Config => ({
    workspaceRoot: WORKSPACE,
    port: 4242,
    staleAfterDays: 7,
    staleSkipsWeekends: false,
    retainEndedHours: 24,
    includeOutsideWorkspace: false,
    contextWindow,
    claudeHome: '/unused/claude',
    dataDir: '/unused/data',
    glossaryDir: join('/unused/data', 'glossary'),
    kbDir: join('/unused/data', 'kb'), repoGroupsDir: join('/unused/data', 'repo-groups'), repoBasesFile: join('/unused/data', 'repo-bases.json'),
    notifications: NOTIFICATION_DEFAULTS,
      boardUrl: 'http://localhost:5173', decisions: { holdHours: 8 }, autopilot: { holdBeforePush: false }, finishedMinMinutes: 2,
      glossarySelect: { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 },
      dispatch: { settleMs: 5000, turnProofTimeoutMs: 120_000, permissionMode: 'acceptEdits', useWorktree: true },
      router: { cursorBin: 'cursor-agent', cursorModel: null, earlyFailureSeconds: 120 },
      learn: { enabled: true, hour: 6, model: 'claude-sonnet-5-5', maxOpenProposals: 3, batchSize: 40 },
  });

  it('takes the exact id first, then the id without a trailing -YYYYMMDD, then the default', () => {
    const config = configWith({ default: 100, 'claude-haiku-4-5': 200, 'claude-opus-5-5': 1000 });

    expect(windowFor(config, 'claude-haiku-4-5')).toEqual({ windowSize: 200, windowSource: 'model' });
    expect(windowFor(config, 'claude-haiku-4-5-20251001')).toEqual({ windowSize: 200, windowSource: 'model' });
    expect(windowFor(config, 'claude-opus-5-5-20260101')).toEqual({ windowSize: 1000, windowSource: 'model' });
    expect(windowFor(config, 'claude-sonnet-5-5')).toEqual({ windowSize: 100, windowSource: 'default' });
    expect(windowFor(config, 'claude-sonnet-5-5-20260101')).toEqual({ windowSize: 100, windowSource: 'default' });
    expect(windowFor(config, null)).toEqual({ windowSize: 100, windowSource: 'default' });
  });

  it('prefers an entry for the dated id itself over the entry of the undated id', () => {
    const config = configWith({ default: 100, 'claude-haiku-4-5': 200, 'claude-haiku-4-5-20251001': 150 });

    expect(windowFor(config, 'claude-haiku-4-5-20251001')).toEqual({ windowSize: 150, windowSource: 'model' });
    expect(windowFor(config, 'claude-haiku-4-5-20260301')).toEqual({ windowSize: 200, windowSource: 'model' });
  });

  it('only removes one trailing date made of exactly eight digits', () => {
    const config = configWith({ default: 100, 'claude-x': 200, 'claude-x-20250101': 300 });

    expect(windowFor(config, 'claude-x-20250101-20250202')).toEqual({ windowSize: 300, windowSource: 'model' }); // one date off
    expect(windowFor(config, 'claude-x-2025010')).toEqual({ windowSize: 100, windowSource: 'default' });
    expect(windowFor(config, 'claude-x-202501011')).toEqual({ windowSize: 100, windowSource: 'default' });
    expect(windowFor(config, 'claude-x-2025-01-01')).toEqual({ windowSize: 100, windowSource: 'default' });
    expect(windowFor(config, 'claude-x20250101')).toEqual({ windowSize: 100, windowSource: 'default' }); // no dash before the digits
  });

  it('never counts the default entry, an inherited property or a nonsense size as a model entry', () => {
    const config = configWith({ default: 100, 'claude-zero': 0, 'claude-bad': Number.NaN });

    for (const model of ['default', 'default-20251001', 'toString', 'constructor', '__proto__', 'claude-zero', 'claude-zero-20250101', 'claude-bad', '']) {
      expect(windowFor(config, model), model).toEqual({ windowSize: 100, windowSource: 'default' });
    }
  });

  it("resolves the dated haiku id seen on real subagents against the repo's seeded config", () => {
    const seeded = loadConfig(repoConfigPath);

    expect(windowFor(seeded, 'claude-haiku-4-5-20251001')).toEqual({ windowSize: 200_000, windowSource: 'model' });
    expect(windowFor(seeded, 'claude-opus-5-5')).toEqual({ windowSize: 1_000_000, windowSource: 'model' });
    expect(windowFor(seeded, 'claude-fable-5-1-20260101')).toEqual({ windowSize: 1_000_000, windowSource: 'model' });
    expect(windowFor(seeded, 'claude-unknown-1')).toEqual({ windowSize: 200_000, windowSource: 'default' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Properties over arbitrary input: hooks and saved files of any shape, and random sequences of source changes
// ---------------------------------------------------------------------------------------------------------------------

/** A small deterministic generator (mulberry32), so a failing sequence can be replayed from its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe('tolerance of arbitrary input', () => {
  const JUNK: unknown[] = [undefined, null, 0, -1, 1.5, Number.NaN, '', ' ', 'text', 'Bash', true, false, [], [1, 'a'], {}, { description: 'x' }, { file_path: 3 }];

  it('applyHook never throws, whatever the event name and payload hold', () => {
    const pick = random(7);
    const choose = <T>(items: readonly T[]): T => items[Math.floor(pick() * items.length)] as T;
    const events = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied', 'SubagentStart', 'SubagentStop', 'Stop', 'Notification', 'SessionEnd', 'ConfigChange', '', 'nonsense'];
    const fields = ['session_id', 'cwd', 'transcript_path', 'tool_name', 'tool_input', 'agent_id', 'agent_type', 'agent_transcript_path', 'reason', 'notification_type', 'prompt'];
    const h = harness();

    for (let i = 0; i < 3000; i += 1) {
      const payload: Record<string, unknown> = {};
      for (const field of fields) if (pick() < 0.6) payload[field] = choose(JUNK);
      if (pick() < 0.7) payload.session_id = choose(['s1', 's2', 's3', 'a/b', '..']);
      const receivedAt = choose([T0, T0 + i, Number.NaN, undefined, 'x']) as number;
      expect(() => h.store.applyHook({ event: choose(events), receivedAt, payload })).not.toThrow();
    }

    for (const summary of h.store.list({ all: true })) {
      expect(() => JSON.stringify(summary)).not.toThrow();
      expect(summary.subagents.every((subagent) => typeof subagent.toolUseId === 'string')).toBe(true);
    }
  });

  it('applyHook ignores an envelope whose payload is not an object', () => {
    const h = harness();

    for (const payload of [null, undefined, 'text', 7, [], [{ session_id: 's1' }]]) {
      expect(() => h.store.applyHook({ event: 'PreToolUse', receivedAt: T0, payload: payload as unknown as Record<string, unknown> })).not.toThrow();
    }

    expect(h.store.list({ all: true })).toEqual([]);
  });

  it('loads a saved file of any JSON shape without throwing, keeping only what has a session id', () => {
    const pick = random(11);
    const choose = <T>(items: readonly T[]): T => items[Math.floor(pick() * items.length)] as T;
    const dataDir = tempDir();
    const dir = join(dataDir, 'sessions');
    mkdirSync(dir, { recursive: true });
    const keys = ['sessionId', 'pid', 'alive', 'agentsId', 'name', 'title', 'cwd', 'kind', 'state', 'startedAt', 'updatedAt', 'activity', 'model', 'effort', 'tokens', 'subagents', 'pendingDecision', 'waitingFor', 'askLine', 'transcriptPath', 'endedAt', 'endReason', 'job'];
    const values: unknown[] = [...JUNK, { context: 'x', windowSize: {}, windowSource: 5 }, { context: 5, windowSize: 1_000_000, windowSource: 'statusline' }, [{ toolUseId: 3 }, { toolUseId: 't', tokens: 'x', status: 7 }, null], { id: 5 }, { id: 'j', state: 1 }, 'done', 'background', 12345, 'reply', 'permission', 'question', 'Which one do you want?'];
    // The junk values reuse ids such as 'Bash', so several files can carry the same session. A file is read only when it is where the store
    // would write that session: <sessionId>.json, for an id that can be a file name (the other files are named for the test).
    const usable = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id);
    const withId = new Set<string>();
    for (let i = 0; i < 400; i += 1) {
      const data: Record<string, unknown> = {};
      for (const key of keys) if (pick() < 0.5) data[key] = choose(values);
      if (pick() < 0.6) data.sessionId = `fuzz-${String(i)}`;
      if (usable(data.sessionId)) withId.add(data.sessionId);
      writeFileSync(join(dir, `${typeof data.sessionId === 'string' ? data.sessionId : `f${String(i)}`}.json`), JSON.stringify(data));
    }

    const h = harness({ dirs: { claudeHome: tempDir(), dataDir } });

    const summaries = h.store.list({ all: true });
    expect(new Set(summaries.map((summary) => summary.sessionId))).toEqual(withId);
    for (const summary of summaries) {
      expect(['done', 'waiting', 'working', 'stale', 'idle']).toContain(summary.state);
      expect(['statusline', 'model', 'default']).toContain(summary.tokens.windowSource);
      expect([null, 'permission', 'question', 'reply']).toContain(summary.waitingFor);
      expect(summary.askLine === null || typeof summary.askLine === 'string', 'askLine is text or null').toBe(true);
      if (summary.waitingFor !== 'reply') expect(summary.askLine, 'only a reply has an ask line').toBeNull();
      expect(typeof summary.name).toBe('string');
      expect(Array.isArray(summary.subagents)).toBe(true);
    }
  });
});

describe('invariants over a random walk of sources, hooks and time', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])('hold after every step (seed %d)', async (seed) => {
    const pick = random(seed * 7919);
    const choose = <T>(items: readonly T[]): T => items[Math.floor(pick() * items.length)] as T;
    const ids = ['s-a', 's-b', 's-c'];
    const h = harness({ config: { retainEndedHours: 6 } });
    const previous = new Map<string, SessionSummary>();
    const lastEmitted = new Map<string, SessionSummary>();
    // A session that retention removed and a later poll found again is a new entry, so nothing carries over from before.
    h.store.on('removed', (sessionId) => {
      previous.delete(sessionId);
      lastEmitted.delete(sessionId);
    });
    h.store.on('session', (summary) => lastEmitted.set(summary.sessionId, summary));
    let steps = 0;
    let rowId = 0;
    const appendRow = (id: string, row: object): void => {
      appendFileSync(transcriptPathFor(h.claudeHome, id), jsonl(row));
      h.store.refreshTranscript(id);
    };

    const checkInvariants = (): void => {
      for (const summary of h.store.list({ all: true })) {
        const where = `seed ${String(seed)}, step ${String(steps)}, session ${summary.sessionId}`;
        if (summary.state === 'done') {
          expect(summary.endedAt, `${where}: done must carry endedAt`).not.toBeNull();
          expect(summary.endReason, `${where}: done must carry endReason`).not.toBeNull();
        } else {
          expect(summary.endedAt, `${where}: only done carries endedAt`).toBeNull();
          expect(summary.endReason, `${where}: only done carries endReason`).toBeNull();
        }
        // A process is needed for working, unless the agents list itself says the session is working.
        const listed = h.agents.find((entry) => entry.sessionId === summary.sessionId);
        if (summary.state === 'working') expect(summary.alive || listed?.state === 'working', `${where}: working needs a live process or the list's word`).toBe(true);
        if (summary.endedAt !== null) expect(summary.endedAt, `${where}: endedAt is in the future`).toBeLessThanOrEqual(h.clock.now);
        if (summary.alive) expect(summary.pid, `${where}: alive needs a pid`).not.toBeNull();
        // what a session waits for is said while it waits and only then; the line that asks belongs to a reply, which needs a live process
        if (summary.waitingFor !== null) expect(summary.state, `${where}: waitingFor is said only of a session that is waiting`).toBe('waiting');
        expect(summary.askLine !== null, `${where}: askLine goes with a reply`).toBe(summary.waitingFor === 'reply');
        if (summary.askLine !== null) expect(summary.askLine.length, `${where}: askLine is at most 160 characters`).toBeLessThanOrEqual(160);
        if (summary.waitingFor === 'reply') expect(summary.alive, `${where}: a reply is waited for by a live process`).toBe(true);
        if (summary.pendingDecision && summary.state === 'waiting') expect(summary.waitingFor, `${where}: a pending permission request is what is waited for`).not.toBe('reply');
        expect(summary.tokens.windowSize, `${where}: a window size is always known`).toBeGreaterThan(0);
        expect(summary.name, `${where}: a name is always shown`).not.toBe('');
        expect(lastEmitted.get(summary.sessionId), `${where}: the last emitted summary is the current one`).toEqual(summary);
        const before = previous.get(summary.sessionId);
        if (before?.state === 'done' && summary.state === 'done' && before.endReason === summary.endReason) {
          expect(summary.endedAt, `${where}: endedAt moved while the reason stayed the same`).toBe(before.endedAt);
        }
        expect(summary.updatedAt, `${where}: updatedAt went backwards`).toBeGreaterThanOrEqual(before?.updatedAt ?? 0);
        previous.set(summary.sessionId, summary);
      }
      const listed = h.store.list({ all: true });
      expect(listed.map((summary) => summary.updatedAt), `seed ${String(seed)}, step ${String(steps)}: list order`).toEqual(
        listed.map((summary) => summary.updatedAt).toSorted((a, b) => b - a),
      );
    };

    for (steps = 1; steps <= 250; steps += 1) {
      const action = pick();
      if (action < 0.3) {
        // a new view of the agents list: each session is present or not, with a random status or finished state
        h.agents.length = 0;
        h.alive.clear();
        ids.forEach((id, index) => {
          if (pick() < 0.35) return;
          const finished = pick() < 0.2 ? choose(['done', 'failed', 'stopped']) : null;
          const listState = finished ?? choose([null, null, 'working', 'blocked']);
          const pid = 100 + index;
          if (pick() < 0.9) h.alive.add(pid);
          h.agents.push(
            agent(id, {
              pid,
              kind: choose(['interactive', 'background'] as const),
              state: listState,
              status: finished ? null : choose(['idle', 'busy', 'waiting']),
              waitingFor: pick() < 0.1 ? 'permission prompt' : null,
              startedAt: h.clock.now - Math.floor(pick() * 10 * DAY),
            }),
          );
        });
        await h.store.refreshSessions();
      } else if (action < 0.55) {
        const id = choose(ids);
        const at = h.clock.now - Math.floor(pick() * HOUR);
        rowId += 1;
        const kind = choose(['prompt', 'agent', 'ask', 'answer', 'text', 'asking'] as const);
        if (kind === 'prompt') appendRow(id, promptRow(`prompt ${String(rowId % 5)}`, at));
        else if (kind === 'agent') appendRow(id, agentCallRow(`toolu_${String(rowId % 4)}`, at, `u${String(rowId)}`));
        else if (kind === 'ask') appendRow(id, { type: 'assistant', timestamp: iso(at), message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id: `ask_${String(rowId % 3)}`, name: 'AskUserQuestion', input: { questions: [{ header: 'Q' }] } }] } });
        else if (kind === 'answer') appendRow(id, agentResultRow(`ask_${String(rowId % 3)}`, at, { answers: {} }));
        // dated just after the clock: a UserPromptSubmit of the walk is received at the clock, and what asks must be newer than the last prompt
        else if (kind === 'asking') appendRow(id, { type: 'assistant', timestamp: iso(h.clock.now + 1), message: { model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'Done.\nWhich one do you want next?' }], usage: { input_tokens: 10 } } });
        else appendRow(id, { type: 'assistant', timestamp: iso(at), message: { model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: 'working' }], usage: { input_tokens: 10 } } });
      } else if (action < 0.8) {
        const event = choose(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'PermissionDenied', 'SubagentStart', 'SubagentStop', 'Stop', 'Notification', 'SessionEnd']);
        h.store.applyHook(
          hook(event, { session_id: choose(ids), tool_name: 'Bash', tool_input: { description: 'd' }, prompt: 'p', reason: 'logout', agent_id: pick() < 0.3 ? choose(['x1', 'x2']) : undefined, notification_type: 'permission_prompt' }, h.clock.now),
        );
      } else if (action < 0.93) {
        h.clock.now += Math.floor(pick() * 20 * HOUR);
        await h.store.refreshSessions();
      } else {
        h.store.refreshJobs();
      }
      checkInvariants();
    }
  });
});
