import { createHash } from 'node:crypto';
import type { TranscriptFacts } from '../sources/transcript';
import { QUESTION_TOOLS } from '../util/tools';
import { textOrNull } from '../util/values';
import type { HookState } from './summary';
import { stableJson } from './summary';

// Which call a permission request is about, and what shows it answered (rulings R55 and R58). Every source that can answer a request goes by one
// identity order:
//   1. The id of the call (its tool_use_id). When the request and what answers it both have one, they are the same call when the ids are equal: an id
//      names one call whatever its input says by then (the input of the PostToolUse of an AskUserQuestion has the answers in it, an ExitPlanMode's is {},
//      an Artifact's has keys of its own). An id that is the request's own (`idFrom` 'own': its payload gave it, or the PreToolUse that came after it) is
//      all that counts; one that the request took as a guess ('guessed': from a PreToolUse before it; 'adopted': from the question open in the
//      transcript) may be another call's, and then rule 2 counts as well, as it did before the ids.
//   2. Else the tool and the input: the same tool, and the same input (by its digest) when both sides carry one. A request that names no tool (the one a
//      permission_prompt Notification raises) is answered by any call of its agent.
//   3. Else the time, for what names no call: the marker of an interrupted turn dated after the request (R55), a poll of the agents list asked for at least
//      a second after it (R58). Both are about the main agent's turn, so they answer the main agent's requests only.
// And always the agent: a subagent's request is answered by that subagent's events, the main agent's by the main agent's.
//
// A real PermissionRequest carries no id of its call; the PreToolUse of the call does. The relay posts each hook the moment it fires, and the two race: the
// PreToolUse comes first as a rule (0 to 0.8 s before, in one day's ledger), and once in 25 it came 3 ms after. A request takes the id of the PreToolUse of
// the same call (same agent, tool and input) nearest to it in time within CALL_WINDOW_MS: the nearest one before it, as a guess (an identical call made just
// before is the same to it), or one that comes after it, as its own, when that one is nearer (`callIdFor`, `noteCall`). A question whose request still has
// no id takes the id of the question that the transcript shows open, when that is a call of the same tool (`adoptQuestion`), and its own PreToolUse replaces
// that one. The store keeps the requests in HookState.requests; hooks.ts says what drops them.

/** What an event, a row or a request says of the call it is about; null for what it does not say. */
export interface CallRef {
  toolUseId: string | null;   // the id of the call: its tool_use block in the transcript
  tool: string | null;        // the name of the tool
  digest: string | null;      // sha256 of the tool's input as JSON with sorted keys
}

/** A permission prompt that no answer has been seen for: one agent's, about one call (or none, for the request a Notification raises). */
export interface PendingRequest extends CallRef {
  agentId: string | null;   // the subagent that asked, by agent_id; null for the main agent
  idFrom: 'own' | 'guessed' | 'adopted' | null; // where `toolUseId` came from: its payload or a PreToolUse after it, a PreToolUse before it, the open question; null with no id
  callAt: number | null;    // when the PreToolUse that gave `toolUseId` was received; null when no PreToolUse did (the payload or the transcript did, or nothing yet)
  line: string | null;      // "Needs permission: Bash Push the branch"; null for a request only a Notification reported
  refused: string | null;   // "Refused: Bash Push the branch": what the session says once the call is turned down; null for a request that names no tool, and for a question
  interrupted: string | null; // "Interrupted: Bash Push the branch": what it says once the call was cut off (a delivered message, a turn abort) or stopped by the Bash tool; null as for `refused`
  at: number;               // when the request was received: what the transcript must show after, to show it answered (R55), and what a poll of the agents list is dated against (R58)
}

/** A call a PreToolUse announced, for the PermissionRequest of the same call that comes after it (`callIdFor`). */
export interface RecentCall {
  agentId: string | null;
  tool: string;
  digest: string | null;
  toolUseId: string;
  at: number;   // when the PreToolUse was received
}

/** How far from a PermissionRequest, before it or after it, the PreToolUse of its call can be, at most, and still give the request its id. */
export const CALL_WINDOW_MS = 2_000;

// How many PreToolUse calls are remembered: a PermissionRequest comes within a second of its PreToolUse, and calls made beside it (parallel tool calls) are the
// only ones in between.
const MAX_CALLS = 32;

/** How long after a request a poll of the agents list has to be asked for to answer it: a dialog shows as blocked in the list a moment after its request (0.4 s in the one timing that was made), and until then the list says what it said before the dialog. */
const AGENTS_SETTLE_MS = 1_000;

/** The digest of a tool's input, the same for the same input whatever order its keys came in. */
function digestOf(input: unknown): string {
  return createHash('sha256').update(stableJson(input)).digest('hex');
}

/** The call a hook event is about, as its payload tells it. */
export function callOf(payload: Record<string, unknown>): CallRef {
  return {
    toolUseId: textOrNull(payload.tool_use_id),
    tool: textOrNull(payload.tool_name),
    digest: payload.tool_input === undefined ? null : digestOf(payload.tool_input),
  };
}

/** Whether two inputs of one tool can be the same input: their digests are equal, or one side carries no input and cannot be compared. */
function sameInput(a: string | null, b: string | null): boolean {
  return a === null || b === null || a === b;
}

/** Whether a call that a PreToolUse of `agentId` announces is the request's call by rule 2: the same agent, the same tool (the request names one), the same input. */
function sameCall(request: PendingRequest, agentId: string | null, tool: string, digest: string | null): boolean {
  return request.agentId === agentId && request.tool === tool && sameInput(request.digest, digest);
}

