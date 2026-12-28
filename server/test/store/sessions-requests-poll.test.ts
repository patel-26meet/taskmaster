import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentsEntry } from '../../src/sources/agents';
import { TranscriptTailer } from '../../src/sources/transcript';
import type { Harness } from '../helpers/sessions';
import { DAY, SID, T0, agent, agentCallRow, agentResultRow, askUserRow, bashRow, harness, hook, iso, jsonl, promptRow, record, transcriptPathFor } from '../helpers/sessions';

// ---------------------------------------------------------------------------------------------------------------------
// Ruling R58: a permission request is also answered by the agents list
// ---------------------------------------------------------------------------------------------------------------------

// After the person approves a dialog nothing fires until the PostToolUse of that call, so an approved command that runs for minutes (a test run)
// would show "Needs permission" for its whole run. The agents list (`claude agents --json --all`, read every 3 s, and again when the registry
// changes) says it: a session with a dialog open is blocked (interactive rows: `status` waiting with a `waitingFor`; background rows: `state`
// blocked), and it is working (`status` busy, `state` working) or idle again once the dialog is answered. So a poll that says working or idle,
// asked for at least a second after a request of the main agent, ends that request, and the line falls back to the one the call has while it runs.

// The list cannot tell a refusal from an approval, the transcript can (ruling R55), and on a terminal "No" both change at the same moment: the transcript gets the
// result and the interrupt marker, the registry goes idle. The watcher reads the transcript 250 ms after the last write, and a poll of the list can come back first.
// So the poll reads the transcript of a session before it settles that session's requests, and the refusal is told as one.

const OTHER = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';
const GONE = '5d9e2c41-7b3a-4f60-9c18-2e4b6a8d0f37';
const PUSH = { description: 'Push the branch', command: 'git push' };
const LIST = { description: 'List files', command: 'ls' };
const QUESTION = { questions: [{ header: 'Ship order' }] };
const SUB = { agent_id: 'a1', agent_type: 'Explore' };

// What the list says of a session. Interactive rows carry a `status` and no `state` (the real ones: busy, idle, and waiting with a `waitingFor`
// while a dialog is up); background rows carry a `state`.
const BUSY: Partial<AgentsEntry> = { status: 'busy' };
const IDLE: Partial<AgentsEntry> = { status: 'idle' };
const BLOCKED: Partial<AgentsEntry> = { status: 'waiting', waitingFor: 'permission prompt' };

const WAITING = { state: 'waiting', waitingFor: 'permission', pendingDecision: true, activity: 'Needs permission: Bash Push the branch' };
const RUNNING = { state: 'working', waitingFor: null, pendingDecision: false, activity: 'Running Bash: Push the branch' };

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);   // a poll that fails is said once on stderr
});

/** Moves the clock to `ms` after T0 and gives that time, for a hook received then. */
function at(h: Harness, ms: number): number {
  h.clock.now = T0 + ms;
  return h.clock.now;
}

/**
 * A session of the list, as `row` says it is now, that the list has shown blocked once before in this run (a dialog of its own): the poll is what ends its requests (a
 * session that the list has never shown blocked is left to its own events, see 'a session that the agents list has never shown blocked').
 */
async function listed(row: Partial<AgentsEntry> = BUSY): Promise<Harness> {
  const h = harness({ agents: [agent(SID, BLOCKED)] });
  await h.store.refreshSessions();
  h.agents[0] = agent(SID, row);
  await h.store.refreshSessions();
  return h;
}

/** A session whose turn is running (the list says busy) and that is asked for a permission (Bash, `PUSH`) at T0, the way the real events come: PreToolUse, then PermissionRequest. */
async function asked(): Promise<Harness> {
  const h = await listed(BUSY);
  h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
  h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
  return h;
}

/** A poll of the list `ms` after T0, in which the session is as `row` says. */
async function poll(h: Harness, ms: number, row: Partial<AgentsEntry>): Promise<void> {
  at(h, ms);
  h.agents[0] = agent(SID, row);
  await h.store.refreshSessions();
}

