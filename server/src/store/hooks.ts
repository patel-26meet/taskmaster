import type { SubagentSummary } from '@taskmaster/shared';
import type { AgentsEntry } from '../sources/agents';
import { QUESTION_TOOLS, summarizeToolUse } from '../util/tools';
import { clipLine, textOrNull } from '../util/values';
import { isHarnessText } from '../sources/transcript';
import { agentsSayWorkingOrIdle } from './derive';
import type { PendingRequest } from './requests';
import { adoptQuestion, answerInTranscript, answeredByPoll, callIdFor, callOf, isCallOf, noteCall } from './requests';
import type { HookState, SessionEntry } from './summary';
import { PROCESS_GONE, knowsSubagent } from './summary';

// The state mapping of hook events (the twelve that carry state) onto the hook half of a session. Nothing here touches the
// sources or emits anything: the store calls `applyHookEvent` and then rebuilds the summary.

// Every other event name (all the ledger-only hooks such as ConfigChange) is ignored by the store.
export const STATE_EVENTS: ReadonlySet<string> = new Set([
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'PermissionDenied',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  'Notification',
  'SessionEnd',
]);

/** The line of a tool that is starting, in the words of a hook ("Running Edit: /repo/a.ts"); the transcript says it its own way, see sources/transcript.ts. */
export function runningLine(tool: string, input: unknown): string {
  const subject = summarizeToolUse(tool, input);
  return subject === '' ? `Running ${tool}` : `Running ${tool}: ${subject}`;
}

/**
 * The line of a pending permission request: what it needs a permission for ("Needs permission: Bash Push the branch"), or, for the dialog of a question,
 * which is no permission to give, what it asks: "Asking you: <header>" for an AskUserQuestion (its first question's header, else its text) and
 * "Asking you: plan approval" for an ExitPlanMode.
 */
export function permissionLine(tool: string | null, input: unknown): string {
  if (tool === null) return 'Needs permission';
  if (tool === 'ExitPlanMode') return 'Asking you: plan approval';
  const subject = summarizeToolUse(tool, input);
  if (tool === 'AskUserQuestion') return `Asking you: ${subject === '' ? 'a question' : subject}`;
  return subject === '' ? `Needs permission: ${tool}` : `Needs permission: ${tool} ${subject}`;
}

/**
 * What the session says of a call that was turned down ("Refused: Bash Push the branch") or stopped while it ran (also "Refused: ...", ruling R68; "Interrupted: ..." is for the cancelled and interrupted kinds); null for a request
 * that names no tool, and for a question, whose line is "Asked: ...".
 */
function endedLine(how: 'Refused' | 'Interrupted', tool: string | null, input: unknown): string | null {
  if (tool === null || QUESTION_TOOLS.has(tool)) return null;
  const subject = summarizeToolUse(tool, input);
  return subject === '' ? `${how}: ${tool}` : `${how}: ${tool} ${subject}`;
}

export function clearEnd(hook: HookState): void {
  hook.ended = false;
  hook.endedAt = null;
  hook.endReason = null;
}

