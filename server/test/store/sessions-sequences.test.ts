import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SessionSummary } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import type { AgentsEntry } from '../../src/sources/agents';
import type { Harness } from '../helpers/sessions';
import { agent, harness, hook, iso, jsonl, transcriptPathFor } from '../helpers/sessions';

// ---------------------------------------------------------------------------------------------------------------------
// Sequences as they really came: the hooks, the transcript rows and the agents list of one machine, replayed through the real store
// ---------------------------------------------------------------------------------------------------------------------

// Each rule of the store is tested on its own elsewhere, with the hooks in the order and the shapes the documentation gives them. These are sequences as
// the ledger of one machine has them (data/ledger/2026-10-23.jsonl, the hooks with their `at`) with the transcript rows of the same moments (their own
// timestamps), cut to what the store reads: the long texts are shortened, and the fields of the payloads that the store does not look at are left out.
// The replay applies each hook at its time, appends each transcript row at its time and reads the transcript 250 ms after the last row of a burst, as
// the watcher does, and polls the agents list at the times given, with the row the list would have shown then.

/** One step of a sequence, at its time in ms since the epoch. */
type Step =
  | { at: number; hook: string; payload: Record<string, unknown> }    // a hook as the relay delivered it
  | { at: number; row: object }                                          // a transcript row, written at its time
  | { at: number; act: (h: Harness) => void; watched?: boolean }         // anything else done to the files (a subagent's file, a statusline file...); `watched`: the watcher reads after it
  | { at: number; list: Partial<AgentsEntry> }                           // a poll of the agents list, asked for at this time, and what it says of the session
  | { at: number; check: (summary: SessionSummary | undefined) => void }; // what the store says of the session at this time

const WATCHER_MS = 250;   // the debounce of the transcript watcher: it reads a transcript that long after the last write

/** What the store said of the session, each time it said something, and when. */
interface Said {
  at: number;
  summary: SessionSummary;
}

/** Replays the steps in the order of their times (steps of the same time in the order given), and gives every summary the store emitted on the way. */
async function replay(h: Harness, sessionId: string, steps: Step[]): Promise<Said[]> {
  const said: Said[] = [];
  h.store.on('session', (summary) => {
    if (summary.sessionId === sessionId) said.push({ at: h.clock.now, summary });
  });
  const path = transcriptPathFor(h.claudeHome, sessionId);
  writeFileSync(path, '');
  const writes = steps.flatMap((step) => ('row' in step || ('act' in step && step.watched === true) ? [step.at] : [])).toSorted((a, b) => a - b);
  const reads = writes.filter((at, index) => (writes[index + 1] ?? Infinity) - at > WATCHER_MS).map((at) => ({ at: at + WATCHER_MS, read: true as const }));
  const timeline = [...steps, ...reads].map((step, index) => ({ step, index })).toSorted((a, b) => a.step.at - b.step.at || a.index - b.index);
  for (const { step } of timeline) {
    h.clock.now = step.at;
    if ('hook' in step) h.store.applyHook(hook(step.hook, { session_id: sessionId, ...step.payload }, step.at));
    else if ('row' in step) appendFileSync(path, jsonl(step.row));
    else if ('act' in step) step.act(h);
    else if ('read' in step) h.store.refreshTranscript(sessionId);
    else if ('list' in step) {
      h.agents[0] = agent(sessionId, step.list);
      await h.store.refreshSessions();
    } else step.check(h.store.get(sessionId));
  }
  return said;
}

/** A time of 2026-10-23 (UTC) as the ledger and the transcripts give it. */
const at = (time: string): number => Date.parse(`2026-10-23T${time}Z`);

const SID_A = '9c29a244-c4e6-4e7f-ae68-bb509badf50f';   // a session for the sequences built from the shapes
const BUSY: Partial<AgentsEntry> = { status: 'busy' };
const IDLE: Partial<AgentsEntry> = { status: 'idle' };
const DIALOG: Partial<AgentsEntry> = { status: 'waiting', waitingFor: 'permission prompt' };

/** An assistant row with one tool call. */
const callRow = (time: string, id: string, name: string, input: Record<string, unknown>): Step => ({
  at: at(time),
  row: {
    type: 'assistant',
    uuid: `c-${id}`,
    timestamp: iso(at(time)),
    message: { id: `msg_${id}`, model: 'claude-fable-5-1', role: 'assistant', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 5 } },
  },
});

/** The user row of the result of a call. */
const resultRow = (time: string, id: string, content: string, extra: Record<string, unknown> = {}): Step => ({
  at: at(time),
  row: {
    type: 'user',
    uuid: `r-${id}`,
    timestamp: iso(at(time)),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(extra.is_error === true ? { is_error: true } : {}) }] },
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== 'is_error')),
  },
});

