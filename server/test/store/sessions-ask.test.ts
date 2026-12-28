import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SessionSummary } from '@taskmaster/shared';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { Bus } from '../../src/bus';
import { Inbox } from '../../src/store/inbox';
import { Ledger } from '../../src/store/ledger';
import type { AgentsEntry } from '../../src/sources/agents';
import type { Harness } from '../helpers/sessions';
import { DAY, HOUR, SID, T0, agent, askUserRow, bashRow, harness, hook, iso, jsonl, promptRow, record, textRow, transcriptPathFor } from '../helpers/sessions';

// ---------------------------------------------------------------------------------------------------------------------
// Amendment 3 A: a session whose last turn ended by asking the human something (ruling R53)
// ---------------------------------------------------------------------------------------------------------------------

// The transcript's last row is assistant text whose final paragraph asks, and the session is otherwise idle: it waits for a reply, and the
// summary says so (`waitingFor`) and shows the line that asks (`askLine`). Anything that comes after the text takes it back.
describe('SessionStore: a session whose last turn asked the human something', () => {
  const ASKING = 'Both fixes are in. Which one do you want me to ship first?';

  /** A session of the agents list whose process is alive and idle, with a transcript that holds these rows, read once. */
  async function parked(rows: object[], over: Partial<AgentsEntry> = {}): Promise<Harness> {
    const h = harness({ agents: [agent(SID, { status: 'idle', ...over })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(...rows));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    return h;
  }

  const append = (h: Harness, ...rows: object[]): void => {
    appendFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(...rows));
    h.store.refreshTranscript(SID);
  };

  const ASK_AT = T0 - 30_000;

  it('a background row reported blocked with no waitingFor waits for a reply when its transcript asks', async () => {
    const h = await parked([promptRow('ship it', T0 - 60_000), textRow(ASKING, ASK_AT)], { state: 'blocked' });
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });
  });

  // R191: agents' own "blocked" outranks the wording heuristic; the ask line is then the last paragraph of the last text.
  it('R191: a background row reported blocked waits for a reply even when its transcript asks nothing', async () => {
    const h = await parked([promptRow('ship it', T0 - 60_000), textRow('Both fixes are in.', ASK_AT)], { state: 'blocked' });
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: 'Both fixes are in.' });
  });

  it('R191: the live case, "Reply yes to have me create it" with no question mark, waits for a reply with that line', async () => {
    const text = 'The table does not exist yet.\n\nReply yes to have me create it';
    const h = await parked([promptRow('check the table', T0 - 60_000), textRow(text, ASK_AT)], { kind: 'background', state: 'blocked', status: 'waiting', id: 'ee725238' });
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: 'Reply yes to have me create it' });
  });

  it('R191: the fallback line is the last line of the last paragraph, cut to 160', async () => {
    const long = `${'w'.repeat(200)}`;
    const h = await parked([textRow(`First.\n\nline one\n${long}`, ASK_AT)], { state: 'blocked' });
    expect(h.store.get(SID)?.askLine).toBe(`${'w'.repeat(159)}…`);
  });

  it('R191: blocked on a named permission still waits for a permission', async () => {
    const h = await parked([textRow('Both fixes are in.', ASK_AT)], { state: 'blocked', waitingFor: 'permission prompt' });
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'permission', askLine: null });
  });

  it('R191: blocked but busy waits for nothing known', async () => {
    const h = await parked([textRow('Both fixes are in.', ASK_AT)], { state: 'blocked', status: 'busy' });
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: null, askLine: null });
  });

  it('R191: blocked with a named cause waits for nothing known', async () => {
    const h = await parked([textRow('Both fixes are in.', ASK_AT)], { state: 'blocked', waitingFor: 'dialog open' });
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: null, askLine: null });
  });

  it('R191: the inbox gets an asks card for it', async () => {
    const text = 'The table does not exist yet.\n\nReply yes to have me create it';
    const h = await parked([promptRow('check the table', T0 - 60_000), textRow(text, ASK_AT)], { kind: 'background', state: 'blocked', status: 'waiting', id: 'ee725238' });
    const inbox = new Inbox({
      sessions: h.store, decisions: Object.assign(new EventEmitter(), { pending: () => [] }) as never,
      glossary: Object.assign(new EventEmitter(), { proposals: () => [] }) as never,
      seenFile: join(h.dataDir, 'inbox', 'seen.json'), bus: new Bus(), ledger: new Ledger(join(h.dataDir, 'ledger')), now: () => h.clock.now,
    });
    expect(inbox.list().find((item) => item.sessionId === SID)).toMatchObject({ kind: 'asks', ask: 'Reply yes to have me create it' });
  });

  it('is waiting for a reply, with the line that asks, when its transcript ends with text that asks', async () => {
    const h = await parked([promptRow('ship it', T0 - 60_000), textRow(ASKING, ASK_AT)]);

    expect(h.store.get(SID)).toMatchObject({
      state: 'waiting',
      waitingFor: 'reply',
      askLine: ASKING,
      activity: ASKING,
      pendingDecision: false,
      alive: true,
    });
  });

  it.each([
    ['a question mark at the end', 'All three tasks are done. Want me to also add the tests?'],
    ['a phrase of the list', 'The branch is pushed. Let me know when you have looked at it.'],
  ])('is found by %s', async (_label, words) => {
    const h = await parked([textRow(words, ASK_AT)]);

    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: words });
  });

  it('is idle, waiting for nothing, when the final paragraph does not ask', async () => {
    const h = await parked([promptRow('ship it', T0 - 60_000), textRow('Both fixes are in and the tests pass. The branch is pushed.', ASK_AT)]);

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });
  });

  it('looks at the final paragraph only: an ask in an earlier paragraph does not count, one in the last does', async () => {
    const earlier = await parked([textRow('Should I also touch the docs?\n\nNo need, they are fine. All done and pushed.', ASK_AT)]);
    expect(earlier.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });

    const last = await parked([textRow('All done and pushed.\n\nWhich one do you want next,\nthe docs or the tests?', ASK_AT)]);
    expect(last.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: 'the docs or the tests?' });
  });

  it('shows the last non-empty line of the paragraph, cut to 160 characters', async () => {
    const long = `Two things I need from you.\n${'x'.repeat(300)}`;
    const h = await parked([textRow(long, ASK_AT)]);

    expect(h.store.get(SID)?.askLine).toBe(`${'x'.repeat(159)}…`);
  });

  it('is idle when a tool call follows the text that asks, in its own row or in the same one', async () => {
    const own = await parked([textRow(ASKING, ASK_AT), bashRow('toolu_1', ASK_AT + 1000)]);
    expect(own.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null, activity: 'Running Bash: List files' });

    const same = await parked([bashRow('toolu_2', ASK_AT, ASKING)]);
    expect(same.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });
  });

  it('is idle again when a prompt follows in the transcript, and waits again when the answer to it asks once more', async () => {
    const h = await parked([textRow(ASKING, ASK_AT)]);
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply' });

    append(h, promptRow('the first one', T0 - 10_000));
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });

    append(h, textRow('Shipped. Anything else you want me to tell the team?', T0 - 5_000));
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: 'Shipped. Anything else you want me to tell the team?' });
  });

  it('is idle again at the UserPromptSubmit of the prompt, before the transcript shows the prompt', async () => {
    const h = await parked([textRow(ASKING, ASK_AT)]);
    const log = record(h.store);

    h.store.applyHook(hook('UserPromptSubmit', { prompt: 'the first one' }, T0));

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null, activity: 'Prompt: the first one' });
    expect(log.session.map((summary) => summary.state)).toEqual(['idle']);

    // the transcript catches up: the prompt row is the last row now
    append(h, promptRow('the first one', T0 + 100));
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null });
  });

  it('waits for what the assistant asks after the prompt, however the prompt hook and the transcript came', async () => {
    const h = await parked([textRow(ASKING, ASK_AT)]);
    h.store.applyHook(hook('UserPromptSubmit', { prompt: 'the first one' }, T0));

    append(h, promptRow('the first one', T0 + 100), textRow('Shipped. Do you want a summary for the team?', T0 + 20_000));

    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: 'Shipped. Do you want a summary for the team?' });
  });

  it('is not cleared by a UserPromptSubmit of a subagent reporting back, which is no one answering', async () => {
    const h = await parked([textRow(ASKING, ASK_AT)]);

    h.store.applyHook(hook('UserPromptSubmit', { agent_id: 'a1', agent_type: 'Explore', prompt: 'Found three retry sites.' }, T0));

    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply' });
  });

  // The row of a user that the harness wrote is no answer to the question: the caveat and the echo of a local command (`/context`), the output of a
  // command, a notification of a finished background task, a message of another session. Only a tool result, a prompt of the person, the interrupt of
  // the turn, or the assistant going on put an end to it.
  describe('rows the harness wrote after the text that asks', () => {
    const userRow = (content: string, at: number, over: Record<string, unknown> = {}): object => ({
      type: 'user',
      uuid: `h-${String(at)}`,
      timestamp: iso(at),
      message: { role: 'user', content },
      ...over,
    });
    const CAVEAT = userRow(
      '<local-command-caveat>Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these messages or otherwise consider them in your response unless the user explicitly asks you to.</local-command-caveat>',
      T0 - 20_000,
      { isMeta: true },
    );
    const COMMAND = userRow('<command-name>/context</command-name>\n            <command-message>context</command-message>\n            <command-args></command-args>', T0 - 19_000);
    const OUTPUT = userRow('<local-command-stdout>Context Usage: 132k tokens</local-command-stdout>', T0 - 18_000);

    it('leave it waiting for a reply: the caveat and the echo of a local command, and its output', async () => {
      const h = await parked([promptRow('ship it', T0 - 60_000), textRow(ASKING, ASK_AT)]);

      append(h, CAVEAT, COMMAND);
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });

      append(h, OUTPUT);
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });
    });

    it.each([
      ['a typed shell command', userRow('<bash-input>git status</bash-input>', T0 - 20_000)],
      ['the output of a typed shell command', userRow('<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>', T0 - 19_000, { origin: { kind: 'human' } })],
      ['a notification of a finished background task', userRow('<task-notification>\n<task-id>a2d142d324880f78f</task-id>\n</task-notification>', T0 - 20_000, { origin: { kind: 'task-notification' } })],
      ['a message of another session', userRow('Another Claude session sent a message', T0 - 20_000, { isMeta: true, origin: { kind: 'peer' } })],
      ['a system notification', userRow('[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.', T0 - 20_000)],
      ['a row of the harness that is a user row (isMeta)', userRow('Base directory for this skill: /skills/x', T0 - 20_000, { isMeta: true })],
    ])('leave it waiting for a reply: %s', async (_label, row) => {
      const h = await parked([textRow(ASKING, ASK_AT)]);

      append(h, row);

      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });
    });

    it('end it when a prompt of the person comes after them', async () => {
      const h = await parked([textRow(ASKING, ASK_AT)]);
      append(h, CAVEAT, COMMAND, OUTPUT);
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply' });

      append(h, promptRow('the first one', T0 - 10_000));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });
    });

    it('end it when the answer is the result of a tool call, or an interrupt of the turn', async () => {
      const tool = await parked([textRow(ASKING, ASK_AT)]);
      append(tool, CAVEAT, { type: 'user', uuid: 'r1', timestamp: iso(T0 - 15_000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } });
      expect(tool.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null });

      const interrupted = await parked([textRow(ASKING, ASK_AT)]);
      append(interrupted, COMMAND, { type: 'user', uuid: 'i1', timestamp: iso(T0 - 15_000), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
      expect(interrupted.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null });
    });

    it('are not what a UserPromptSubmit of a slash command is, either: the command is no answer, and the next prompt of the person is', async () => {
      const h = await parked([textRow(ASKING, ASK_AT)]);

      h.store.applyHook(hook('UserPromptSubmit', { prompt: '/context' }, T0));
      h.store.applyHook(hook('UserPromptSubmit', { prompt: '  /help' }, T0 + 1000));
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });

      h.store.applyHook(hook('UserPromptSubmit', { prompt: 'the first one' }, T0 + 2000));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });
    });

    it('go with a slash command that starts a turn: its rows are the harness\'s, and the answer of the assistant is what replaces the ask', async () => {
      const h = await parked([textRow(ASKING, ASK_AT)], { status: 'busy' });
      h.store.applyHook(hook('UserPromptSubmit', { prompt: '/doctor' }, T0));
      append(h, userRow('<command-message>doctor</command-message>\n<command-name>/doctor</command-name>', T0 + 100, { origin: { kind: 'human' } }), userRow('# Claude Code Doctor\n\nHealth-check my setup.', T0 + 100, { isMeta: true }));
      expect(h.store.get(SID)).toMatchObject({ state: 'working', waitingFor: null });   // the turn is running: the list says busy

      h.agents[0] = agent(SID, { status: 'idle' });
      await h.store.refreshSessions();
      append(h, textRow('Everything is installed. Want me to fix the two warnings?', T0 + 20_000));
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: 'Everything is installed. Want me to fix the two warnings?' });
    });
  });

  // What counts as asking is read from the final paragraph of the text, as ask.ts and the facts say it: whole words, a question mark that markup may
  // follow, the paragraph before a block of code, the line as it is and not as the cut paragraph leaves it.
  describe('what the final paragraph is, and what asks in it', () => {
    it('does not take a phrase inside a longer word: "confirmed" says what was done, it asks nothing', async () => {
      const h = await parked([textRow('The fix is in. I confirmed that the tests pass and the build is green.', ASK_AT)]);

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });
    });

    it('takes the paragraph before the code that ends the text: the question above a diff', async () => {
      const h = await parked([textRow('Here is the change.\n\nWant me to apply it?\n\n```diff\n-old\n\n+new?\n```', ASK_AT)]);

      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: 'Want me to apply it?' });
    });

    it('takes no ask from a text that is only code, whatever the code says', async () => {
      const h = await parked([textRow('```js\nconst really = confirm(\'Should I go on?\');\n```', ASK_AT)]);

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });
    });

    it.each([
      ['bold', '**Which approach do you prefer?**'],
      ['a closing bracket', 'Both work (which is better?)'],
      ['a closing quote', 'He asked "is that right?"'],
      ['a curly quote', 'Er fragte: “Stimmt das?”'],
      ['the full-width question mark', '進めますか？'],
    ])('takes a question mark that ends the text, with %s after it', async (_label, words) => {
      const h = await parked([textRow(`Done.\n\n${words}`, ASK_AT)]);

      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: words });
    });

    it('shows the first 160 characters of a last line that is longer than the paragraph is kept, not what the cut leaves of it', async () => {
      const line = `Start of the line. ${'z'.repeat(1_480)} Shall I continue?`;
      const h = await parked([textRow(`Earlier.\n\n${line}`, ASK_AT)]);

      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply' });
      expect(h.store.get(SID)?.askLine).toBe(`${line.slice(0, 159)}…`);
    });
  });

  it('is not waiting when the process is gone', async () => {
    const dead = harness({ agents: [agent(SID, { status: 'idle' })], alive: [] });
    writeFileSync(transcriptPathFor(dead.claudeHome, SID), jsonl(textRow(ASKING, ASK_AT)));
    await dead.store.refreshSessions();
    dead.store.refreshTranscript(SID);
    expect(dead.store.get(SID)).toMatchObject({ state: 'idle', alive: false, waitingFor: null, askLine: null });
  });

  describe('against what else the session says', () => {
    it('is working, not waiting, when the agents list says the session is busy or working: a turn that runs has text rows in it', async () => {
      const busy = await parked([textRow(ASKING, ASK_AT)], { status: 'busy' });
      expect(busy.store.get(SID)).toMatchObject({ state: 'working', waitingFor: null, askLine: null });

      const working = await parked([textRow(ASKING, ASK_AT)], { kind: 'background', state: 'working', status: 'busy', id: 'ee725238' });
      expect(working.store.get(SID)).toMatchObject({ state: 'working', waitingFor: null, askLine: null });
    });

    it('goes back to waiting for the reply when the list says the session is idle again', async () => {
      const h = await parked([textRow(ASKING, ASK_AT)], { status: 'busy' });
      expect(h.store.get(SID)?.state).toBe('working');

      h.agents[0] = agent(SID, { status: 'idle' });
      await h.store.refreshSessions();

      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });
    });

    it('yields to a pending permission request: the session waits for a permission, shows its line and no ask line', async () => {
      const h = await parked([textRow(ASKING, ASK_AT)]);

      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: { description: 'Push the branch' } }, T0));
      expect(h.store.get(SID)).toMatchObject({
        state: 'waiting',
        waitingFor: 'permission',
        askLine: null,
        pendingDecision: true,
        activity: 'Needs permission: Bash Push the branch',
      });

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: { description: 'Push the branch' } }, T0 + 1000));
      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });
    });

    it('yields to a question that is open in the transcript: AskUserQuestion after the text, which is no longer the last row', async () => {
      const h = await parked([textRow(ASKING, ASK_AT), askUserRow('toolu_q1', ASK_AT + 1000)]);

      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'question', askLine: null, activity: 'Asking you: Ship order' });
    });

    it('yields to the agents list naming a cause: the session waits, for a cause that is not known', async () => {
      const h = await parked([textRow(ASKING, ASK_AT)], { kind: 'background', state: 'blocked', status: 'waiting', id: 'ee725238', waitingFor: 'dialog open' });

      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: null, askLine: null });
    });

    it('is done when the session ended, and nothing is waited for', async () => {
      const h = await parked([textRow(ASKING, ASK_AT)]);

      h.store.applyHook(hook('SessionEnd', { reason: 'logout' }, T0));

      expect(h.store.get(SID)).toMatchObject({ state: 'done', waitingFor: null, askLine: null });
    });

    // Reply outranks stale on purpose: a question that has been waiting for weeks is still a question, and the card says so and shows it.
    it('waits for the reply, and is not stale, however long the session has been parked on its question', async () => {
      const h = await parked([textRow(ASKING, ASK_AT)]);

      h.clock.now = T0 + 30 * DAY;
      await h.store.refreshSessions();

      expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply' });
    });
  });

  describe('what the summary says of it', () => {
    it('says `permission` and `question` for the other two kinds of waiting, and null when the session is not waiting', async () => {
      const idle = await parked([textRow('Done.', ASK_AT)]);
      expect(idle.store.get(SID)).toMatchObject({ waitingFor: null, askLine: null });

      idle.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: { description: 'x' } }, T0));
      expect(idle.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'permission', askLine: null });

      const listed = await parked([askUserRow('toolu_q1', ASK_AT)]);
      expect(listed.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'question', askLine: null });
    });

    it('announces the session once when it starts to ask, and once when it stops', async () => {
      const h = harness({ agents: [agent(SID, { status: 'idle' })] });
      const path = transcriptPathFor(h.claudeHome, SID);
      writeFileSync(path, jsonl(promptRow('ship it', T0 - 60_000)));
      await h.store.refreshSessions();
      h.store.refreshTranscript(SID);
      const log = record(h.store);

      append(h, textRow(ASKING, ASK_AT));
      h.store.refreshTranscript(SID);   // nothing appended
      append(h, promptRow('the first one', T0 - 10_000));

      expect(log.session.map((summary) => [summary.state, summary.waitingFor, summary.askLine])).toEqual([
        ['waiting', 'reply', ASKING],
        ['idle', null, null],
      ]);
    });

    it('is saved with the summary, and a restart reads it back', async () => {
      const h = await parked([textRow(ASKING, ASK_AT)]);
      h.store.flush();

      const saved = JSON.parse(readFileSync(join(h.savedDir, `${SID}.json`), 'utf8')) as SessionSummary;
      expect(saved).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });

      const restarted = harness({ dirs: { claudeHome: h.claudeHome, dataDir: h.dataDir } });
      expect(restarted.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });
    });
  });

  // What Claude Code wrote when the controller's own session stopped and waited for Meet on 2026-10-23: the last two paragraphs of its last
  // assistant text, as the transcript has them (the text before them is left out). The final paragraph is the list of two items.
  it('is waiting for a reply for the real final paragraph of the controller session, and shows the second item, cut at 160 characters', async () => {
    const real = [
      '**Two things I need from you**',
      '',
      '1. Confirm the install: reply "go" and I dispatch Task 13 (or "no" and I stop here with the hooks uninstalled; the board keeps working from transcripts and the agents list, without permission and tool events).',
      '2. Optional: the context-window figure comes from a config map of documented window sizes (1M for the Claude 5 family, 200K for Haiku 4.5). Claude Code\'s statusline receives the exact `context_window` it uses; a small statusline script could write that JSON to disk so the board shows the real window per session. Say "statusline too" if you want that added as a follow-up after Task 13, otherwise it stays on the list for a later slice.',
    ].join('\n');
    const h = await parked([textRow(real, ASK_AT)]);

    expect(h.store.get(SID)).toMatchObject({
      state: 'waiting',
      waitingFor: 'reply',
      askLine:
        "2. Optional: the context-window figure comes from a config map of documented window sizes (1M for the Claude 5 family, 200K for Haiku 4.5). Claude Code's statu…",
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Ruling R59: a UserPromptSubmit that the harness wrote is not a prompt of the person
// ---------------------------------------------------------------------------------------------------------------------

// Claude Code delivers through UserPromptSubmit what it writes into the conversation itself: a subagent's hand-back and a message of another session
// (`<agent-message from="...">`, 49 rows of one day's ledger), the notification of a finished task (`<task-notification>`, 25 rows), the interrupt marker,
// the echoes of a command. None of the 140 UserPromptSubmit rows of that day carries an agent_id: the text is what tells them from a prompt, by the
// prefixes the transcript reader goes by (NOT_A_PROMPT). Such a hook answers nothing: the requests, the wait for a reply and the line stay as they were.
describe('SessionStore: a UserPromptSubmit that the harness wrote (ruling R59)', () => {
  const ASKING = 'Both fixes are in. Which one do you want me to ship first?';
  const PUSH = { description: 'Push the branch', command: 'git push' };
  const SUB = { agent_id: 'a1', agent_type: 'Explore' };
  const HARNESS: [string, string][] = [
    [
      'a task notification',
      '<task-notification>\n<task-id>a0882ca673569764f</task-id>\n<status>completed</status>\n<summary>Agent "Count .ts files in server/src" finished</summary>\n<result>28</result>\n</task-notification>',
    ],
    [
      "a subagent's hand-back",
      '<agent-message from="ab588ba00187d6359">\n[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:\n  Status: DONE\n</agent-message>',
    ],
    ['a message of another session, after a line break', '\n<agent-message from="x">\nThe tests pass on my side.\n</agent-message>'],
  ];

  /** A session of the agents list, alive and idle, with a transcript of these rows, read. */
  async function session(rows: object[] = []): Promise<Harness> {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(...rows));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    return h;
  }

  it.each(HARNESS)('leaves a request of the main agent pending, and its line: %s', async (_label, prompt) => {
    const h = await session();
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
    const before = h.store.get(SID);
    expect(before).toMatchObject({ state: 'waiting', waitingFor: 'permission', pendingDecision: true, activity: 'Needs permission: Bash Push the branch' });

    h.store.applyHook(hook('UserPromptSubmit', { prompt }, T0 + 1000));

    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'permission', pendingDecision: true, activity: 'Needs permission: Bash Push the branch' });
  });

  it.each(HARNESS)("leaves a subagent's request pending, and the subagent's line: %s", async (_label, prompt) => {
    const h = await session();
    h.store.applyHook(hook('PermissionRequest', { ...SUB, tool_name: 'Bash', tool_input: PUSH }, T0));

    h.store.applyHook(hook('UserPromptSubmit', { prompt }, T0 + 1000));

    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash Push the branch' });
    expect(h.store.get(SID)?.subagents[0]).toMatchObject({ agentId: 'a1', activity: 'Needs permission: Bash Push the branch' });
  });

  it.each(HARNESS)('leaves the wait for a reply, and the line that asks: %s', async (_label, prompt) => {
    const h = await session([promptRow('ship it', T0 - 60_000), textRow(ASKING, T0 - 30_000)]);
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING, activity: ASKING });

    h.store.applyHook(hook('UserPromptSubmit', { prompt }, T0));

    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING, activity: ASKING });
  });

  it('says no more of one than that the session was heard from: no prompt is announced, and only the time of the last update moves', async () => {
    const h = await session([textRow(ASKING, T0 - 30_000)]);
    const before = h.store.get(SID);
    const log = record(h.store);

    for (const [, prompt] of HARNESS) h.store.applyHook(hook('UserPromptSubmit', { prompt }, T0));

    expect(log.prompt).toEqual([]);
    expect(log.session.map((summary) => ({ ...summary, updatedAt: 0 }))).toEqual([{ ...before, updatedAt: 0 }]);
    expect(h.store.get(SID)?.updatedAt).toBe(T0);
  });

  it('still ends all of that for a prompt of the person: the requests, the wait for a reply, and the line says the prompt', async () => {
    const h = await session([textRow(ASKING, T0 - 30_000)]);
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
    h.store.applyHook(hook('PermissionRequest', { ...SUB, tool_name: 'Bash', tool_input: PUSH }, T0 + 10));

    h.store.applyHook(hook('UserPromptSubmit', { prompt: 'why does a <task-notification> show up in the log?' }, T0 + 1000));

    expect(h.store.get(SID)).toMatchObject({
      state: 'idle',
      waitingFor: null,
      askLine: null,
      pendingDecision: false,
      activity: 'Prompt: why does a <task-notification> show up in the log?',
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A session parked for longer than the stale threshold, whatever it waits for: `staleAged`
// ---------------------------------------------------------------------------------------------------------------------

// `reply` outranks `stale`, so a session parked on a question for weeks is waiting, and its card had no kill line, which only the state `stale` drew. The
// summary says whether the process has sat idle past the stale threshold apart from the state: the card draws the kill line whenever it does.
describe('SessionStore: staleAged', () => {
  const ASKING = 'Both fixes are in. Which one do you want me to ship first?';

  /** A session of the agents list, alive and idle, started `startedAgo` before T0, whose transcript holds these rows, read. */
  async function parkedSince(startedAgo: number, rows: object[], over: Partial<AgentsEntry> = {}): Promise<Harness> {
    const h = harness({ agents: [agent(SID, { status: 'idle', startedAt: T0 - startedAgo, ...over })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(...rows));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    return h;
  }

  it('is true for a session that has waited for a reply longer than staleAfterDays, which is waiting and not stale', async () => {
    const h = await parkedSince(30 * DAY, [textRow(ASKING, T0 - 8 * DAY)]);

    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING, staleAged: true });
  });

  it('is false for one that asked within staleAfterDays', async () => {
    const h = await parkedSince(30 * DAY, [textRow(ASKING, T0 - 6 * DAY)]);

    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', staleAged: false });
  });

  it('is true for a stale session and false for an idle one, as the state says', async () => {
    const stale = await parkedSince(30 * DAY, [textRow('All done, the branch is pushed.', T0 - 8 * DAY)]);
    expect(stale.store.get(SID)).toMatchObject({ state: 'stale', staleAged: true });

    const idle = await parkedSince(30 * DAY, [textRow('All done, the branch is pushed.', T0 - HOUR)]);
    expect(idle.store.get(SID)).toMatchObject({ state: 'idle', staleAged: false });
  });

  it('is false for a session that is done, or whose turn is running, or whose process is gone, however old', async () => {
    const done = await parkedSince(30 * DAY, [textRow(ASKING, T0 - 8 * DAY)]);
    done.store.applyHook(hook('SessionEnd', { reason: 'prompt_input_exit' }, T0 - 8 * DAY));
    expect(done.store.get(SID)).toMatchObject({ state: 'done', staleAged: false });

    const busy = await parkedSince(30 * DAY, [textRow(ASKING, T0 - 8 * DAY)], { status: 'busy' });
    expect(busy.store.get(SID)).toMatchObject({ state: 'working', staleAged: false });

    const gone = await parkedSince(30 * DAY, [textRow(ASKING, T0 - 8 * DAY)]);
    gone.alive.clear();
    await gone.store.refreshSessions();
    expect(gone.store.get(SID)).toMatchObject({ alive: false, staleAged: false });
  });

  it('is saved with the summary, and read back', async () => {
    const h = await parkedSince(30 * DAY, [textRow(ASKING, T0 - 8 * DAY)]);
    h.store.flush();

    expect(JSON.parse(readFileSync(join(h.savedDir, `${SID}.json`), 'utf8'))).toMatchObject({ staleAged: true });
    const restarted = harness({ dirs: { claudeHome: h.claudeHome, dataDir: h.dataDir } });
    expect(restarted.store.get(SID)).toMatchObject({ staleAged: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The wait for a reply across a restart, before the transcript has been read
// ---------------------------------------------------------------------------------------------------------------------

// The model, the effort and the activity of a summary saved by the last run stand in until the transcript is read in this run, and so do the wait for a reply
// and its line: a session whose transcript cannot be found (it was moved, or the file is not there yet) still waits for the person after a restart.
describe('SessionStore: a reply that was waited for when the server stopped', () => {
  const ASKING = 'Both fixes are in. Which one do you want me to ship first?';

  async function restartedWithoutTranscript(): Promise<{ restarted: Harness; path: string }> {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(textRow(ASKING, T0 - 30_000)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });
    h.store.close();
    rmSync(path);   // and the transcript is not where it was

    const restarted = harness({ dirs: { claudeHome: h.claudeHome, dataDir: h.dataDir }, agents: [agent(SID, { status: 'idle' })], now: T0 + 60_000 });
    await restarted.store.refreshSessions();
    restarted.store.refreshTranscript(SID);
    return { restarted, path };
  }

  it('is still waited for, with the saved line, while no transcript has been read in this run', async () => {
    const { restarted } = await restartedWithoutTranscript();

    expect(restarted.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'reply', askLine: ASKING });
  });

  it('gives way to the transcript once one is read: what it says is what counts', async () => {
    const { restarted, path } = await restartedWithoutTranscript();

    writeFileSync(path, jsonl(textRow(ASKING, T0 - 30_000), promptRow('the first one', T0 + 30_000)));
    restarted.store.refreshTranscript(SID);

    expect(restarted.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });
  });

  it('is answered by a prompt of the person in this run, as the transcript\'s would be', async () => {
    const { restarted } = await restartedWithoutTranscript();

    restarted.store.applyHook(hook('UserPromptSubmit', { prompt: 'the first one' }, T0 + 61_000));

    expect(restarted.store.get(SID)).toMatchObject({ waitingFor: null, askLine: null });
  });

  it('is not made up for a session that waited for nothing', async () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    const path = transcriptPathFor(h.claudeHome, SID);
    writeFileSync(path, jsonl(textRow('All done, the branch is pushed.', T0 - 30_000)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    h.store.close();
    rmSync(path);

    const restarted = harness({ dirs: { claudeHome: h.claudeHome, dataDir: h.dataDir }, agents: [agent(SID, { status: 'idle' })], now: T0 + 60_000 });
    await restarted.store.refreshSessions();

    expect(restarted.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, askLine: null });
  });
});