// Permission requests ----------------------------------------------------------------------------------------------------------
//
// A PermissionRequest is kept until something answers it, and what answers it is told by whose it is and which call it is: the main
// agent's, or a subagent's by its agent_id; and the call, by the identity order of requests.ts (the id of the call, then the tool and
// its input, then the time). Events that are another agent's, or another call's, do not answer it: a subagent's tool finishing says
// nothing of a prompt the main agent is still showing. The session waits while any request is pending, and `buildSummary` shows the
// line of the one asked last.
//   answered by:  PostToolUse and PostToolUseFailure of the same agent and call; PermissionDenied of the same agent and call
//   dropped by:   Stop (the main agent's requests), SubagentStop (all of that agent's), a UserPromptSubmit of the person (all; one that
//                 the harness wrote is none, ruling R59), a Notification of type idle_prompt (all): the turn is over, or Claude is waiting
//                 to be told what to do next, so nothing can still be waiting for a permission.
//   settled by:   the transcript (ruling R55): the terminal "No" on the dialog refuses the call and interrupts the turn, and so does Esc on a
//                 question, and neither fires any of the events above. What the transcript gets is a user row "[Request interrupted by user
//                 for tool use]", and for a refused call a tool_result for it too. A result for the call ends that request; the marker, dated
//                 after the requests, ends every request of the main agent: `settleFromTranscript`. A call that was refused is not running: the
//                 session says "Refused: Bash Push the branch" until something else happens, and not what the transcript says, which is the call;
//                 nor is one that a delivered message or a turn abort cut off (its row says `cancelled` or `interrupted`): "Interrupted: ...".
//                 Esc on a call that was approved and runs writes the row of a "No" (`user-rejected`), so a request still pending then reads
//                 "Refused" (ruling R68); the agents list has ended it a second or more after the approval, in a session it has shown blocked.
//   and by:       the agents list (ruling R58): once the person approves, nothing fires until the PostToolUse of the call, which for a command that
//                 runs for minutes is minutes of "Needs permission". The list says blocked while a dialog is open, and working or idle once it is
//                 answered: a list that says so, asked for at least a second after a request, ends that request only while it is pending
//                 (the main agent's, `settleFromAgents`) of a session that the list has shown blocked in this run (a version whose list did not would lose every request a second after it).
//                 The call is running then, and the session says what it runs. The list cannot tell a refusal from an approval, so the store reads
//                 the transcript first when the list may end a request (`agentsMaySettle`): a refusal that it shows is told as one.

/** The key a request is kept by: the agent, the tool and the input. A call that is asked for again is the same request, asked last again. */
function requestKey(request: PendingRequest): string {
  return [request.agentId ?? '', request.tool ?? '', request.digest ?? ''].join('\0');
}

/** The line of the request `agentId` asked last that is still pending and has one. */
function lastLineOf(hook: HookState, agentId: string | null): string | null {
  let line: string | null = null;
  for (const request of hook.requests.values()) if (request.agentId === agentId) line = request.line ?? line;
  return line;
}

/**
 * Takes the requests `drop` picks out of the pending ones, and what went with them: the main agent's running line, which was about
 * a call that is no longer waiting, or a subagent's line, when it still says what the request said (it then says what the subagent
 * has asked for before that and is still waiting for, or nothing).
 */
function dropRequests(hook: HookState, drop: (request: PendingRequest) => boolean): void {
  for (const [key, request] of hook.requests) {
    if (!drop(request)) continue;
    hook.requests.delete(key);
    if (request.agentId === null) {
      hook.runningLine = null;
      continue;
    }
    const subagent = hook.subagents.get(request.agentId);
    if (subagent !== undefined && request.line !== null && subagent.activity === request.line) {
      hook.subagents.set(request.agentId, { ...subagent, activity: lastLineOf(hook, request.agentId) });
    }
  }
}

function hasRequests(hook: HookState, agentId: string | null): boolean {
  for (const request of hook.requests.values()) if (request.agentId === agentId) return true;
  return false;
}

/**
 * Takes off the requests the transcript shows answered (ruling R55, `answerInTranscript`), after giving a question's request that has no id the id of
 * the question the transcript shows open. The store runs it after it has read the transcript, and a request that arrives does it for itself: the
 * transcript may be ahead of the hook. A call that was refused, or stopped while it ran, is not running, so the session says so (of the request asked
 * last, when there are several) instead of what the transcript does, which is the call.
 */
export function settleFromTranscript(entry: SessionEntry): void {
  const { facts, hook } = entry;
  if (facts === null || hook.requests.size === 0) return;
  for (const request of hook.requests.values()) adoptQuestion(request, facts);
  const lines: (string | null)[] = [];
  dropRequests(hook, (request) => {
    const answer = answerInTranscript(request, facts);
    if (answer === 'refused') lines.push(request.refused);
    else if (answer === 'interrupted') lines.push(request.interrupted);
    return answer !== null;
  });
  const line = lines.findLast((told) => told !== null) ?? null;
  if (line !== null) hook.runningLine = line;
}

/**
 * Whether a list that shows the session as `agents` may end a request of it (`settleFromAgents`): the list has shown the session blocked at some poll of this run, the main
 * agent has a request pending, and the list says the session is working or idle. R58 was verified on one version of Claude Code (2.1.309), whose list shows a session with a
 * dialog open as blocked; under a version whose list does not, the first poll a second after a request would end it while the dialog is up. So a session that the list has
 * never shown blocked is left to its own events, as before R58 (its PostToolUse ends the request). The store reads the transcript of a session that the list may settle
 * first: on a refusal the transcript and the list change at the same moment, and the list cannot tell a refusal from an approval, the transcript can (ruling R55), so a
 * request that the list ended before the transcript was read would never be told as refused.
 */
