import { appendFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Harness } from '../helpers/sessions';
import { SID, T0, agent, askUserRow, bashRow, harness, hook, iso, jsonl, promptRow, record, transcriptPathFor } from '../helpers/sessions';

// ---------------------------------------------------------------------------------------------------------------------
// Ruling R55: a permission request is also answered in the transcript
// ---------------------------------------------------------------------------------------------------------------------

// The terminal "No" on a permission dialog refuses the call and interrupts the turn, and none of the hook events that clear a request (PostToolUse,
// PermissionDenied, Stop...) fires. The transcript is what shows it: a tool_result for the call, and a user row "[Request interrupted by user for tool
// use]". A request carries the id of its call: from the PermissionRequest payload when it has one, else from the PreToolUse of the same call (which
// has one, and comes first).
describe('SessionStore: a permission request that the transcript shows answered', () => {
  const PUSH = { description: 'Push the branch', command: 'git push' };
  const LIST = { description: 'List files', command: 'ls' };
  const REFUSED = "The user doesn't want to proceed with this tool use. The tool use was rejected.";

  const resultRow = (toolUseId: string, at: number, isError = false): object => ({
    type: 'user',
    uuid: `r-${toolUseId}`,
    timestamp: iso(at),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: isError ? REFUSED : 'ok', ...(isError ? { is_error: true } : {}) }] },
    toolUseResult: isError ? 'User rejected tool use' : { stdout: 'ok' },
  });

  const interruptRow = (at: number, forToolUse = true): object => ({
    type: 'user',
    uuid: `i-${String(at)}`,
    timestamp: iso(at),
    message: { role: 'user', content: [{ type: 'text', text: forToolUse ? '[Request interrupted by user for tool use]' : '[Request interrupted by user]' }] },
  });

  /** A session of the hooks, with an empty transcript file, that has been asked for a permission (Bash, `PUSH`) at T0, as the real events come: PreToolUse, then PermissionRequest. */
  function asked(over: { preToolUse?: boolean; id?: string; requestId?: string; at?: number } = {}): Harness {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), '');
    const at = over.at ?? T0;
    if (over.preToolUse !== false) h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: over.id ?? 'toolu_1' }, at - 10));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH, ...(over.requestId === undefined ? {} : { tool_use_id: over.requestId }) }, at));
    h.store.refreshTranscript(SID);
    return h;
  }

  const append = (h: Harness, ...rows: object[]): void => {
    appendFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(...rows));
    h.store.refreshTranscript(SID);
  };

  const WAITING = { state: 'waiting', waitingFor: 'permission', pendingDecision: true, activity: 'Needs permission: Bash Push the branch' };
  const CLEARED = { pendingDecision: false, waitingFor: null };

  it('is cleared by the interrupt marker that the refusal writes, dated after the request', () => {
    const h = asked();
    expect(h.store.get(SID)).toMatchObject(WAITING);

    append(h, resultRow('toolu_1', T0 + 5000, true), interruptRow(T0 + 5001));

    expect(h.store.get(SID)).toMatchObject({ ...CLEARED, state: 'idle', activity: 'Refused: Bash Push the branch' });
  });

  it('is cleared by the interrupt marker that Esc on the dialog of an AskUserQuestion writes, which has a request of its own', () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), '');
    const question = { questions: [{ header: 'Ship order', question: 'Which one first?' }] };
    h.store.applyHook(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: question, tool_use_id: 'toolu_q1' }, T0 - 10));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: question }, T0));
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true });

    append(h, interruptRow(T0 + 5000));   // and no hook event follows: not Stop, PostToolUseFailure, PermissionDenied or idle_prompt

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, waitingFor: null });
  });

  it('is cleared by the interrupt marker alone, when the request names no call', () => {
    const h = asked({ preToolUse: false });
    expect(h.store.get(SID)).toMatchObject(WAITING);

    append(h, interruptRow(T0 + 5000));

    expect(h.store.get(SID)).toMatchObject({ ...CLEARED, state: 'idle' });
  });

  it('is cleared by the interrupt marker of an interrupted turn too, not only the one for a tool use', () => {
    const h = asked({ preToolUse: false });

    append(h, interruptRow(T0 + 5000, false));

    expect(h.store.get(SID)?.pendingDecision).toBe(false);
  });

  it('is cleared by the result for its call, which it knew from the PreToolUse of the call', () => {
    const h = asked();

    append(h, resultRow('toolu_1', T0 + 5000, true));

    expect(h.store.get(SID)).toMatchObject({ ...CLEARED, state: 'idle', activity: 'Refused: Bash Push the branch' });
  });

  it('is cleared by a result that has no time, which cannot be shown to be older than the request', () => {
    const h = asked();

    append(h, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } });

    expect(h.store.get(SID)).toMatchObject({ ...CLEARED, state: 'idle' });
  });

  it('is cleared by the result for its call when the PermissionRequest carries the id itself', () => {
    const h = asked({ preToolUse: false, requestId: 'toolu_9' });

    append(h, resultRow('toolu_9', T0 + 5000));

    expect(h.store.get(SID)).toMatchObject({ ...CLEARED, state: 'idle' });
  });

  it('is not cleared by a result for another call: not before the request, not after it, not for another call of the same tool and input', () => {
    const h = asked();

    // read after the request, though written before it
    append(h, resultRow('toolu_0', T0 - 60_000), interruptRow(T0 - 59_000));
    expect(h.store.get(SID)).toMatchObject(WAITING);

    // written after it, for a call that is not the one asked about
    append(h, resultRow('toolu_other', T0 + 5000), resultRow('toolu_2', T0 + 6000, true));
    expect(h.store.get(SID)).toMatchObject(WAITING);

    // and the call itself is what clears it
    append(h, resultRow('toolu_1', T0 + 7000));
    expect(h.store.get(SID)).toMatchObject(CLEARED);
  });

  it('is not cleared by an interrupt marker dated before the request, however late it is read', () => {
    const h = asked();

    append(h, interruptRow(T0 - 1));

    expect(h.store.get(SID)).toMatchObject(WAITING);
  });

  it('is not cleared by rows that are not an answer: a prompt, assistant text, a later tool call', () => {
    const h = asked();

    append(h, promptRow('why', T0 + 1000), { type: 'assistant', timestamp: iso(T0 + 2000), message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'hm' }] } });

    expect(h.store.get(SID)).toMatchObject(WAITING);
  });

  it('keeps the call of each request apart: the results of two calls clear their own requests', () => {
    const h = asked();
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: LIST, tool_use_id: 'toolu_2' }, T0 + 500));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: LIST }, T0 + 510));
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, activity: 'Needs permission: Bash List files' });

    append(h, resultRow('toolu_2', T0 + 5000));
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Needs permission: Bash Push the branch' });

    append(h, resultRow('toolu_1', T0 + 6000));
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle' });
  });

  it('takes the id of the call with the same tool and input of the same agent, not of the PreToolUse that came last', () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), '');
    // what the real events were: the call that needs permission, a parallel Read that does not, then the PermissionRequest
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_push' }, T0 - 800));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/a' }, tool_use_id: 'toolu_read' }, T0 - 60));
    h.store.applyHook(hook('PreToolUse', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_sub' }, T0 - 30));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));

    append(h, resultRow('toolu_read', T0 + 100), resultRow('toolu_sub', T0 + 200));
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });

    append(h, resultRow('toolu_push', T0 + 5000, true));
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle' });
  });

  it('is not cleared by the result of an earlier call of the same tool and input, which it took for its own when its PreToolUse had not come yet', () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    // the same push was run earlier (its result is in the transcript); this time the PermissionRequest overtakes the PreToolUse of the new call
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_old' }, T0 - 60_000));
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(resultRow('toolu_old', T0 - 59_000)));
    h.store.refreshTranscript(SID);

    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
    expect(h.store.get(SID)).toMatchObject(WAITING);

    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_new' }, T0 + 5));
    append(h, interruptRow(T0 + 5000));   // and the refusal is still answered by the marker
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle' });
  });

  it('leaves a subagent\'s request alone: the interrupt is of the main agent\'s turn, and the subagent\'s own events end its request', () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), '');
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
    h.store.applyHook(hook('PermissionRequest', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Bash', tool_input: LIST }, T0 + 10));
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });

    append(h, interruptRow(T0 + 5000));

    // the main agent's request is gone, the subagent's dialog is not the one that was dismissed
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Needs permission: Bash List files' });
    expect(h.store.get(SID)?.subagents[0]?.activity).toBe('Needs permission: Bash List files');

    h.store.applyHook(hook('SubagentStop', { agent_id: 'a1', agent_type: 'Explore' }, T0 + 6000));
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle' });
  });

  it('is cleared with every other request of the main agent by one interrupt marker, whichever calls they name or do not name', () => {
    const h = asked();
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: LIST, tool_use_id: 'toolu_2' }, T0 + 500));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: LIST }, T0 + 510));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } }, T0 + 520));   // no PreToolUse seen: no call known
    h.store.applyHook(hook('Notification', { notification_type: 'permission_prompt' }, T0 + 530));                             // a backup request names no call at all
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });

    append(h, interruptRow(T0 + 5000, false));

    expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: 'Refused: Edit /repo/a.ts' });
  });

  it('ends the wait for a question that is open in the transcript too, when Esc on its dialog writes the marker and nothing else', async () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('ship it', T0 - 60_000), askUserRow('toolu_q1', T0 - 1000)));
    await h.store.refreshSessions();
    const question = { questions: [{ header: 'Ship order' }] };
    h.store.applyHook(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: question, tool_use_id: 'toolu_q1' }, T0 - 10));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: question }, T0));
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'question', pendingDecision: true });

    append(h, interruptRow(T0 + 5000));

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null, pendingDecision: false, activity: 'Asked: Ship order' });
  });

  it('ends the wait for a question that no request was raised for, by the marker alone (hooks that were not relayed)', async () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(askUserRow('toolu_q1', T0 - 1000)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'question' });

    append(h, interruptRow(T0 + 5000));

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null });
  });

  it('ends the wait for a question by the result for its call, and for no other call', async () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(askUserRow('toolu_q1', T0 - 1000)));
    await h.store.refreshSessions();
    h.store.refreshTranscript(SID);

    append(h, resultRow('toolu_other', T0 + 1000));
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', waitingFor: 'question' });

    append(h, resultRow('toolu_q1', T0 + 2000, true));
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', waitingFor: null });
  });

  // The line of a session is what it is doing. Once a call was refused it is not running, and the transcript, whose last row is the call, would
  // go on saying "Running Bash: ...": the session says what was refused instead, until something else happens.
  describe('what the session says once a call is refused', () => {
    const FAILED = 'Exit code 1\nnpm ERR! missing script: build';

    const failedRow = (toolUseId: string, at: number, content: string): object => ({
      type: 'user',
      uuid: `f-${toolUseId}`,
      timestamp: iso(at),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: true }] },
    });

    /** Asked for a permission for a push, the call being the last row of the transcript, as it is while the dialog is up. */
    function askedForTheCall(over: { preToolUse?: boolean } = {}): Harness {
      const h = harness({ agents: [agent(SID, { status: 'idle' })] });
      writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('push it', T0 - 5000), bashRow('toolu_1', T0 - 1000, undefined, PUSH)));
      if (over.preToolUse !== false) h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
      h.store.refreshTranscript(SID);
      return h;
    }

    it('is "Refused: <tool> <summary>" once the transcript shows the refusal, and not "Running Bash: ..." for a session that is idle', () => {
      const h = askedForTheCall();
      expect(h.store.get(SID)).toMatchObject(WAITING);

      append(h, resultRow('toolu_1', T0 + 5000, true), interruptRow(T0 + 5001));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Refused: Bash Push the branch' });
    });

    it('is the same when the marker is all there is, and the request names no call', () => {
      const h = askedForTheCall({ preToolUse: false });

      append(h, interruptRow(T0 + 5000));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', activity: 'Refused: Bash Push the branch' });
    });

    it('is the same when the result that refuses is read before the marker is', () => {
      const h = askedForTheCall();

      append(h, resultRow('toolu_1', T0 + 5000, true));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', activity: 'Refused: Bash Push the branch' });

      append(h, interruptRow(T0 + 5001));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', activity: 'Refused: Bash Push the branch' });
    });

    it('is the same when the auto mode classifier denied the call', () => {
      const h = askedForTheCall();

      append(h, failedRow('toolu_1', T0 + 5000, 'Permission for this action was denied by the Claude Code auto mode classifier. Reason: it pushes to a shared branch.'));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', activity: 'Refused: Bash Push the branch' });
    });

    it('is not said of a call that ran: a result that is a success, or an error that is no refusal, leaves the line the transcript gives', () => {
      const ran = askedForTheCall();
      append(ran, resultRow('toolu_1', T0 + 5000));
      expect(ran.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: 'Running Bash: Push the branch' });

      const broke = askedForTheCall();
      append(broke, failedRow('toolu_1', T0 + 5000, FAILED));
      expect(broke.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: 'Running Bash: Push the branch' });
    });

    it('is the line of the request asked last when several are refused at once', () => {
      const h = askedForTheCall();
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } }, T0 + 20));

      append(h, interruptRow(T0 + 5000));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: 'Refused: Edit /repo/a.ts' });
    });

    it('says only the tool when the call has nothing else to say, and "Refused" for a tool that has no dialog of a question', () => {
      const h = harness({ agents: [agent(SID, { status: 'idle' })] });
      writeFileSync(transcriptPathFor(h.claudeHome, SID), '');
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'WebFetch', tool_input: { url: 'https://example.com' } }, T0));
      expect(h.store.get(SID)?.activity).toBe('Needs permission: WebFetch');

      append(h, interruptRow(T0 + 5000));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: 'Refused: WebFetch' });
    });

    it('leaves a subagent\'s request, and the line that goes with it, alone when the main agent\'s is refused', () => {
      const h = askedForTheCall();
      h.store.applyHook(hook('PermissionRequest', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Bash', tool_input: LIST }, T0 + 20));

      append(h, interruptRow(T0 + 5000));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Needs permission: Bash List files' });
    });

    it('stays until something else happens: the next tool call, the next prompt', () => {
      const tool = askedForTheCall();
      append(tool, resultRow('toolu_1', T0 + 5000, true), interruptRow(T0 + 5001));
      tool.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: '/repo/b.ts' }, tool_use_id: 'toolu_2' }, T0 + 9000));
      expect(tool.store.get(SID)?.activity).toBe('Running Read: /repo/b.ts');

      const prompt = askedForTheCall();
      append(prompt, resultRow('toolu_1', T0 + 5000, true), interruptRow(T0 + 5001));
      prompt.store.applyHook(hook('UserPromptSubmit', { prompt: 'use the other remote' }, T0 + 9000));
      expect(prompt.store.get(SID)?.activity).toBe('Prompt: use the other remote');
    });

    // The marker of an interrupted turn ends every request of the main agent, and the result that comes with it tells what became of the call, by the
    // `toolDenialKind` of its row (else by its text). Claude Code 2.1.309 writes one row, `user-rejected` with "The user doesn't want to proceed ...", for a
    // dialog answered "No", for Esc at a dialog, and for Esc on a call that was approved and runs: the transcript cannot tell them apart, and the session says
    // "Refused:" for a request still pending at such a row (ruling R68). `cancelled` ("The user doesn't want to take this action right now ...") is for a
    // dialog or a call cut off by a message that was delivered, by backgrounding, by the server's fallback or a parked prompt of print mode, and
    // `interrupted` for a turn abort: those say "Interrupted:". A Bash command that its tool stopped has its own result (`toolUseResult.interrupted`).
    describe('what the row of a call that did not run to its end says of it (ruling R68)', () => {
      const REAL_REFUSAL =
        "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
      const CANCELLED = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
      const TURN_ABORT = '[Tool call did not complete: the turn was ended to deliver the message that follows. Nothing refused it; re-run it if still needed.]';
      const deniedRow = (toolUseId: string, at: number, content: string, kind?: string): object => ({
        ...(failedRow(toolUseId, at, content) as Record<string, unknown>),
        toolUseResult: kind === 'user-rejected' ? 'User rejected tool use' : content,
        ...(kind === undefined ? {} : { toolDenialKind: kind }),
      });

      it('says "Refused:" for a call stopped with Esc while it ran after it was approved: its row is the one a "No" writes (the known limit)', () => {
        const h = askedForTheCall();   // approved, and running: no poll has ended the request yet

        append(h, deniedRow('toolu_1', T0 + 5000, REAL_REFUSAL, 'user-rejected'), interruptRow(T0 + 5002, false));

        expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Refused: Bash Push the branch' });
      });

      it('says nothing of it when the poll had ended the request of the approved call before the Esc, in a session that the list has shown blocked', async () => {
        const h = harness({ agents: [agent(SID, { status: 'waiting', waitingFor: 'permission prompt' })] });
        writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(bashRow('toolu_1', T0 - 1000, undefined, PUSH)));
        await h.store.refreshSessions();   // the dialog, as the list shows it
        h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
        h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
        h.clock.now = T0 + 1500;
        h.agents[0] = agent(SID, { status: 'busy' });   // approved
        await h.store.refreshSessions();
        expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false, activity: 'Running Bash: Push the branch' });

        append(h, deniedRow('toolu_1', T0 + 5000, REAL_REFUSAL, 'user-rejected'), interruptRow(T0 + 5002, false));   // Esc while it runs

        expect(h.store.get(SID)?.activity).not.toMatch(/^Refused/);
      });

      it('says "Refused:" for a refusal at the dialog, as the terminal "No" writes it', () => {
        const h = askedForTheCall();

        append(h, deniedRow('toolu_1', T0 + 5000, REAL_REFUSAL, 'user-rejected'), interruptRow(T0 + 5001));

        expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Refused: Bash Push the branch' });
      });

      it('says "Interrupted:" for a call that a delivered message cut off (cancelled), whatever its tool', () => {
        const bash = askedForTheCall();
        append(bash, deniedRow('toolu_1', T0 + 5000, CANCELLED, 'cancelled'), interruptRow(T0 + 5001));
        expect(bash.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Interrupted: Bash Push the branch' });

        const h = harness({ agents: [agent(SID, { status: 'idle' })] });
        const EDIT = { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' };
        writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(promptRow('fix it', T0 - 5000)));
        h.store.applyHook(hook('PreToolUse', { tool_name: 'Edit', tool_input: EDIT, tool_use_id: 'toolu_e' }, T0 - 10));
        h.store.applyHook(hook('PermissionRequest', { tool_name: 'Edit', tool_input: EDIT }, T0));
        h.store.refreshTranscript(SID);
        append(h, deniedRow('toolu_e', T0 + 5000, CANCELLED, 'cancelled'), interruptRow(T0 + 5001));
        expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Interrupted: Edit /repo/a.ts' });
      });

      it('says "Interrupted:" for a call that a turn abort ended (interrupted)', () => {
        const h = askedForTheCall();

        append(h, deniedRow('toolu_1', T0 + 5000, TURN_ABORT, 'interrupted'), interruptRow(T0 + 5001));

        expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Interrupted: Bash Push the branch' });
      });

      it('says "Interrupted:" for the cancelled text of a row with no kind, and for a command that the Bash tool stopped', () => {
        const text = askedForTheCall();
        append(text, deniedRow('toolu_1', T0 + 5000, CANCELLED), interruptRow(T0 + 5001));
        expect(text.store.get(SID)).toMatchObject({ pendingDecision: false, activity: 'Interrupted: Bash Push the branch' });

        const bash = askedForTheCall();
        append(bash, {
          ...(failedRow('toolu_1', T0 + 5000, 'Everything up-to-date\nShell cwd was reset to /repo\n<error>Command was aborted before completion</error>\nThe gh rate limit was reached.') as Record<string, unknown>),
          toolUseResult: { stdout: 'Everything up-to-date', stderr: '', interrupted: true, isImage: false },
        });
        expect(bash.store.get(SID)).toMatchObject({ pendingDecision: false, activity: 'Interrupted: Bash Push the branch' });
      });

      it('says "Interrupted:" when the result is read before the marker is, and keeps it', () => {
        const h = askedForTheCall();

        append(h, deniedRow('toolu_1', T0 + 5000, CANCELLED, 'cancelled'));
        expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, activity: 'Interrupted: Bash Push the branch' });

        append(h, interruptRow(T0 + 5001));
        expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, activity: 'Interrupted: Bash Push the branch' });
      });

      it('says neither when the call ran to its end before the turn was interrupted: its result is an answer', () => {
        const h = askedForTheCall();

        append(h, resultRow('toolu_1', T0 + 5000), interruptRow(T0 + 9000, false));

        expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Running Bash: Push the branch' });
      });

      it('ends every request of the main agent at once, and the line is what became of the one asked last: interrupted, while another is refused', () => {
        const h = askedForTheCall();
        h.store.applyHook(hook('PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: '/repo/a.ts' } }, T0 + 20));   // no PreToolUse: no call known
        h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0 + 30));   // the push asked again: the one asked last

        append(h, deniedRow('toolu_1', T0 + 5000, CANCELLED, 'cancelled'), interruptRow(T0 + 5001));

        expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Interrupted: Bash Push the branch' });
      });

      it('takes the text of the interrupt marker for no result: Claude Code writes it as the marker row, not as the result of a call', () => {
        const h = askedForTheCall();

        append(h, deniedRow('toolu_1', T0 + 5000, '[Request interrupted by user for tool use]'));
        append(h, interruptRow(T0 + 9000, false));

        expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, activity: 'Running Bash: Push the branch' });
      });
    });

    it('is not said of a question: the line stays "Asked: <header>"', () => {
      const h = harness({ agents: [agent(SID, { status: 'idle' })] });
      writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(askUserRow('toolu_q1', T0 - 1000)));
      const question = { questions: [{ header: 'Ship order' }] };
      h.store.applyHook(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: question, tool_use_id: 'toolu_q1' }, T0 - 10));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: question }, T0));
      h.store.refreshTranscript(SID);

      append(h, resultRow('toolu_q1', T0 + 5000, true), interruptRow(T0 + 5001));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', activity: 'Asked: Ship order' });
    });
  });

  it('tells two calls of one tool apart by their input when it gives the call a request is for', () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), '');
    // two Bash calls at once: the push needs permission, the listing, which came after it, does not
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_push' }, T0 - 800));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: LIST, tool_use_id: 'toolu_list' }, T0 - 60));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));

    append(h, resultRow('toolu_list', T0 + 100));
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });

    append(h, resultRow('toolu_push', T0 + 5000, true));
    expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle' });
  });

  it('is ended at once when the transcript, read before the request reached the store, shows the answer, dated after the request (a read ahead of the hook)', () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(resultRow('toolu_1', T0 + 5000, true), interruptRow(T0 + 5001)));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
    h.store.refreshTranscript(SID);

    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));

    expect(h.store.get(SID)).toMatchObject({ pendingDecision: false, state: 'idle', activity: 'Refused: Bash Push the branch' });
  });

  // A hook that really comes late: the relay delivers the PermissionRequest after the person has answered (a quick "No" on a loaded machine), so the request
  // is dated after the rows that answer it. A result answers a request when it is dated at or after it (the result of an earlier call of the same id must not),
  // and so does the marker: the transcript does not end this one. A poll of the list that says idle does, a second later (R58), as an approval: the line is
  // the call's, and not "Refused".
  it('is not ended by the transcript when the hook came after the rows that answer it; the poll of the list ends it a second later', async () => {
    const h = harness({ agents: [agent(SID, { status: 'waiting', waitingFor: 'permission prompt' })] });   // the list shows the dialog
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(bashRow('toolu_1', T0 - 1000, undefined, PUSH)));
    await h.store.refreshSessions();
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
    h.store.refreshTranscript(SID);
    // the dialog came up at T0 and was answered "No" at T0 + 400; the watcher read the rows; the PermissionRequest of the dialog reached the store after them
    appendFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(resultRow('toolu_1', T0 + 402, true), interruptRow(T0 + 403)));
    h.store.refreshTranscript(SID);
    h.clock.now = T0 + 700;
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0 + 700));
    expect(h.store.get(SID)).toMatchObject({ state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash Push the branch' });

    h.clock.now = T0 + 1800;
    h.agents[0] = agent(SID, { status: 'idle' });
    await h.store.refreshSessions();

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Running Bash: Push the branch' });
  });

  it('is not kept when the answer in the transcript is dated before it came, only the marker dated after counts', () => {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(interruptRow(T0 - 5000)));
    h.store.refreshTranscript(SID);

    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));

    expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });
  });

  it('asking again for the same call after it was refused is a new request, which the old marker does not clear', () => {
    const h = asked();
    append(h, resultRow('toolu_1', T0 + 5000, true), interruptRow(T0 + 5001));
    expect(h.store.get(SID)?.pendingDecision).toBe(false);

    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_3' }, T0 + 20_000));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0 + 20_010));
    h.store.refreshTranscript(SID);

    expect(h.store.get(SID)).toMatchObject({ pendingDecision: true, state: 'waiting' });
  });

  it('announces the session once when the request is cleared by the transcript', () => {
    const h = asked();
    const log = record(h.store);

    append(h, resultRow('toolu_1', T0 + 5000, true), interruptRow(T0 + 5001));

    expect(log.session.map((summary) => [summary.state, summary.pendingDecision])).toEqual([['idle', false]]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The hooks of one call race: a PermissionRequest can come before the PreToolUse of its call
// ---------------------------------------------------------------------------------------------------------------------

// The relay posts every hook the moment it fires (`async: true`), so the hooks of one call race each other to the server: the PermissionRequest of an
// ExitPlanMode came 3 ms before its PreToolUse once in one day's ledger (session e2897a89; the other 24 requests came 0 to 0.8 s after theirs). A real
// PermissionRequest carries no id of its call and the PreToolUse does, so a request takes the id from the PreToolUse of its call whichever of the two came
// first; and the events that carry the id of a call (PostToolUse, PostToolUseFailure, PermissionDenied) are matched by it before anything else, since the
// input they carry is not always the request's: an AskUserQuestion's PostToolUse has the answers in it, an ExitPlanMode's is {}.
describe('SessionStore: a permission request that comes before the PreToolUse of its call', () => {
  const QUESTION = {
    questions: [
      {
        question: 'Which order should the migration ship in?',
        header: 'Ship order',
        options: [
          { label: 'Schema first', description: 'Add the columns, then backfill' },
          { label: 'Data first', description: 'Backfill into a shadow table' },
        ],
        multiSelect: false,
      },
    ],
  };
  // what the PostToolUse of the same call carries as its input (the real shape): the questions, the answers and the notes
  const ANSWERED = { ...QUESTION, answers: { 'Which order should the migration ship in?': 'Schema first' }, annotations: {} };
  const PLAN = { plan: '# Refund requests\n\n## Context\n\nM2 adds refund requests.', planFilePath: '/Users/meet/.claude/plans/refund-requests.md' };
  const PUSH = { description: 'Push the branch', command: 'git push' };
  // the result of a call refused with feedback, as Claude Code writes it: the turn goes on, and no interrupt marker follows
  const FEEDBACK =
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nadd a test matrix first";

  /** A session of the agents list that is alive and idle, with an empty transcript. */
  async function session(): Promise<Harness> {
    const h = harness({ agents: [agent(SID, { status: 'idle' })] });
    writeFileSync(transcriptPathFor(h.claudeHome, SID), '');
    await h.store.refreshSessions();
    return h;
  }

  /** The two hooks of one call in the order they came that time: the PermissionRequest at T0, the PreToolUse with the id of the call 3 ms later. */
  function requestedFirst(h: Harness, tool: string, input: Record<string, unknown>, id: string): void {
    h.store.applyHook(hook('PermissionRequest', { tool_name: tool, tool_input: input }, T0));
    h.store.applyHook(hook('PreToolUse', { tool_name: tool, tool_input: input, tool_use_id: id }, T0 + 3));
  }

  const append = (h: Harness, ...rows: object[]): void => {
    appendFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(...rows));
    h.store.refreshTranscript(SID);
  };

  const callRow = (id: string, name: string, input: Record<string, unknown>, at: number): object => ({
    type: 'assistant',
    uuid: `c-${id}`,
    timestamp: iso(at),
    message: { id: `msg_${id}`, model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 5 } },
  });

  const resultRow = (id: string, at: number, content = 'ok', isError = false): object => ({
    type: 'user',
    uuid: `r-${id}`,
    timestamp: iso(at),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
  });

  const WAITING = { state: 'waiting', pendingDecision: true };

  describe('AskUserQuestion', () => {
    it('is ended by the PostToolUse of its call, whose input has the answers in it', async () => {
      const h = await session();
      requestedFirst(h, 'AskUserQuestion', QUESTION, 'toolu_q1');
      expect(h.store.get(SID)).toMatchObject(WAITING);

      h.store.applyHook(hook('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: ANSWERED, tool_use_id: 'toolu_q1' }, T0 + 60_000));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
    });

    it('is ended by the result of its call in the transcript (ruling R55)', async () => {
      const h = await session();
      append(h, callRow('toolu_q1', 'AskUserQuestion', QUESTION, T0 - 80));
      requestedFirst(h, 'AskUserQuestion', QUESTION, 'toolu_q1');
      expect(h.store.get(SID)).toMatchObject({ ...WAITING, waitingFor: 'question' });

      append(h, resultRow('toolu_q1', T0 + 60_000, 'The user answered: "Which order should the migration ship in?"="Schema first".'));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Asked: Ship order' });
    });
  });

  describe('ExitPlanMode', () => {
    it('is ended by the PostToolUse of its call, whose input is {}', async () => {
      const h = await session();
      requestedFirst(h, 'ExitPlanMode', PLAN, 'toolu_p1');
      expect(h.store.get(SID)).toMatchObject(WAITING);

      h.store.applyHook(hook('PostToolUse', { tool_name: 'ExitPlanMode', tool_input: {}, tool_use_id: 'toolu_p1' }, T0 + 60_000));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
    });

    it('is ended by a refusal with feedback in the transcript, and the session says that the plan was reviewed, not that it was refused', async () => {
      const h = await session();
      append(h, callRow('toolu_p1', 'ExitPlanMode', PLAN, T0 - 80));
      requestedFirst(h, 'ExitPlanMode', PLAN, 'toolu_p1');
      expect(h.store.get(SID)).toMatchObject({ ...WAITING, waitingFor: 'question' });

      append(h, resultRow('toolu_p1', T0 + 82_000, FEEDBACK, true));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, waitingFor: null, activity: 'Plan reviewed' });
    });
  });

  describe('Bash, refused with feedback', () => {
    it('is ended by the refusal in the transcript, and the session says what was refused', async () => {
      const h = await session();
      append(h, callRow('toolu_1', 'Bash', PUSH, T0 - 80));
      requestedFirst(h, 'Bash', PUSH, 'toolu_1');
      expect(h.store.get(SID)).toMatchObject({ ...WAITING, activity: 'Needs permission: Bash Push the branch' });

      append(h, resultRow('toolu_1', T0 + 5000, FEEDBACK, true));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Refused: Bash Push the branch' });
    });

    it('is ended as an approval by a poll that says working before the transcript shows the refusal: the list cannot tell them apart (the known cost of R58)', async () => {
      const h = harness({ agents: [agent(SID, { status: 'busy' })] });
      writeFileSync(transcriptPathFor(h.claudeHome, SID), jsonl(callRow('toolu_1', 'Bash', PUSH, T0 - 80)));
      await h.store.refreshSessions();
      requestedFirst(h, 'Bash', PUSH, 'toolu_1');
      h.clock.now = T0 + 400;
      h.agents[0] = agent(SID, { status: 'waiting', waitingFor: 'permission prompt' });   // the dialog, as the list shows it
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toMatchObject(WAITING);

      h.clock.now = T0 + 5000;
      h.agents[0] = agent(SID, { status: 'busy' });   // refused with feedback: the turn goes on, and the rows are not written yet
      await h.store.refreshSessions();
      expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false, activity: 'Running Bash: Push the branch' });

      append(h, resultRow('toolu_1', T0 + 5100, FEEDBACK, true));
      expect(h.store.get(SID)).toMatchObject({ state: 'working', pendingDecision: false, activity: 'Running Bash: Push the branch' });
    });
  });

  it('takes the id of its own PreToolUse over that of an earlier call of the same tool and input, which it had taken before its own came', async () => {
    const h = await session();
    // the same push ran a moment before; then the PermissionRequest of the next one overtook its PreToolUse
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_old' }, T0 - 1500));
    h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_old' }, T0 - 1200));
    requestedFirst(h, 'Bash', PUSH, 'toolu_new');
    expect(h.store.get(SID)).toMatchObject(WAITING);

    append(h, resultRow('toolu_new', T0 + 5000, FEEDBACK, true));

    expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false, activity: 'Refused: Bash Push the branch' });
  });

  it('keeps the id of its own PreToolUse, which came first, when another call of the same tool and input comes right after it', async () => {
    const h = await session();
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_own' }, T0 - 10));
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_next' }, T0 + 500));

    append(h, resultRow('toolu_next', T0 + 5000, FEEDBACK, true));
    expect(h.store.get(SID)).toMatchObject(WAITING);

    append(h, resultRow('toolu_own', T0 + 6000, FEEDBACK, true));
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
  });

  it('keeps an id that its own payload gave, whatever PreToolUse comes after it', async () => {
    const h = await session();
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_given' }, T0));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_other' }, T0 + 3));

    append(h, resultRow('toolu_other', T0 + 5000, FEEDBACK, true));
    expect(h.store.get(SID)).toMatchObject(WAITING);

    append(h, resultRow('toolu_given', T0 + 6000, FEEDBACK, true));
    expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
  });

  it.each([
    [2000, true],
    [2001, false],
  ])('takes the id of a PreToolUse of the same call that comes %i ms after it: %s (later than 2 s it is another call)', async (after, takes) => {
    const h = await session();
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 + after));

    append(h, resultRow('toolu_1', T0 + 9000, FEEDBACK, true));

    expect(h.store.get(SID)?.pendingDecision).toBe(!takes);
  });

  it('does not take the id of a PreToolUse of another agent, another tool or another input', async () => {
    const h = await session();
    h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
    h.store.applyHook(hook('PreToolUse', { agent_id: 'a1', agent_type: 'Explore', tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_sub' }, T0 + 1));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Read', tool_input: PUSH, tool_use_id: 'toolu_read' }, T0 + 2));
    h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_ls' }, T0 + 3));

    append(h, resultRow('toolu_sub', T0 + 5000, FEEDBACK, true), resultRow('toolu_read', T0 + 5001, FEEDBACK, true), resultRow('toolu_ls', T0 + 5002, FEEDBACK, true));

    expect(h.store.get(SID)).toMatchObject({ ...WAITING, activity: 'Needs permission: Bash Push the branch' });
  });

  describe('a question whose PreToolUse never came', () => {
    it('takes the id of the question that the transcript shows open, when it is a call of the same tool', async () => {
      const h = await session();
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: QUESTION }, T0));
      append(h, callRow('toolu_q1', 'AskUserQuestion', QUESTION, T0 - 80));
      expect(h.store.get(SID)).toMatchObject({ ...WAITING, waitingFor: 'question' });

      h.store.applyHook(hook('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: ANSWERED, tool_use_id: 'toolu_q1' }, T0 + 60_000));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false });
    });

    it('takes it when the transcript showed the question open before the request came', async () => {
      const h = await session();
      append(h, callRow('toolu_q1', 'AskUserQuestion', QUESTION, T0 - 80));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: QUESTION }, T0));

      h.store.applyHook(hook('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: ANSWERED, tool_use_id: 'toolu_q1' }, T0 + 60_000));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false });
    });

    it('does not take the id of an open question of the other tool', async () => {
      const h = await session();
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: PLAN }, T0));
      append(h, callRow('toolu_q1', 'AskUserQuestion', QUESTION, T0 - 80));

      append(h, resultRow('toolu_q1', T0 + 60_000, 'The user answered.'));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: true });
    });
  });

  // The identity order: the id of the call when the request and the event both have one, the tool and the input only when one of the two has none. An id
  // that a request took from a PreToolUse that came before it is a guess (its own, as a rule, but an earlier call of the same tool and input could be the
  // one), and so is one it took from the question open in the transcript: for those the tool and the input count as well, as they did before the ids. An
  // id from its own payload, or from the PreToolUse that came after it, is its own: that id alone counts.
  describe('the events that carry the id of a call', () => {
    /** The request of a push whose id came from the PreToolUse before it (`guessed`), or from the one 3 ms after it (`own`). */
    async function asked(id: 'guessed' | 'own' = 'guessed'): Promise<Harness> {
      const h = await session();
      if (id === 'guessed') {
        h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 - 10));
        h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
      } else {
        requestedFirst(h, 'Bash', PUSH, 'toolu_1');
      }
      return h;
    }

    it.each(['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'])('%s ends the request of its call by the id, whatever input it carries', async (event) => {
      for (const id of ['guessed', 'own'] as const) {
        const h = await asked(id);

        h.store.applyHook(hook(event, { tool_name: 'Bash', tool_input: { ...PUSH, timeout: 120_000 }, tool_use_id: 'toolu_1' }, T0 + 5000));

        expect(h.store.get(SID), id).toMatchObject({ state: 'idle', pendingDecision: false });
      }
    });

    it.each(['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'])('%s of another call does not end a request whose id is its own, though the tool and the input are the same', async (event) => {
      const h = await asked('own');

      h.store.applyHook(hook(event, { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_2' }, T0 + 5000));

      expect(h.store.get(SID)).toMatchObject({ ...WAITING, activity: 'Needs permission: Bash Push the branch' });
    });

    it.each(['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'])('%s of another id with the same tool and input ends a request whose id is a guess', async (event) => {
      const h = await asked('guessed');

      h.store.applyHook(hook(event, { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_2' }, T0 + 5000));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
    });

    it('matches a request whose own payload gave the id by that id alone', async () => {
      const h = await session();
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_given' }, T0));

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_2' }, T0 + 5000));
      expect(h.store.get(SID)).toMatchObject(WAITING);

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_given' }, T0 + 6000));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
    });

    it('guesses the nearest of the identical calls before it', async () => {
      const h = await session();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_far' }, T0 - 1500));
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_near' }, T0 - 500));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));

      append(h, resultRow('toolu_far', T0 + 3000));
      expect(h.store.get(SID)).toMatchObject(WAITING);

      append(h, resultRow('toolu_near', T0 + 4000));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
    });

    it('ends a request that has no id by the tool and the input, as an event that carries no id does', async () => {
      const h = await session();
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));   // no PreToolUse ever came

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }, T0 + 5000));

      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
    });

    // Its own PreToolUse was lost, or comes more than 2 s late; an identical call that started before it is still running (a long command), and its
    // PreToolUse is among the 32 remembered. Only a call of the last 2 s before the request is taken for its own, and then only as a guess.
    it('takes no id from an identical call that started 10 s before it: that call\'s result does not end it, its own PostToolUse does, by the input', async () => {
      const h = await session();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_old' }, T0 - 10_000));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));

      append(h, resultRow('toolu_old', T0 + 3000));   // the earlier call ends
      expect(h.store.get(SID)).toMatchObject(WAITING);

      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_new' }, T0 + 5000));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
    });

    it.each([
      [2000, true],
      [2001, false],
    ])('takes, as a guess, the id of an identical call that started %i ms before it: %s', async (before, takes) => {
      const h = await session();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_old' }, T0 - before));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));

      append(h, resultRow('toolu_old', T0 + 3000));

      expect(h.store.get(SID)?.pendingDecision).toBe(!takes);
    });

    it('takes, as a guess, the id of an identical call that started 1 s before it: a PostToolUse of another id with the same input still ends it', async () => {
      const guessed = await session();
      guessed.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_old' }, T0 - 1000));
      guessed.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
      append(guessed, resultRow('toolu_old', T0 + 3000));   // the cost of a guess: the earlier call's result ends it
      expect(guessed.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });

      const h = await session();
      h.store.applyHook(hook('PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_old' }, T0 - 1000));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }, T0));
      h.store.applyHook(hook('PostToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_new' }, T0 + 5000));
      expect(h.store.get(SID)).toMatchObject({ state: 'idle', pendingDecision: false });
    });

    // The transcript shows an earlier question open (its answer is not read yet) when the request of the next one, of the same tool, overtakes its PreToolUse.
    it('replaces the id it took from the question open in the transcript with the one of its own PreToolUse', async () => {
      const h = await session();
      append(h, callRow('toolu_q_old', 'AskUserQuestion', { questions: [{ header: 'Remote', question: 'Which remote?' }] }, T0 - 60_000));
      h.store.applyHook(hook('PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: QUESTION }, T0));   // takes toolu_q_old from the transcript
      h.store.applyHook(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: QUESTION, tool_use_id: 'toolu_q1' }, T0 + 3));

      h.store.applyHook(hook('PostToolUse', { tool_name: 'AskUserQuestion', tool_input: ANSWERED, tool_use_id: 'toolu_q1' }, T0 + 60_000));

      expect(h.store.get(SID)).toMatchObject({ pendingDecision: false });
    });
  });
});