/** Whether an event of `agentId` about `call` (a PostToolUse, a PostToolUseFailure, a PermissionDenied) is about the request's call: rules 1 and 2. */
export function isCallOf(request: PendingRequest, agentId: string | null, call: CallRef): boolean {
  if (request.agentId !== agentId) return false;
  const byInput = request.tool === null || (call.tool === request.tool && sameInput(call.digest, request.digest));   // a request that names no call: any call
  if (request.toolUseId === null || call.toolUseId === null) return byInput;
  return request.toolUseId === call.toolUseId || (request.idFrom !== 'own' && byInput);
}

/**
 * The id of the call a new PermissionRequest of `agentId`, received at `at`, is about, where it came from, and when the PreToolUse that told it was received:
 * the id its payload gives, its own (no real one gives any); else, as a guess, that of the PreToolUse of the same call nearest before it within
 * CALL_WINDOW_MS. Nothing when there is none: an identical call made longer ago is another call, and the request's own PreToolUse may come after it.
 */
export function callIdFor(calls: readonly RecentCall[], agentId: string | null, call: CallRef, at: number): Pick<PendingRequest, 'toolUseId' | 'idFrom' | 'callAt'> {
  if (call.toolUseId !== null) return { toolUseId: call.toolUseId, idFrom: 'own', callAt: null };
  let nearest: RecentCall | null = null;
  for (const known of calls) {
    if (known.agentId !== agentId || known.tool !== call.tool || !sameInput(known.digest, call.digest)) continue;
    if (at - known.at < 0 || at - known.at > CALL_WINDOW_MS) continue;
    if (nearest === null || known.at >= nearest.at) nearest = known;
  }
  return nearest === null ? { toolUseId: null, idFrom: null, callAt: null } : { toolUseId: nearest.toolUseId, idFrom: 'guessed', callAt: nearest.at };
}

/**
 * Remembers the call a PreToolUse of `agentId`, received at `at`, announces (for a PermissionRequest of it that comes after it), and gives its id, as their
 * own, to the pending requests of the same call that came before it, by at most CALL_WINDOW_MS: one that has no id yet, one whose id it took from the question
 * open in the transcript, and one whose id came from a PreToolUse farther from it in time (an earlier call of the same tool and input, which it took for its
 * own before its own PreToolUse came). An id that the payload of the request gave is not replaced.
 */
export function noteCall(hook: Pick<HookState, 'calls' | 'requests'>, agentId: string | null, call: CallRef, at: number): void {
  const { toolUseId, tool, digest } = call;
  if (toolUseId === null || tool === null) return;
  hook.calls.push({ agentId, tool, digest, toolUseId, at });
  if (hook.calls.length > MAX_CALLS) hook.calls.shift();
  for (const request of hook.requests.values()) {
    if (!sameCall(request, agentId, tool, digest) || at < request.at || at - request.at > CALL_WINDOW_MS) continue;
    const nearer = request.toolUseId === null || request.idFrom === 'adopted' || (request.callAt !== null && at - request.at < request.at - request.callAt);
    if (!nearer) continue;
    request.toolUseId = toolUseId;
    request.idFrom = 'own';
    request.callAt = at;
  }
}

/**
 * Gives a question's request of the main agent that still has no id the id of the question that the transcript shows open, when that question is a call of
 * the same tool: its PreToolUse never came, or has not come yet. It is a guess (the open question may be an earlier one whose answer is not read yet): its
 * own PreToolUse, when it comes, replaces it (`noteCall`).
 */
export function adoptQuestion(request: PendingRequest, facts: TranscriptFacts): void {
  const open = facts.pendingQuestion;
  if (open === null || request.toolUseId !== null || request.agentId !== null || request.tool !== open.tool) return;
  request.toolUseId = open.toolUseId;
  request.idFrom = 'adopted';
}

/**
 * How the transcript shows the request answered, if it does (ruling R55): 'refused', 'interrupted' or 'answered'. By the result of its call first (rule 1), dated
 * at or after the request or with no time (a row with no time cannot be shown to be older), which tells what became of the call (its row's `toolDenialKind`, or
 * its text: sources/transcript.ts): refused (turned down by the person at its dialog, or stopped with Esc while it ran, which Claude Code writes as the same
 * row; or denied by a rule or by the classifier), interrupted (cut off by a delivered message or a turn abort, or stopped by the Bash tool), or 'answered' (it
 * ran). Else by the marker of an interrupted turn dated after
 * the request (rule 3), which says 'refused' for every request of the main agent whichever call it was for: the turn that was interrupted is the main agent's,
 * and the dialogs it had up are gone (the terminal "No" and Esc on a question both leave the marker and no hook event). A subagent's request is its own: its
 * events end it.
 */
export function answerInTranscript(request: PendingRequest, facts: TranscriptFacts): 'refused' | 'interrupted' | 'answered' | null {
  const { toolUseId } = request;
  const result = toolUseId === null ? undefined : facts.recentResults.findLast((known) => known.toolUseId === toolUseId && (known.at === 0 || known.at >= request.at));
  if (result !== undefined) return result.outcome === 'ran' ? 'answered' : result.outcome;
  return request.agentId === null && facts.interruptedAt > request.at ? 'refused' : null;
}

/**
 * Whether a poll of the agents list asked for at `polledAt`, which says the session is working or idle, answers the request (ruling R58; rule 3): a request of
 * the main agent, asked at least a second before the poll (`polledAt` is when the poll was asked for, not when it came back: a list that comes back after a
 * request may have been read before it). Not a subagent's request (the list has no state of an agent of its own), and not a question's, whose dialog is
 * blocked in the list too and whose answer is the result in the transcript (ruling R21).
 */
export function answeredByPoll(request: PendingRequest, polledAt: number): boolean {
  if (request.agentId !== null || (request.tool !== null && QUESTION_TOOLS.has(request.tool))) return false;
  return polledAt - request.at >= AGENTS_SETTLE_MS;
}