export function agentsMaySettle(entry: SessionEntry, agents: AgentsEntry): boolean {
  return entry.seenBlocked && hasRequests(entry.hook, null) && agentsSayWorkingOrIdle(agents);
}

/**
 * Takes off the main agent's requests that a poll of the agents list shows answered (ruling R58, `answeredByPoll`). A session with a dialog open is blocked in the
 * list, and working or idle once the dialog is answered: a list that says that of the session, asked for at least a second after a request, ends it. The store
 * calls this for a list that came back, never after a failed poll, whose entries are the last good list's and say nothing of a dialog raised since (ruling R25).
 * The call is running then, not refused (the list cannot tell the two apart, the transcript can: R55), so the line is what the hooks said of it while it runs
 * (`runningLine` is left as it is) and never "Refused". Every request is left alone while the transcript has a question open: a request that names no call may be
 * the question's, and a question is answered in the transcript (ruling R21).
 */
export function settleFromAgents(entry: SessionEntry, agents: AgentsEntry, polledAt: number): void {
  const { facts, hook } = entry;
  if (!agentsMaySettle(entry, agents)) return;
  if (facts !== null && facts.pendingQuestion !== null) return;
  for (const [key, request] of hook.requests) if (answeredByPoll(request, polledAt)) hook.requests.delete(key);
}

// Subagent entries ---------------------------------------------------------------------------------------------------------
//
// A subagent is there when a SubagentStart that tells its type says so, when a tool event of its own (a line, a permission request) says so, or when
// the parent transcript lists it. A SubagentStop finishes the one that is there and makes none (ruling R57). Claude Code ends short agents of its own
// that never start in any way the hooks, the transcript or a file show: the Stop has an empty agent_type and names a transcript that was never
// written, and every one of them used to be a row on the board, of type "unknown". For the same reason a SubagentStart that tells no type makes no
// subagent until a source shows the agent. The start is remembered for START_MEMORY_MS (`pendingStarts`), and when the agent shows itself in that time,
// by a transcript of its own on disk or by the Agent call of the parent transcript that lists it, the store makes the subagent of it (`promoteStart`):
// it looks right after the event, before a SubagentStop for the agent is applied, and each time it reads the files again (sessions.ts).

/** How long a SubagentStart that told no type, for an agent that no source shows, is remembered. */
export const START_MEMORY_MS = 60_000;

// How many such starts are remembered at most. A few in a minute is what real ones come to; the route that takes them is open to anything on the machine.
const MAX_PENDING_STARTS = 64;

function newHookSubagent(agentId: string, type: string | null, at: number): SubagentSummary {
  return {
    toolUseId: `hook:${agentId}`,
    agentId,
    type: type ?? 'unknown',
    description: '',   // the transcript supplies one when it lists the same subagent
    model: null,
    effort: null,
    tokens: null,
    status: 'running',
    activity: null,
    startedAt: at,
    finishedAt: null,
    transcriptPath: null,
    transcriptBytes: null,
  };
}

/**
 * The entry the hooks have for the agent, or a new one when they have none (the transcript lists the agent, or the hook stream missed its start). A new one
 * begins when the SubagentStart that was remembered for the agent was received, if one was, and takes that start: it is then no longer remembered.
 */
function takeHookSubagent(hook: HookState, agentId: string, type: string | null, at: number): SubagentSummary {
  const existing = hook.subagents.get(agentId);
  if (existing !== undefined) return existing;
  const startedAt = hook.pendingStarts.get(agentId) ?? at;
  hook.pendingStarts.delete(agentId);
  return newHookSubagent(agentId, type, startedAt);
}