/** An assistant row that says something. */
const textRow = (time: string, words: string): Step => ({
  at: at(time),
  row: {
    type: 'assistant',
    uuid: `t-${time}`,
    timestamp: iso(at(time)),
    message: { id: `msg_${time}`, model: 'claude-fable-5-1', role: 'assistant', content: [{ type: 'text', text: words }], usage: { input_tokens: 5 } },
  },
});

const hookAt = (ms: number, event: string, payload: Record<string, unknown> = {}): Step => ({ at: ms, hook: event, payload });

// ---------------------------------------------------------------------------------------------------------------------
// e2897a89, 07:45 to 07:54Z: a question answered, then a plan whose PermissionRequest came 3 ms before its PreToolUse, refused with feedback
// ---------------------------------------------------------------------------------------------------------------------

describe('a real sequence: session e2897a89, 2026-10-23 07:45 to 07:54Z', () => {
  const SESSION = 'e2897a89-0eb4-4423-9eac-fc2ec18bc8f1';
  const PLAN_FILE = '/Users/meet/.claude/plans/sample-plan-curried-summit.md';
  const QUESTION =
    "Billing is a separate service with its own backend. One gap remains: the design's 'Assign account owner' dropdown. How to handle it?";
  const ASKED = {
    questions: [
      {
        question: QUESTION,
        header: 'Owner list',
        options: [
          { label: 'Ask billing for an endpoint (Recommended)', description: 'Request GET /internal/v1/account-owners.' },
          { label: 'Free-text email only', description: 'No dropdown. Blank = the default.' },
        ],
        multiSelect: false,
      },
    ],
  };
  // the input of the PostToolUse of the same call: the answers and the notes are in it
  const ANSWERED = { ...ASKED, answers: { [QUESTION]: 'account owner is not editable here' }, annotations: {} };
  const PLAN = { plan: '# Storefront ↔ Billing M2: Refund Requests (storefront side)\n\n## Context\n\nM2 adds Refund Requests.', planFilePath: PLAN_FILE };
  const PLAN_AGAIN = { plan: '# Storefront ↔ Billing M2: Refund Requests (storefront side)\n\n## 12. Exhaustive test cases', planFilePath: PLAN_FILE };
  const edit = (n: number): Record<string, unknown> => ({ file_path: PLAN_FILE, old_string: `old ${String(n)}`, new_string: `new ${String(n)}`, replace_all: false });
  const BASH_1 = { command: `cat >> ${PLAN_FILE} <<'EOF'\n## 12. Exhaustive test cases\nEOF` };
  const BASH_2 = { command: "cd /Users/meet/.claude/plans && python3 - <<'EOF'\np='sample-plan-curried-summit.md'\nEOF" };
  const REFUSED_WITH_FEEDBACK =
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\nadd all the end to end test cases you can in this and give a prompt to start the implementation and e2e (eventually) in subagents";
  const EDITED = `The file ${PLAN_FILE} has been updated successfully.`;

  const steps = (checks: Step[]): Step[] => [
    { at: at('07:45:44.000'), list: BUSY },
    // the question: PreToolUse, then PermissionRequest (the order of 24 requests in 25)
    callRow('07:45:45.586', 'toolu_01G95DSJtx5GfQhkZXxyyq87', 'AskUserQuestion', ASKED),
    hookAt(1792741545678, 'PreToolUse', { tool_name: 'AskUserQuestion', tool_input: ASKED, tool_use_id: 'toolu_01G95DSJtx5GfQhkZXxyyq87' }),
    hookAt(1792741545683, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: ASKED }),
    { at: at('07:45:47.000'), list: DIALOG },
    hookAt(1792741551763, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' }),
    // answered: the result row, then the PostToolUse, whose input has the answers in it
    resultRow('07:49:13.168', 'toolu_01G95DSJtx5GfQhkZXxyyq87', `The user answered: "${QUESTION}"="account owner is not editable here".`, { toolUseResult: { questions: ASKED.questions } }),
    hookAt(1792741753247, 'PostToolUse', { tool_name: 'AskUserQuestion', tool_input: ANSWERED, tool_use_id: 'toolu_01G95DSJtx5GfQhkZXxyyq87' }),
    { at: at('07:49:14.000'), list: BUSY },
    // three edits of the plan
    callRow('07:49:23.527', 'toolu_01ShmUX5oajvY8HL2EZa156k', 'Edit', edit(1)),
    resultRow('07:49:23.595', 'toolu_01ShmUX5oajvY8HL2EZa156k', EDITED),
    hookAt(1792741763645, 'PreToolUse', { tool_name: 'Edit', tool_input: edit(1), tool_use_id: 'toolu_01ShmUX5oajvY8HL2EZa156k' }),
    hookAt(1792741763647, 'PostToolUse', { tool_name: 'Edit', tool_input: edit(1), tool_use_id: 'toolu_01ShmUX5oajvY8HL2EZa156k' }),
    callRow('07:49:26.508', 'toolu_01TyFHMePNngRPZKbCahM6m9', 'Edit', edit(2)),
    resultRow('07:49:26.547', 'toolu_01TyFHMePNngRPZKbCahM6m9', EDITED),
    hookAt(1792741766569, 'PreToolUse', { tool_name: 'Edit', tool_input: edit(2), tool_use_id: 'toolu_01TyFHMePNngRPZKbCahM6m9' }),
    hookAt(1792741766581, 'PostToolUse', { tool_name: 'Edit', tool_input: edit(2), tool_use_id: 'toolu_01TyFHMePNngRPZKbCahM6m9' }),
    callRow('07:49:29.731', 'toolu_012z3Z8XHAPa1Ec2iBzQnuV1', 'Edit', edit(3)),
    hookAt(1792741769834, 'PreToolUse', { tool_name: 'Edit', tool_input: edit(3), tool_use_id: 'toolu_012z3Z8XHAPa1Ec2iBzQnuV1' }),
    // the plan: its PermissionRequest came 3 ms before its PreToolUse
    callRow('07:49:29.812', 'toolu_014FWux3xYXF6vKxriaXoMFP', 'ExitPlanMode', PLAN),
    resultRow('07:49:29.823', 'toolu_012z3Z8XHAPa1Ec2iBzQnuV1', EDITED),
    hookAt(1792741769867, 'PostToolUse', { tool_name: 'Edit', tool_input: edit(3), tool_use_id: 'toolu_012z3Z8XHAPa1Ec2iBzQnuV1' }),
    hookAt(1792741769895, 'PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: PLAN }),
    hookAt(1792741769898, 'PreToolUse', { tool_name: 'ExitPlanMode', tool_input: PLAN, tool_use_id: 'toolu_014FWux3xYXF6vKxriaXoMFP' }),
    { at: at('07:49:31.000'), list: DIALOG },
    hookAt(1792741775971, 'Notification', { notification_type: 'permission_prompt', message: 'Claude Code needs your approval for the plan' }),
    // refused with feedback: the result row and no hook at all; the turn goes on
    resultRow('07:50:51.952', 'toolu_014FWux3xYXF6vKxriaXoMFP', REFUSED_WITH_FEEDBACK, { is_error: true, toolUseResult: `Error: ${REFUSED_WITH_FEEDBACK}`, toolDenialKind: 'user-rejected' }),
    { at: at('07:50:53.000'), list: BUSY },
    textRow('07:51:00.900', 'Adding the exhaustive test matrix and the kickoff prompt to the plan.'),
    { at: at('07:51:30.000'), list: BUSY },
    callRow('07:53:39.169', 'toolu_01NJS9JFCSJ3cpDTudWR2VoL', 'Bash', BASH_1),
    hookAt(1792742019343, 'PreToolUse', { tool_name: 'Bash', tool_input: BASH_1, tool_use_id: 'toolu_01NJS9JFCSJ3cpDTudWR2VoL' }),
    resultRow('07:53:39.592', 'toolu_01NJS9JFCSJ3cpDTudWR2VoL', `517 ${PLAN_FILE}`),
    hookAt(1792742019637, 'PostToolUse', { tool_name: 'Bash', tool_input: BASH_1, tool_use_id: 'toolu_01NJS9JFCSJ3cpDTudWR2VoL' }),
    { at: at('07:53:40.000'), list: BUSY },
    callRow('07:54:01.455', 'toolu_014xH2D87Gyxjrge9eSiLUNZ', 'Bash', BASH_2),
    hookAt(1792742041717, 'PreToolUse', { tool_name: 'Bash', tool_input: BASH_2, tool_use_id: 'toolu_014xH2D87Gyxjrge9eSiLUNZ' }),
    // the plan again, PreToolUse first this time
    callRow('07:54:01.720', 'toolu_01JFm1A22aj2ZkzVJne9YDpt', 'ExitPlanMode', PLAN_AGAIN),
    resultRow('07:54:01.923', 'toolu_014xH2D87Gyxjrge9eSiLUNZ', 'ok\nShell cwd was reset to /Users/meet/workspace/Backend/storefront-server'),
    hookAt(1792742042007, 'PostToolUse', { tool_name: 'Bash', tool_input: BASH_2, tool_use_id: 'toolu_014xH2D87Gyxjrge9eSiLUNZ' }),
    hookAt(1792742042015, 'PreToolUse', { tool_name: 'ExitPlanMode', tool_input: PLAN_AGAIN, tool_use_id: 'toolu_01JFm1A22aj2ZkzVJne9YDpt' }),
    hookAt(1792742042027, 'PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: PLAN_AGAIN }),
    ...checks,
  ];

  const check = (time: string, expected: Partial<SessionSummary>): Step => ({ at: at(time), check: (summary) => expect(summary, time).toMatchObject(expected) });

  it('waits for the question until it is answered: the PostToolUse ends the request, though its input has the answers in it', async () => {
    const h = harness({ agents: [agent(SESSION, BUSY)], now: at('07:45:44.000') });

    await replay(
      h,
      SESSION,
      steps([
        check('07:45:46.000', { state: 'waiting', waitingFor: 'question', pendingDecision: true }),
        check('07:49:13.300', { pendingDecision: false }),   // the PostToolUse has come, the watcher has not read the result yet
        check('07:49:14.100', { state: 'working', waitingFor: null, pendingDecision: false, activity: 'Asked: Owner list' }),
      ]),
    );
  });

  it('waits for the plan while its dialog is up, and works on once it is refused with feedback: never waiting from 07:50:53 to the next plan', async () => {
    const h = harness({ agents: [agent(SESSION, BUSY)], now: at('07:45:44.000') });

    const said = await replay(
      h,
      SESSION,
      steps([
        check('07:49:29.950', { state: 'waiting', pendingDecision: true }),
        check('07:50:50.000', { state: 'waiting', waitingFor: 'question', pendingDecision: true }),
        check('07:50:52.300', { pendingDecision: false, activity: 'Plan reviewed' }),   // the watcher has read the refusal
        check('07:50:53.100', { state: 'working', waitingFor: null, pendingDecision: false }),
        check('07:53:50.000', { state: 'working', waitingFor: null, pendingDecision: false }),
        check('07:54:02.100', { state: 'waiting', pendingDecision: true }),   // the next plan
        check('07:54:02.300', { state: 'waiting', waitingFor: 'question', pendingDecision: true }),
      ]),
    );

    const between = said.filter((one) => one.at >= at('07:50:53.000') && one.at < 1792742042015);
    expect(between.length).toBeGreaterThan(0);
    expect(between.filter((one) => one.summary.state === 'waiting' || one.summary.pendingDecision)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 42db000e, 07:11 to 07:12Z (the N5 check of Task 13b): a dialog held open while a background subagent runs, and the notification of its end
// ---------------------------------------------------------------------------------------------------------------------

describe('a real sequence: session 42db000e, a dialog of the main agent held while a background subagent runs (N5)', () => {
  const SESSION = '42db000e-6811-479a-8b24-46583e9a67cd';
  const CWD = '/Users/meet/workspace/Backend/account-api';
  const AGENT = 'acb6def422c59517b';
  const HELPER = 'a6a7a8c990a9fd2fc';   // a short agent of Claude Code's own: its Stop names no type and a transcript that was never written
  const SUB = { agent_id: AGENT, agent_type: 'general-purpose', cwd: CWD };
  const TOUCH = { command: 'touch /tmp/taskmaster-permission-test', description: 'Create empty test file in /tmp' };
  const LAUNCH = { description: 'Run eight shell commands', prompt: 'Use the Bash tool exactly eight times, one command per call, in this order.', subagent_type: 'general-purpose', model: 'haiku', run_in_background: true };
  const COMMANDS: [number, number, string, string, string][] = [
    [1792739506670, 1792739506798, 'toolu_01Kodvr3b8sbCF8m7bpjZGAY', 'ls', 'List files in current directory'],
    [1792739507895, 1792739507910, 'toolu_0199gcGkz4uawCsvygDWGrZv', 'pwd', 'Print working directory'],
    [1792739508790, 1792739508805, 'toolu_01WKnRaxovKhTXcVbpiCVFEE', 'uname', 'Print kernel name'],
    [1792739509695, 1792739509703, 'toolu_01DGf78PRh2txums2Xbv4nEJ', 'whoami', 'Print current user name'],
    [1792739510480, 1792739510494, 'toolu_01JPELJd3dzyPkKvdb2RZbXH', 'date', 'Print current date and time'],
    [1792739511314, 1792739511331, 'toolu_01E44ZLaVnoZh8r1p2vb3Zry', 'ls -la', 'List all files with details'],
    [1792739512165, 1792739512176, 'toolu_017UxDwJ7rQunKeoJVtSfJ1b', 'echo hi', 'Print greeting text'],
    [1792739513041, 1792739513055, 'toolu_01XnCXu6cfsnami6Pv987YmD', 'ls | wc -l', 'Count entries in current directory'],
  ];
  const NOTIFICATION = `<task-notification>\n<task-id>${AGENT}</task-id>\n<tool-use-id>toolu_01NvYeuskueDSYL4Jnz5JCkh</tool-use-id>\n<status>completed</status>\n<summary>Agent "Run eight shell commands" finished</summary>\n</task-notification>`;
  const own = (h: Harness): string => join(dirname(transcriptPathFor(h.claudeHome, SESSION)), SESSION, 'subagents', `agent-${AGENT}.jsonl`);
  const hookOf = (ms: number, event: string, payload: Record<string, unknown> = {}): Step => hookAt(ms, event, { cwd: CWD, ...payload });

  const steps = (checks: Step[]): Step[] => [
    { at: at('07:11:39.000'), list: BUSY },
    { at: at('07:11:39.371'), row: { type: 'user', uuid: 'u-prompt', timestamp: iso(at('07:11:39.371')), message: { role: 'user', content: 'Do these two steps as separate tool calls.' }, origin: { kind: 'human' } } },
    hookOf(1792739499435, 'UserPromptSubmit', { prompt: 'Do these two steps as separate tool calls.' }),
    textRow('07:11:41.269', 'Starting the haiku subagent in the background first, then running the touch command.'),
    callRow('07:11:44.486', 'toolu_01NvYeuskueDSYL4Jnz5JCkh', 'Agent', LAUNCH),
    hookOf(1792739504549, 'PreToolUse', { tool_name: 'Agent', tool_input: LAUNCH, tool_use_id: 'toolu_01NvYeuskueDSYL4Jnz5JCkh' }),
    resultRow('07:11:44.559', 'toolu_01NvYeuskueDSYL4Jnz5JCkh', 'Async agent launched successfully.', {
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: AGENT, description: 'Run eight shell commands' },
    }),
    hookOf(1792739504635, 'PostToolUse', { tool_name: 'Agent', tool_input: LAUNCH, tool_use_id: 'toolu_01NvYeuskueDSYL4Jnz5JCkh' }),
    hookOf(1792739504645, 'SubagentStart', SUB),
    {
      at: at('07:11:44.700'),
      watched: true,
      act: (h) => {
        mkdirSync(dirname(own(h)), { recursive: true });
        writeFileSync(join(dirname(own(h)), `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: 'Run eight shell commands', toolUseId: 'toolu_01NvYeuskueDSYL4Jnz5JCkh' }));
        writeFileSync(own(h), jsonl({ type: 'user', isSidechain: true, agentId: AGENT, timestamp: iso(at('07:11:44.650')), message: { role: 'user', content: LAUNCH.prompt } }));
      },
    },
    textRow('07:11:45.750', 'The Agent call has returned. Running the touch command now.'),
    callRow('07:11:46.482', 'toolu_01U3XoXefS3cndp7xSocnxaw', 'Bash', TOUCH),
    hookOf(1792739506531, 'PreToolUse', { tool_name: 'Bash', tool_input: TOUCH, tool_use_id: 'toolu_01U3XoXefS3cndp7xSocnxaw' }),
    hookOf(1792739506539, 'PermissionRequest', { tool_name: 'Bash', tool_input: TOUCH }),
    { at: at('07:11:47.000'), list: DIALOG },
    ...COMMANDS.flatMap(([pre, post, id, command, description]): Step[] => [
      hookOf(pre, 'PreToolUse', { ...SUB, tool_name: 'Bash', tool_input: { command, description }, tool_use_id: id }),
      hookOf(post, 'PostToolUse', { ...SUB, tool_name: 'Bash', tool_input: { command, description }, tool_use_id: id }),
    ]),
    { at: at('07:11:50.000'), list: DIALOG },
    hookOf(1792739512549, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }),
    { at: at('07:11:53.000'), list: DIALOG },
    hookOf(1792739514637, 'SubagentStop', { ...SUB, agent_transcript_path: '' }),   // named below, once the replay knows where the files are
    { at: at('07:11:56.000'), list: DIALOG },
    { at: at('07:12:05.000'), list: DIALOG },
    // "1. Yes" at 07:12:06.612: the result row, then the notification of the subagent's end and the PostToolUse of the call, in the same millisecond
    resultRow('07:12:06.738', 'toolu_01U3XoXefS3cndp7xSocnxaw', '(Bash completed with no output)', {
      toolUseResult: { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: true },
    }),
    hookOf(1792739526783, 'UserPromptSubmit', { prompt: NOTIFICATION }),
    ...checks.filter((step) => step.at === 1792739526783),
    hookOf(1792739526783, 'PostToolUse', { tool_name: 'Bash', tool_input: TOUCH, tool_use_id: 'toolu_01U3XoXefS3cndp7xSocnxaw' }),
    { at: at('07:12:08.000'), list: BUSY },
    textRow('07:12:09.749', 'Both steps are done.'),
    hookOf(1792739529826, 'Stop', {}),
    { at: at('07:12:11.000'), list: IDLE },
    hookOf(1792739531695, 'SubagentStop', { agent_id: HELPER, agent_type: '', last_assistant_message: 'ls -la /tmp/taskmaster-permission-test' }),
    ...checks.filter((step) => step.at !== 1792739526783),
  ];

  /** The steps with the transcript that the subagent's Stop names: the agent's own, which is on disk by then. */
  const named = (h: Harness, list: Step[]): Step[] =>
    list.map((step) => ('hook' in step && step.hook === 'SubagentStop' && step.payload.agent_id === AGENT ? { ...step, payload: { ...step.payload, agent_transcript_path: own(h) } } : step));

  const check = (time: string | number, expected: Partial<SessionSummary>, more?: (summary: SessionSummary) => void): Step => ({
    at: typeof time === 'number' ? time : at(time),
    check: (summary) => {
      expect(summary, String(time)).toMatchObject(expected);
      if (summary !== undefined) more?.(summary);
    },
  });
  const NEEDS = 'Needs permission: Bash Create empty test file in /tmp';

  it('waits for the dialog the whole time the subagent runs and after it ends, and the notification of its end answers nothing', async () => {
    const h = harness({ agents: [agent(SESSION, BUSY)], now: at('07:11:39.000') });

    const said = await replay(
      h,
      SESSION,
      named(
        h,
        steps([
          check('07:11:46.600', { state: 'waiting', waitingFor: 'permission', pendingDecision: true, activity: NEEDS }),
          check(1792739511320, { state: 'waiting', pendingDecision: true, activity: NEEDS }, (summary) =>
            expect(summary.subagents).toEqual([expect.objectContaining({ agentId: AGENT, status: 'running', activity: 'Running Bash: List all files with details' })]),
          ),
          check('07:11:55.000', { state: 'waiting', pendingDecision: true, activity: NEEDS }, (summary) =>
            expect(summary.subagents).toEqual([expect.objectContaining({ agentId: AGENT, status: 'done', transcriptPath: own(h) })]),
          ),
          check(1792739526783, { state: 'waiting', pendingDecision: true, activity: NEEDS }),   // the notification came first: it is no prompt of the person
          check('07:12:08.100', { state: 'working', waitingFor: null, pendingDecision: false }),
          check('07:12:11.900', { state: 'idle', waitingFor: null, pendingDecision: false }, (summary) =>
            expect(summary.subagents).toEqual([expect.objectContaining({ agentId: AGENT, toolUseId: 'toolu_01NvYeuskueDSYL4Jnz5JCkh', status: 'done' })]),
          ),
        ]),
      ),
    );

    const held = said.filter((one) => one.at >= 1792739506539 && one.at < 1792739526783);
    expect(held.length).toBeGreaterThan(8);   // the subagent's lines change the card all through the hold
    expect(held.filter((one) => one.summary.state !== 'waiting' || !one.summary.pendingDecision)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Sequences built from the shapes the ledger and the transcripts have, for the orders that the rules are tested alone for elsewhere
// ---------------------------------------------------------------------------------------------------------------------

describe('realistic sequences of the hooks and the transcript', () => {
  const PUSH = { command: 'git push origin feat/refund-requests', description: 'Push the branch' };
  const LIST = { command: 'ls', description: 'List files' };
  const REFUSAL =
    "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";
  const marker = (time: string, forToolUse = true): Step => ({
    at: at(time),
    row: { type: 'user', uuid: `i-${time}`, timestamp: iso(at(time)), message: { role: 'user', content: [{ type: 'text', text: forToolUse ? '[Request interrupted by user for tool use]' : '[Request interrupted by user]' }] } },
  });
  const prompt = (time: string, words: string): Step => ({
    at: at(time),
    row: { type: 'user', uuid: `p-${time}`, timestamp: iso(at(time)), message: { role: 'user', content: words }, origin: { kind: 'human' } },
  });
  const check = (time: string, expected: Partial<SessionSummary>): Step => ({ at: at(time), check: (summary) => expect(summary, time).toMatchObject(expected) });

  // Context compaction writes the recent tail of the conversation again after its boundary: the same rows with new uuids, their own old times, and the ids of
  // the tool calls they were (a session of 2026-10-06 has four such rows after a manual /compact). A request that is pending then is not answered by them.
  it('keeps a pending request through a compaction that writes old rows again: old times, new uuids, the ids of old calls', async () => {
    const h = harness({ agents: [agent(SID_A, BUSY)], now: at('10:00:00.000') });
    const rewritten = (row: object): object => ({ ...row, uuid: `again-${String((row as { uuid: string }).uuid)}` });
    const oldCall = callRow('09:50:00.000', 'toolu_old', 'Bash', PUSH);
    const oldRefusal = resultRow('09:50:04.000', 'toolu_old', REFUSAL, { is_error: true });
    const oldMarker = marker('09:50:04.010');
    const oldQuestion = callRow('09:52:00.000', 'toolu_q_old', 'AskUserQuestion', { questions: [{ header: 'Remote', question: 'Which remote?' }] });
    const oldAnswer = resultRow('09:52:30.000', 'toolu_q_old', 'The user answered: "Which remote?"="origin".');

    await replay(h, SID_A, [
      oldCall,
      oldRefusal,
      oldMarker,
      oldQuestion,
      oldAnswer,
      callRow('10:00:00.900', 'toolu_new', 'Bash', PUSH),
      hookAt(at('10:00:01.000'), 'PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_new' }),
      hookAt(at('10:00:01.008'), 'PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }),
      { at: at('10:00:01.500'), list: DIALOG },
      check('10:00:02.000', { state: 'waiting', waitingFor: 'permission', pendingDecision: true, activity: 'Needs permission: Bash Push the branch' }),
      // the compaction: its boundary and summary, then the old tail again
      { at: at('10:00:05.000'), row: { type: 'system', subtype: 'compact_boundary', uuid: 'cb', timestamp: iso(at('10:00:05.000')), compactMetadata: { trigger: 'auto' } } },
      { at: at('10:00:05.010'), row: { type: 'user', uuid: 'cs', isCompactSummary: true, timestamp: iso(at('10:00:05.010')), message: { role: 'user', content: 'This session is being continued from a previous conversation.' } } },
      ...[oldCall, oldRefusal, oldMarker, oldQuestion, oldAnswer].map((step) => ({ at: at('10:00:05.020'), row: rewritten((step as { row: object }).row) })),
      check('10:00:05.500', { state: 'waiting', waitingFor: 'permission', pendingDecision: true, activity: 'Needs permission: Bash Push the branch' }),
      // and the answer of the call itself, refused
      resultRow('10:00:20.000', 'toolu_new', REFUSAL, { is_error: true }),
      marker('10:00:20.010'),
      { at: at('10:00:21.000'), list: IDLE },
      check('10:00:21.100', { state: 'idle', waitingFor: null, pendingDecision: false, activity: 'Refused: Bash Push the branch' }),
    ]);
  });

  // The terminal "No" writes the refusal and the interrupt marker; the person types the next prompt at once. Its UserPromptSubmit can reach the store before
  // the watcher has read the refusal, or after: the session ends up the same either way.
  it.each(['the hook first', 'the transcript first'])('ends up the same after a "No" and a prompt, whichever the store hears of first: %s', async (order) => {
    const base: Step[] = [
      callRow('10:00:00.900', 'toolu_1', 'Bash', PUSH),
      hookAt(at('10:00:01.000'), 'PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }),
      hookAt(at('10:00:01.008'), 'PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }),
      { at: at('10:00:01.500'), list: DIALOG },
      resultRow('10:00:04.000', 'toolu_1', REFUSAL, { is_error: true }),
      marker('10:00:04.010'),
    ];
    const hookStep = hookAt(at(order === 'the hook first' ? '10:00:04.100' : '10:00:04.400'), 'UserPromptSubmit', { prompt: 'use the other remote' });
    const promptRow = prompt(order === 'the hook first' ? '10:00:04.120' : '10:00:04.420', 'use the other remote');
    const h = harness({ agents: [agent(SID_A, BUSY)], now: at('10:00:00.000') });

    await replay(h, SID_A, [...base, hookStep, promptRow, { at: at('10:00:06.000'), list: BUSY }]);

    expect(h.store.get(SID_A)).toMatchObject({ state: 'working', waitingFor: null, askLine: null, pendingDecision: false, activity: 'Prompt: use the other remote' });
  });

  it('ends up with the same summary in both orders of a "No" and the prompt after it', async () => {
    const run = async (hookFirst: boolean): Promise<SessionSummary | undefined> => {
      const h = harness({ agents: [agent(SID_A, BUSY)], now: at('10:00:00.000') });
      await replay(h, SID_A, [
        callRow('10:00:00.900', 'toolu_1', 'Bash', PUSH),
        hookAt(at('10:00:01.000'), 'PreToolUse', { tool_name: 'Bash', tool_input: PUSH, tool_use_id: 'toolu_1' }),
        hookAt(at('10:00:01.008'), 'PermissionRequest', { tool_name: 'Bash', tool_input: PUSH }),
        { at: at('10:00:01.500'), list: DIALOG },
        resultRow('10:00:04.000', 'toolu_1', REFUSAL, { is_error: true }),
        marker('10:00:04.010'),
        // the hook at 04.100 (before the watcher's read at 04.260) or at 04.300 (after it), the prompt row written at 04.320 either way
        hookAt(at(hookFirst ? '10:00:04.100' : '10:00:04.300'), 'UserPromptSubmit', { prompt: 'use the other remote' }),
        prompt('10:00:04.320', 'use the other remote'),
        { at: at('10:00:06.000'), list: BUSY },
      ]);
      return h.store.get(SID_A);
    };

    const hookFirst = await run(true);
    const transcriptFirst = await run(false);

    expect({ ...hookFirst, updatedAt: 0, transcriptPath: '' }).toEqual({ ...transcriptFirst, updatedAt: 0, transcriptPath: '' });
  });

  // The server restarts; the statusline file of a session is there when it boots, and gone after the first refresh (the session's status line is no longer
  // the wrapper, or the file was removed): the window goes back to the config's, from the watcher's event or from the read once the watchers arm.
  it.each(['the watcher says the file is gone', 'the read after the watchers arm finds it gone'])('measures by the config again after a restart once the statusline file is gone: %s', async (how) => {
    const first = harness({ agents: [agent(SID_A, BUSY)], now: at('10:00:00.000') });
    const file = join(first.dataDir, 'statusline', `${SID_A}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ session_id: SID_A, model: { id: 'claude-opus-5-5' }, context_window: { context_window_size: 400_000 } }));
    first.store.refreshStatuslines();
    await replay(first, SID_A, [
      { at: at('10:00:00.500'), list: BUSY },
      { at: at('10:00:01.000'), row: { type: 'assistant', uuid: 'a1', timestamp: iso(at('10:00:01.000')), message: { id: 'm1', model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: 'Reading the code' }], usage: { input_tokens: 1000 } } } },
    ]);
    expect(first.store.get(SID_A)?.tokens).toEqual({ context: 1000, windowSize: 400_000, windowSource: 'statusline' });
    first.store.close();

    const restarted = harness({ dirs: { claudeHome: first.claudeHome, dataDir: first.dataDir }, agents: [agent(SID_A, BUSY)], now: at('10:05:00.000') });
    await restarted.store.refreshSessions();
    expect(restarted.store.get(SID_A)?.tokens).toEqual({ context: 1000, windowSize: 400_000, windowSource: 'statusline' });

    rmSync(file);
    if (how === 'the watcher says the file is gone') restarted.store.refreshStatusline(SID_A);
    else restarted.store.refreshStatuslines();

    expect(restarted.store.get(SID_A)?.tokens).toEqual({ context: 1000, windowSize: 1_000_000, windowSource: 'model' });
    restarted.store.refreshTranscript(SID_A);
    await restarted.store.refreshSessions();
    expect(restarted.store.get(SID_A)?.tokens).toEqual({ context: 1000, windowSize: 1_000_000, windowSource: 'model' });
  });

  // An agent that names no type (the kind Claude Code runs for itself) runs a tool that asks for a permission, and stops: its SubagentStop, which names no
  // type either, ends its request, as a typed one does.
  it('ends a subagent\'s request by its SubagentStop when the Stop names no type', async () => {
    const h = harness({ agents: [agent(SID_A, BUSY)], now: at('10:00:00.000') });
    const UNTYPED = { agent_id: 'a2b3c4d5e6f708192', agent_type: '' };

    await replay(h, SID_A, [
      hookAt(at('10:00:01.000'), 'PreToolUse', { ...UNTYPED, tool_name: 'Bash', tool_input: LIST, tool_use_id: 'toolu_s1' }),
      hookAt(at('10:00:01.010'), 'PermissionRequest', { ...UNTYPED, tool_name: 'Bash', tool_input: LIST }),
      check('10:00:01.100', { state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash List files' }),
      hookAt(at('10:00:09.000'), 'SubagentStop', { ...UNTYPED, last_assistant_message: 'ls' }),
      { at: at('10:00:10.000'), list: BUSY },
      check('10:00:10.100', { state: 'working', waitingFor: null, pendingDecision: false }),
    ]);

    expect(h.store.get(SID_A)?.subagents).toEqual([expect.objectContaining({ agentId: UNTYPED.agent_id, status: 'done', activity: null })]);
  });
});