describe('SessionStore: a permission request that the agents list shows answered', () => {
  it('keeps the request when the poll that says working is less than a second after it', async () => {
    const h = await asked();

    await poll(h, 500, BUSY);

    expect(h.store.get(SID)).toMatchObject(WAITING);
  });

  it('ends the request when the poll that says working is more than a second after it, and the line is the one of the call that is running', async () => {
    const h = await asked();
    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 1500, BUSY);

    expect(h.store.get(SID)).toMatchObject(RUNNING);
  });

  it('is a second exactly: 999 ms keep the request, 1000 ms end it', async () => {
    const h = await asked();

    await poll(h, 999, BUSY);
    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 1000, BUSY);
    expect(h.store.get(SID)).toMatchObject(RUNNING);
  });

  it('ends the request when the poll says idle, and the session is idle, with the line of the call still and never "Refused"', async () => {
    const h = await asked();

    await poll(h, 1500, IDLE);

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, pendingDecision: false, activity: 'Running Bash: Push the branch' });
  });

  it.each<[string, Partial<AgentsEntry>]>([
    ['an interactive row that is busy', { status: 'busy' }],
    ['a background row that is working', { kind: 'background', state: 'working', status: null }],
    ['a background row that is working, whatever its status says', { kind: 'background', state: 'working', status: 'idle' }],
  ])('ends the request when the poll shows %s', async (_label, row) => {
    const h = await asked();

    await poll(h, 1500, row);

    expect(h.store.get(SID)).toMatchObject(RUNNING);
  });

  it.each<[string, Partial<AgentsEntry>]>([
    ['an interactive row that waits, with what it waits for', { status: 'waiting', waitingFor: 'permission prompt' }],
    ['an interactive row that waits', { status: 'waiting' }],
    ['a row that is busy and names what it waits for', { status: 'busy', waitingFor: 'dialog open' }],
    ['a background row that is blocked', { kind: 'background', state: 'blocked', status: null, waitingFor: 'input needed' }],
    ['a background row that is blocked and says no more', { kind: 'background', state: 'blocked', status: 'idle' }],
    ['a background row that is working and waits', { kind: 'background', state: 'working', status: 'waiting' }],
  ])('keeps the request while the poll shows %s, however long after the request', async (_label, row) => {
    const h = await asked();

    await poll(h, 1500, row);
    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 60_000, row);
    expect(h.store.get(SID)).toMatchObject(WAITING);
  });

  it('keeps the request while the list says blocked, and ends it with the first poll that says the dialog is gone', async () => {
    const h = await asked();

    await poll(h, 300, BLOCKED);
    await poll(h, 3300, BLOCKED);
    await poll(h, 6300, BLOCKED);
    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 7300, BUSY);   // approved
    expect(h.store.get(SID)).toMatchObject(RUNNING);

    await poll(h, 10_300, BUSY);   // and the command runs on
    expect(h.store.get(SID)).toMatchObject(RUNNING);
  });

  it.each<[string, Partial<AgentsEntry>]>([
    ['says nothing of its state or its status', { status: null }],
    ['says a status that is none of busy, idle or waiting', { status: 'starting' }],
    ['says it has finished (done)', { kind: 'background', state: 'done', status: 'idle' }],
    ['says it has finished (failed)', { kind: 'background', state: 'failed', status: 'idle' }],
    ['says it has finished (stopped)', { kind: 'background', state: 'stopped', status: 'idle' }],
  ])('keeps the request when the row %s: only working and idle are an answer', async (_label, row) => {
    const h = await asked();

    await poll(h, 1500, row);

    expect(h.store.get(SID)?.pendingDecision).toBe(true);
  });

  it('keeps the request when the session is not in the list, or the list is empty: it says nothing of the session', async () => {
    const h = await asked();

    h.agents.length = 0;
    at(h, 1500);
    await h.store.refreshSessions();
    expect(h.store.get(SID)).toMatchObject(WAITING);

    h.agents.push(agent(OTHER, BUSY));
    at(h, 3000);
    await h.store.refreshSessions();
    expect(h.store.get(SID)).toMatchObject(WAITING);
  });

  it('keeps the request when the poll fails, even though the last list that came back said working', async () => {
    const h = await asked();   // the last good list says busy: it was taken before the dialog opened

    h.listAgents.mockRejectedValueOnce(new Error('spawn claude ETIMEDOUT'));
    at(h, 1500);
    await h.store.refreshSessions();
    expect(h.store.get(SID)).toMatchObject(WAITING);

    h.listAgents.mockRejectedValueOnce(new Error('spawn claude ETIMEDOUT'));
    at(h, 60_000);
    await h.store.refreshSessions();
    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 63_000, BUSY);   // the first poll that comes back is the one that counts
    expect(h.store.get(SID)).toMatchObject(RUNNING);
  });

  it('dates a poll by when it was asked for: a list read before the request says nothing of it, however late it comes back', async () => {
    const h = await listed(BUSY);
    let answer!: (rows: AgentsEntry[]) => void;
    h.listAgents.mockImplementationOnce(
      () =>
        new Promise<AgentsEntry[]>((resolve) => {
          answer = resolve;
        }),
    );

    at(h, -500);
    const polling = h.store.refreshSessions();   // asked for before the dialog was raised
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, at(h, -10)));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, at(h, 0)));
    at(h, 1500);
    answer([agent(SID, BUSY)]);   // and answered 1.5 s after the request, with the list as it was before it
    await polling;

    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 4500, BUSY);
    expect(h.store.get(SID)).toMatchObject(RUNNING);
  });

  it('keeps the request when the call is asked for again: the time that counts is the last one', async () => {
    const h = await asked();
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, at(h, 1000)));

    await poll(h, 1500, BUSY);
    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 2000, BUSY);
    expect(h.store.get(SID)).toMatchObject(RUNNING);
  });

  it('ends the requests that are old enough and keeps the others, and the line is the one asked last of those that are left', async () => {
    const h = await asked();
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: LIST }, at(h, 800)));

    await poll(h, 1500, BUSY);
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash List files' });

    await poll(h, 1800, BUSY);
    expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false });
  });

  it('ends every request that is old enough with the one poll', async () => {
    const h = await asked();
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: LIST }, at(h, 100)));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } }, at(h, 200)));
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true, activity: 'Needs permission: Edit /repo/a.ts' });

    await poll(h, 1500, BUSY);

    expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false });
  });

  it('is a new request that the next dialog raises, which the poll that ended the last one did not end', async () => {
    const h = await asked();
    await poll(h, 1500, BUSY);
    expect(h.store.get(SID)).toMatchObject(RUNNING);

    h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, at(h, 20_000)));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: LIST, tool_use_id: 'toolu_2' }, at(h, 20_100)));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: LIST }, at(h, 20_110)));
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash List files' });

    await poll(h, 20_500, BUSY);
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true });

    await poll(h, 21_200, BUSY);
    expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false, activity: 'Running Bash: List files' });
  });

  it('goes on as it does without a request when the call finishes after the poll ended its request', async () => {
    const h = await asked();
    await poll(h, 1500, BUSY);
    expect(h.store.get(SID)).toMatchObject(RUNNING);

    h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, at(h, 90_000)));
    expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false, activity: '' });

    h.agents[0] = agent(SID, IDLE);
    h.store.applyHook(hook('Stop', {}, at(h, 91_000)));
    await h.store.refreshSessions();
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: '' });
  });

  it('shows what the transcript says the call is doing when the hooks gave no line for it', async () => {
    const h = await listed(BUSY);
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(bashRow('toolu_1', T0 - 1000, undefined, PUSH)));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));   // no PreToolUse came
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 1500, BUSY);

    expect(h.store.get(SID)).toMatchObject(RUNNING);
  });

  it('announces the session once when the poll ends the request, and not for the polls after it', async () => {
    const h = await asked();
    const log = record(h.store);

    await poll(h, 500, BUSY);
    await poll(h, 1500, BUSY);
    await poll(h, 4500, BUSY);
    await poll(h, 7500, BUSY);

    expect(log.session.map((summary) => [summary.state, summary.pendingDecision])).toEqual([['working', false]]);
  });

  it('ends the requests of the sessions that the list says that of, and leaves the others alone', async () => {
    const h = await asked();
    h.agents.push(agent(OTHER, BUSY));
    h.store.applyHook(hook('PermissionRequest', { session_id: OTHER, tool_name: 'Bash', tool_input: LIST }, T0));
    await h.store.refreshSessions();
    expect(h.store.get(OTHER)).toMatchObject({ state: 'waiting', pendingDecision: true });

    at(h, 1500);
    h.agents[0] = agent(SID, BUSY);
    h.agents[1] = agent(OTHER, BLOCKED);
    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject(RUNNING);
    expect(h.store.get(OTHER)).toMatchObject({ state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash List files' });
  });

  describe('the transcript is read first, in the same commit', () => {
    const REFUSAL = "The user doesn't want to proceed with this tool use. The tool use was rejected.";

    // what the terminal "No" writes: the result of the call, an error that says the person refused it, and the marker of the interrupted turn
    const refusalRows = (): object[] => [
      {
        type: 'user',
        uuid: 'r-toolu_1',
        timestamp: iso(T0 + 5000),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: REFUSAL, is_error: true }] },
        toolUseResult: 'User rejected tool use',
      },
      {
        type: 'user',
        uuid: 'i-1',
        timestamp: iso(T0 + 5001),
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
      },
    ];

    const approvalRow = (): object => ({
      type: 'user',
      uuid: 'r-toolu_1',
      timestamp: iso(T0 + 5000),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      toolUseResult: { stdout: 'ok' },
    });

    /**
     * A session that was asked for a permission (Bash, `PUSH`) at T0, whose transcript holds the call and, appended after it and not read by anyone yet, `rows`
     * (the refusal, unless said otherwise). `readBefore` is whether the watcher had read the transcript, up to the call, before the rows were written.
     */
    async function unread(over: { rows?: object[]; readBefore?: boolean; requests?: 'main' | 'subagent' | 'none' } = {}): Promise<Harness> {
      const h = await listed(BUSY);
      const path = transcriptPathFor(h.claudeHome, SID);
      writeFileSync(path, jsonl(bashRow('toolu_1', T0 - 1000, undefined, PUSH)));
      const requests = over.requests ?? 'main';
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
      if (requests !== 'none') h.store.applyHook(hook('PermissionRequest', { ...(requests === 'subagent' ? SUB : {}), tool_name: 'Bash', tool_input: PUSH }, T0));
      if (over.readBefore !== false) h.store.refreshTranscript(SID);
      appendFileSync(path, jsonl(...(over.rows ?? refusalRows())));
      return h;
    }

    it.each([true, false])('tells a refusal that nobody has read yet as one, and the session is idle (the transcript was read before the call: %s)', async (readBefore) => {
      const h = await unread({ readBefore });
      expect(h.store.get(SID)).toMatchObject(WAITING);
      const log = record(h.store);

      await poll(h, 1500, IDLE);

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, pendingDecision: false, activity: 'Refused: Bash Push the branch' });
      expect(log.session.map((summary) => [summary.state, summary.pendingDecision, summary.activity])).toEqual([['idle', false, 'Refused: Bash Push the branch']]);
    });

    it('does the same when the list still says busy', async () => {
      const h = await unread();

      await poll(h, 1500, BUSY);

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, activity: 'Refused: Bash Push the branch' });
    });

    it('does not tell an approval as a refusal: a result that is no refusal ends the request as the transcript ends it', async () => {
      const h = await unread({ rows: [approvalRow()] });

      await poll(h, 1500, BUSY);

      expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false });
      expect(h.store.get(SID)?.activity).not.toMatch(/^Refused/);
    });

    it('reads what was appended once: the prompts it holds are announced by that read, and the refresh of the watcher that follows finds nothing to say', async () => {
      const h = await unread({ rows: [...refusalRows(), promptRow('use the other remote', T0 + 5500)] });
      const log = record(h.store);

      await poll(h, 1500, IDLE);
      expect(log.prompt.map((event) => event.text)).toEqual(['use the other remote']);
      const emitted = log.session.length;

      h.store.refreshTranscript(SID);

      expect(log.prompt).toHaveLength(1);
      expect(log.session).toHaveLength(emitted);
      expect(h.store.get(SID)?.transcriptBytes).toBeGreaterThan(0);
    });

    it('reads the transcript of the session that asked and no other: the sessions the poll shows are settled one by one', async () => {
      const h = await unread({ rows: [] });   // the call only, so far
      h.agents.push(agent(OTHER, BUSY));
      const other = transcriptPathFor(h.claudeHome, OTHER);
      writeFileSync(other, jsonl(promptRow('hello', T0 - 5000)));
      await h.store.refreshSessions();   // the poll that finds the other session
      h.store.refreshTranscript(OTHER);   // which the watcher then reads
      const before = h.store.get(OTHER)?.transcriptBytes ?? 0;
      expect(before).toBeGreaterThan(0);
      // and then both transcripts grow, and nobody has read what they got
      appendFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(...refusalRows()));
      appendFileSync(other, jsonl(promptRow('and hello again', T0 + 1000)));

      at(h, 1500);
      h.agents[0] = agent(SID, IDLE);
      await h.store.refreshSessions();

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, activity: 'Refused: Bash Push the branch' });
      expect(h.store.get(OTHER)?.transcriptBytes).toBe(before);
    });

    it.each<[string, 'main' | 'subagent' | 'none', (h: Harness) => Promise<void>]>([
      ['there is no request to end', 'none', (h) => poll(h, 1500, IDLE)],
      ['only a subagent has asked', 'subagent', (h) => poll(h, 1500, IDLE)],
      ['the list says the session is blocked', 'main', (h) => poll(h, 1500, BLOCKED)],
      [
        'the poll fails',
        'main',
        async (h) => {
          h.listAgents.mockRejectedValueOnce(new Error('spawn claude ETIMEDOUT'));
          at(h, 1500);
          await h.store.refreshSessions();
        },
      ],
    ])('leaves the transcript to the watcher when %s: the poll could end nothing', async (_label, requests, run) => {
      const h = await unread({ requests });
      const before = h.store.get(SID)?.transcriptBytes ?? 0;
      expect(before).toBeGreaterThan(0);

      await run(h);

      expect(h.store.get(SID)?.transcriptBytes).toBe(before);
    });

    it('reads, when the poll could end a request, all that was appended since the watcher read it', async () => {
      const h = await unread();
      const path = transcriptPathFor(h.claudeHome, SID);
      expect(h.store.get(SID)?.transcriptBytes).toBeLessThan(statSync(path).size);   // the rows of the refusal are there, unread

      await poll(h, 1500, IDLE);

      expect(h.store.get(SID)?.transcriptBytes).toBe(statSync(path).size);
    });
  });

  describe('what it leaves to the other sources', () => {
    it('leaves the request of a subagent alone: the list has no state of an agent of its own', async () => {
      const h = await asked();
      h.store.applyHook(hook('PermissionRequest', { ...SUB, tool_name: 'Bash', tool_input: LIST }, at(h, 20)));

      await poll(h, 1500, BUSY);

      // the main agent's request is over, the subagent's is not
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash List files' });
      expect(h.store.get(SID)?.subagents[0]).toMatchObject({ agentId: 'a1', activity: 'Needs permission: Bash List files' });

      await poll(h, 90_000, IDLE);
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true });

      h.store.applyHook(hook('PostToolUse', { ...SUB, tool_name: 'Bash', tool_input: LIST }, at(h, 91_000)));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
    });

    it.each(['AskUserQuestion', 'ExitPlanMode'])('leaves the request of %s alone: a question is answered in the transcript, not in the list', async (tool) => {
      const h = await listed(BUSY);
      h.store.applyHook(hook('PermissionRequest', { tool_name: tool, tool_input: QUESTION }, T0));

      await poll(h, 1500, BUSY);
      expect(h.store.get(SID)?.pendingDecision).toBe(true);

      await poll(h, 60_000, IDLE);
      expect(h.store.get(SID)?.pendingDecision).toBe(true);
    });

    describe('a question that is open in the transcript', () => {
      async function questioned(): Promise<Harness> {
        const h = await listed(BUSY);
        writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(askUserRow('toolu_q1', T0 - 1000)));
        h.store.refreshTranscript(SID);
        return h;
      }

      it('is not settled by the list: the dialog of a question is blocked too, and the result in the transcript is what ends it', async () => {
        const h = await questioned();
        h.store.applyHook(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: QUESTION, tool_use_id: 'toolu_q1' }, T0 - 10));
        h.store.applyHook(hook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: QUESTION }, T0));
        const asking = { state: 'waiting', waitingFor: 'question', pendingDecision: true, activity: 'Asking you: Ship order' };
        expect(h.store.get(SID)).toMatchObject(asking);

        await poll(h, 1500, BUSY);
        expect(h.store.get(SID)).toMatchObject(asking);

        await poll(h, 4500, IDLE);
        expect(h.store.get(SID)).toMatchObject(asking);

        appendFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(agentResultRow('toolu_q1', T0 + 20_000, { answers: {} })));
        h.store.refreshTranscript(SID);
        expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, pendingDecision: false });
      });

      it('keeps the request that a permission_prompt Notification made too: it names no call, and may be the question\'s', async () => {
        const h = await questioned();
        h.store.applyHook(hook('Notification', { notification_type: 'permission_prompt' }, T0));
        expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'question', pendingDecision: true });

        await poll(h, 1500, BUSY);

        expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'question', pendingDecision: true });
      });

      it('is waited for whatever the list says, with no request to end', async () => {
        const h = await questioned();

        await poll(h, 1500, BUSY);
        expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'question' });

        await poll(h, 3000, IDLE);
        expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'question' });
      });
    });

    it('ends the request that a permission_prompt Notification made, which comes about 6 s after the dialog, once it is a second old', async () => {
      const h = await asked();
      await poll(h, 1500, BUSY);
      expect(h.store.get(SID)).toMatchObject(RUNNING);

      h.store.applyHook(hook('Notification', { notification_type: 'permission_prompt' }, at(h, 6000)));
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true });

      await poll(h, 6500, BUSY);
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true });

      await poll(h, 7000, BUSY);
      expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false });
    });

    it('does not touch the refusal that the transcript showed first: its line stays, and the poll that follows ends nothing', async () => {
      const h = await listed(BUSY);
      writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(bashRow('toolu_1', T0 - 1000, undefined, PUSH)));
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
      const interrupted = {
        type: 'user',
        uuid: 'i-1',
        timestamp: iso(T0 + 5000),
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
      };
      appendFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(interrupted));
      h.store.refreshTranscript(SID);
      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, activity: 'Refused: Bash Push the branch' });

      await poll(h, 6000, IDLE);

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Refused: Bash Push the branch' });
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Where R58 holds: a session that the list has shown blocked in this run
// ---------------------------------------------------------------------------------------------------------------------