/** Remembers a SubagentStart that told no type, for an agent that no source shows (yet). The oldest one goes when there are too many. */
function rememberStart(hook: HookState, agentId: string, at: number): void {
  hook.pendingStarts.delete(agentId);   // heard again: it is the newest again
  hook.pendingStarts.set(agentId, at);
  if (hook.pendingStarts.size > MAX_PENDING_STARTS) {
    const oldest = hook.pendingStarts.keys().next();
    if (!oldest.done) hook.pendingStarts.delete(oldest.value);
  }
}

/**
 * Makes a subagent of the start that was remembered for the agent, received at `since`, now that the agent has shown itself: of type unknown, running
 * from `since`, with `transcriptPath` as its transcript when it is on disk. The store decides when: it looks at the files (see sessions.ts). An entry
 * that the hooks have of the agent by now stands (it is the agent's, and has more to say), and the start is forgotten all the same.
 */
export function promoteStart(hook: HookState, agentId: string, since: number, transcriptPath: string | null): void {
  hook.pendingStarts.delete(agentId);
  if (hook.subagents.has(agentId)) return;
  hook.subagents.set(agentId, { ...newHookSubagent(agentId, null, since), transcriptPath });
}

/** Puts a tool line on a subagent, creating it if the hook stream missed its start. A subagent that finished is left alone. */
function setSubagentLine(hook: HookState, agentId: string, type: string | null, line: string, at: number): void {
  if (hook.subagents.get(agentId)?.status === 'done') return;
  hook.subagents.set(agentId, { ...takeHookSubagent(hook, agentId, type, at), activity: line });
}

function clearSubagentLine(hook: HookState, agentId: string): void {
  const existing = hook.subagents.get(agentId);
  if (existing !== undefined && existing.activity !== null) hook.subagents.set(agentId, { ...existing, activity: null });
}

/**
 * Applies one state-bearing hook event to the session's hook state. `at` is when the event was received (the time stamped on
 * hook subagents), `now` is the store clock (the time a SessionEnd is dated by). The event's `agent_id` says it fired inside
 * a subagent: its tool lines go on that subagent, and a `transcript_path` it carries is the parent's, never the subagent's.
 * `exists` says whether a file is on disk (the store passes existsSync): the one test of the files that an event needs.
 */
export function applyHookEvent(
  entry: SessionEntry,
  event: string,
  payload: Record<string, unknown>,
  at: number,
  now: number,
  exists: (path: string) => boolean,
): void {
  const { hook } = entry;
  const agentId = textOrNull(payload.agent_id);
  const agentType = textOrNull(payload.agent_type);
  switch (event) {
    case 'SessionStart':
      clearEnd(hook);   // the same session id started again (a resume)
      hook.runningLine = 'Session started';
      break;
    case 'UserPromptSubmit': {
      const prompt = textOrNull(payload.prompt) ?? '';
      // Claude Code delivers through this hook what the harness writes into the conversation, as well as what the person types: a subagent's hand-back
      // and a message of another session (`<agent-message from="...">`), the notification of a finished task, the interrupt marker, the echo of a
      // command. None of that is the person's (ruling R59), and none of it has come with an agent_id: it is told by how it begins (`isHarnessText`, the
      // list the transcript reader goes by). Nor is a prompt that fired inside a subagent (an agent_id), should one come. Either changes nothing here:
      // no request is dropped, no question is answered, the line stays; the ledger has the row in full.
      if (agentId !== null || isHarnessText(prompt)) break;
      dropRequests(hook, () => true);
      // The assistant's text that asks is answered by a prompt: the transcript shows the prompt row a moment later. A slash command is no answer: a
      // local one (`/context`) leaves the question standing, and one that starts a turn is followed by the rows of that turn.
      if (!prompt.startsWith('/')) hook.lastPromptAt = at;
      const words = clipLine(prompt, 120);
      if (words !== '') hook.runningLine = `Prompt: ${words}`;
      break;
    }
    case 'PreToolUse': {
      const tool = textOrNull(payload.tool_name);
      if (tool === null) break;
      noteCall(hook, agentId, callOf(payload), at);   // and a request of the same call that came before it takes the id of the call
      const line = runningLine(tool, payload.tool_input);
      // The line of a main agent that is waiting for a permission is not this one: buildSummary shows the request first. A subagent's
      // own line is the request, and stays it.
      if (agentId === null) hook.runningLine = line;
      else if (!hasRequests(hook, agentId)) setSubagentLine(hook, agentId, agentType, line, at);
      break;
    }
    case 'PostToolUse':
    case 'PostToolUseFailure': {
      if (hook.requests.size > 0) {
        const call = callOf(payload);
        dropRequests(hook, (request) => isCallOf(request, agentId, call));
      }
      if (agentId === null) hook.runningLine = null;
      else if (!hasRequests(hook, agentId)) clearSubagentLine(hook, agentId);
      break;
    }
    case 'PermissionRequest': {
      const call = callOf(payload);
      const { tool, digest } = call;
      const line = permissionLine(tool, payload.tool_input);
      const request: PendingRequest = {
        agentId,
        tool,
        digest,
        ...callIdFor(hook.calls, agentId, call, at),
        line,
        refused: endedLine('Refused', tool, payload.tool_input),
        interrupted: endedLine('Interrupted', tool, payload.tool_input),
        at,
      };
      const key = requestKey(request);
      hook.requests.delete(key);   // asked again: it is the one asked last again
      hook.requests.set(key, request);
      if (agentId !== null) setSubagentLine(hook, agentId, agentType, line, at);
      settleFromTranscript(entry);   // the transcript may have shown it answered before the request got here
      break;
    }
    case 'PermissionDenied': {
      if (hook.requests.size === 0) break;
      const call = callOf(payload);
      dropRequests(hook, (request) => isCallOf(request, agentId, call));
      break;
    }
    case 'SubagentStart': {
      if (agentId === null) break;
      if (agentType === null && !hook.subagents.has(agentId)) {
        rememberStart(hook, agentId, at);   // no type: no subagent until a source shows the agent, which the store looks for at once (ruling R57)
        break;
      }
      const subagent = takeHookSubagent(hook, agentId, agentType, at);
      hook.subagents.set(agentId, { ...subagent, type: agentType ?? subagent.type, status: 'running', finishedAt: null });
      break;
    }
    case 'SubagentStop': {
      if (agentId === null) break;
      dropRequests(hook, (request) => request.agentId === agentId);
      if (!hook.subagents.has(agentId) && !knowsSubagent(entry, agentId)) {
        // An agent that nothing else shows: its Stop makes no subagent (ruling R57; the ledger has the event). A start remembered for it is done with too,
        // or it would make the agent a subagent that is running when something shows it later.
        hook.pendingStarts.delete(agentId);
        break;
      }
      // The transcript the Stop names is the agent's when it is on disk. Claude Code names the usual place; a file that is not there would hide the one
      // that the files show (the meta file names it), which mergedSubagents lays under what the hooks say.
      const named = textOrNull(payload.agent_transcript_path);
      const subagent = takeHookSubagent(hook, agentId, agentType, at);
      hook.subagents.set(agentId, {
        ...subagent,
        type: agentType ?? subagent.type,
        status: 'done',
        finishedAt: at,
        activity: null,
        transcriptPath: named !== null && exists(named) ? named : subagent.transcriptPath,
      });
      break;
    }
    case 'Notification':
      if (payload.notification_type === 'idle_prompt') {
        dropRequests(hook, () => true);   // Claude is waiting to be told what to do next: no permission can be waiting
      } else if (payload.notification_type === 'permission_prompt' && hook.requests.size === 0) {
        // A backup for PermissionRequest: this one lags by about 6 s. It names no call, so it only counts when no request is known.
        const request: PendingRequest = { agentId: null, tool: null, digest: null, toolUseId: null, idFrom: null, callAt: null, line: null, refused: null, interrupted: null, at };
        hook.requests.set(requestKey(request), request);
      }
      break;
    case 'Stop':
      dropRequests(hook, (request) => request.agentId === agentId);   // the main agent's, unless the event says another's
      hook.runningLine = null;
      if (agentId === null) hook.lastStopAt = at;
      break;
    case 'SessionEnd':
      // The first real end stands: a repeated SessionEnd must not move the time. (A session that starts again clears its end
      // first, and an end that was only inferred ("process gone") is replaced by the real one.)
      if (hook.ended && hook.endReason !== PROCESS_GONE) break;
      hook.ended = true;
      hook.endedAt = now;
      hook.endReason = textOrNull(payload.reason) ?? 'session ended';
      break;
    default:
      break;
  }
}