// R58 was verified on Claude Code 2.1.309, whose list shows a session with a dialog open as waiting (a permission prompt). Sessions of other versions run on the
// same machine (2.1.257 and 2.1.258 among them), and a version whose list did not show a dialog would have every request of its sessions ended by the first poll
// a second after it. So the poll ends the requests of a session only once the list has shown that session blocked at least once in this run; until then they
// end as they did before R58, by their own events (the PostToolUse of the call, the transcript, a Stop).
describe('SessionStore: a session that the agents list has never shown blocked', () => {
  async function unseen(): Promise<Harness> {
    const h = harness({ agents: [agent(SID, BUSY)] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(bashRow('toolu_1', T0 - 1000, undefined, PUSH)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
    return h;
  }

  it('keeps its request through polls that say working or idle, however long after the request', async () => {
    const h = await unseen();

    await poll(h, 1500, BUSY);
    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 60_000, IDLE);
    expect(h.store.get(SID)).toMatchObject(WAITING);
  });

  it('has its request ended by the PostToolUse of the call, as before R58', async () => {
    const h = await unseen();
    await poll(h, 1500, BUSY);
    expect(h.store.get(SID)).toMatchObject(WAITING);

    h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, at(h, 90_000)));

    expect(h.store.get(SID)).toMatchObject({ state: 'working', waitingFor: null, pendingDecision: false });
  });

  it('leaves its transcript to the watcher: the poll could end nothing', async () => {
    const h = await unseen();
    appendFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('use the other remote', T0 + 1000)));
    const before = h.store.get(SID)?.transcriptBytes;

    await poll(h, 1500, BUSY);

    expect(h.store.get(SID)?.transcriptBytes).toBe(before);
  });

  it('is one whose requests the poll ends once the list has shown it blocked, and from then on in this run', async () => {
    const h = await unseen();
    await poll(h, 1500, BUSY);
    expect(h.store.get(SID)).toMatchObject(WAITING);

    await poll(h, 3000, BLOCKED);   // the list shows the dialog
    await poll(h, 4500, BUSY);
    expect(h.store.get(SID)).toMatchObject(RUNNING);

    // the next dialog of the session: the list is not asked to show it blocked again
    h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, at(h, 20_000)));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: LIST, tool_use_id: 'toolu_2' }, at(h, 20_100)));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: LIST }, at(h, 20_110)));
    await poll(h, 21_200, BUSY);
    expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false, activity: 'Running Bash: List files' });
  });

  it('has to be shown blocked again after a restart: what the list showed is known for the run it was shown in', async () => {
    const h = await unseen();
    await poll(h, 3000, BLOCKED);
    h.store.close();

    const restarted = harness({ dirs: { claudeHome: h.claudeHome, dataDir: h.dataDir }, agents: [agent(SID, BUSY)], now: T0 + 10_000 });
    await restarted.store.refreshSessions();
    restarted.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: LIST, tool_use_id: 'toolu_2' }, T0 + 10_100));
    restarted.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: LIST }, T0 + 10_110));
    await poll(restarted, 12_000, BUSY);

    expect(restarted.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash List files' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The transcript read of the poll is a refresh like the watcher's
// ---------------------------------------------------------------------------------------------------------------------

describe('SessionStore: the transcript that a poll reads before it settles a session', () => {
  it('is read as the watcher reads it: an Agent call it reads is linked to its meta file in the same session event', async () => {
    const h = await listed(BUSY);
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(bashRow('toolu_1', T0 - 1000, undefined, PUSH)));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
    h.store.refreshTranscript(SID);
    // approved; the call goes on, and the turn launches a subagent: the Agent call and its meta file are written, and the watcher has read neither
    appendFileSync(path, jsonl(agentResultRow('toolu_1', T0 + 400, { stdout: 'ok' }), agentCallRow('toolu_a', T0 + 900, 'u-a')));
    const meta = join(dirname(path), SID, 'subagents', 'agent-a1.meta.json');
    mkdirSync(dirname(meta), { recursive: true });
    writeFileSync(meta, JSON.stringify({ agentType: 'researcher', description: 'Survey', toolUseId: 'toolu_a' }));
    const log = record(h.store);

    await poll(h, 1500, BUSY);

    expect(log.session).toHaveLength(1);
    expect(log.session[0]?.subagents).toEqual([
      expect.objectContaining({ toolUseId: 'toolu_a', agentId: 'a1', transcriptPath: join(dirname(meta), 'agent-a1.jsonl'), status: 'running' }),
    ]);
  });

  it('that fails for one session skips the settle of that session alone, says so once, and every session is synced and the sweep runs as ever', async () => {
    const h = await listed(BUSY);
    h.agents.push(agent(OTHER, BUSY));
    await h.store.refreshSessions();
    // both sessions, which the list has shown blocked, are asked for a permission; a third one ended two days ago
    for (const sessionId of [SID, OTHER]) {
      writeFileSync(transcriptPathFor(h.claudeHome, sessionId), jsonl(bashRow('toolu_1', T0 - 1000, undefined, PUSH)));
      h.store.applyHook(hook('PreToolUse', { session_id: sessionId, tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
      h.store.applyHook(hook('PermissionRequest', { session_id: sessionId, tool_name: 'Bash', tool_input: PUSH }, T0));
    }
    h.agents[1] = agent(OTHER, BLOCKED);
    await h.store.refreshSessions();
    h.clock.now = T0 - 2 * DAY;
    h.store.applyHook(hook('SessionEnd', { session_id: GONE, reason: 'prompt_input_exit' }, T0 - 2 * DAY));
    const log = record(h.store);
    const errors = vi.mocked(console.error);
    errors.mockClear();
    // the first transcript the next poll reads is the one of the first session of the list: that read throws
    vi.spyOn(TranscriptTailer.prototype, 'readNew').mockImplementationOnce(() => {
      throw new Error('EIO: i/o error, read');
    });

    at(h, 1500);
    h.agents[0] = agent(SID, { ...BUSY, name: 'synced' });
    h.agents[1] = agent(OTHER, { ...BUSY, name: 'synced too' });
    await expect(h.store.refreshSessions()).resolves.toBeUndefined();

    expect(h.store.get(SID)).toMatchObject({ ...WAITING, name: 'synced' });
    expect(h.store.get(OTHER)).toMatchObject({ ...RUNNING, name: 'synced too' });
    expect(log.removed).toEqual([GONE]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain(`reading the transcript of session ${SID} before the poll settles it failed: EIO: i/o error, read`);

    // the next poll reads it, and settles it
    await poll(h, 3000, BUSY);
    expect(h.store.get(SID)).toMatchObject(RUNNING);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it('that fails again for the same session is not said again', async () => {
    const h = await asked();
    const errors = vi.mocked(console.error);
    errors.mockClear();
    vi.spyOn(TranscriptTailer.prototype, 'readNew').mockImplementation(() => {
      throw new Error('EIO: i/o error, read');
    });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(bashRow('toolu_1', T0 - 1000, undefined, PUSH)));

    await poll(h, 1500, BUSY);
    await poll(h, 4500, BUSY);

    expect(h.store.get(SID)).toMatchObject(WAITING);
    expect(errors).toHaveBeenCalledTimes(1);
  });
});
