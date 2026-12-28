import { type SessionState, type WaitingFor, weekdayMsBetween } from '@taskmaster/shared';

export interface DeriveInput {
  ended: boolean;             // a SessionEnd hook was seen (or the store saw the process go)
  present: boolean;           // the session is in the agents list, in the registry with a live pid, or sent a hook event lately
  agentsStatus: string | null;
  agentsState: string | null;
  waitingFor: string | null;  // what the agents list says the session waits for, in its own words ("permission prompt", "input needed", ...)
  registryStatus: string | null;
  alive: boolean;             // the pid is known and the process exists
  updatedAt: number;
  now: number;
  staleAfterMs: number;
  staleSkipsWeekends: boolean;  // staleAfterMs then counts only Monday to Friday, local time
  pendingDecision: boolean;   // a PermissionRequest (or permission_prompt notification) with no answer seen since
  pendingQuestion: boolean;   // the transcript ends with an AskUserQuestion or ExitPlanMode call that has no result yet
  askedForReply: boolean;     // the transcript's last row is assistant text whose final paragraph asks the human something, and no prompt has come since (ask.ts)
  closedWithText?: boolean;   // the transcript's last row is assistant text with a non-empty last line, and no prompt has come since
}

/** The state of a session, and when it is waiting what it waits for (null when it does not wait, or the cause is not known). */
export interface Derived {
  state: SessionState;
  waitingFor: WaitingFor | null;
}

// The agents list `state` values that mean the session has finished.
const TERMINAL_AGENTS_STATES: ReadonlySet<string> = new Set(['done', 'failed', 'stopped']);

export function isTerminalAgentsState(state: string | null): boolean {
  return state !== null && TERMINAL_AGENTS_STATES.has(state);
}

/** What a row of the agents list says that tells whether the session waits for the person. */
export interface AgentsWait {
  state: string | null;
  status: string | null;
  waitingFor: string | null;
}

/** Whether the agents list says the session waits for the person: its status is `waiting`, its state `blocked`, or it names what it waits for. */
export function agentsSayBlocked(row: AgentsWait): boolean {
  return row.status === 'waiting' || row.state === 'blocked' || Boolean(row.waitingFor);
}

/**
 * Whether the agents list says the session is working (state `working`, status `busy`) or idle (status `idle`), which a session with a dialog open is
 * neither: it is blocked. A row that says it has finished, or says none of this, is not.
 */
export function agentsSayWorkingOrIdle(row: AgentsWait): boolean {
  if (agentsSayBlocked(row) || isTerminalAgentsState(row.state)) return false;
  return row.state === 'working' || row.status === 'busy' || row.status === 'idle';
}

const waiting = (waitingFor: WaitingFor | null): Derived => ({ state: 'waiting', waitingFor });

/** Whether the session has ended: a SessionEnd was seen, the agents list says done/failed/stopped, or the session is no longer anywhere. */
function isDone(input: DeriveInput): boolean {
  return input.ended || !input.present || isTerminalAgentsState(input.agentsState);
}

/** Whether the turn of the session is running: the agents list says working (state), or busy (status) for a live process (the registry's status when the list has none). */
function isBusy(input: DeriveInput): boolean {
  return input.agentsState === 'working' || (input.alive && (input.agentsStatus ?? input.registryStatus) === 'busy');
}

function idleMs(input: DeriveInput): number {
  return input.staleSkipsWeekends ? weekdayMsBetween(input.updatedAt, input.now) : input.now - input.updatedAt;
}

/**
 * Whether the process has sat idle past the stale threshold, whatever the state is: the session has not ended, its process is alive, its turn is not running,
 * and nothing has updated it in more than staleAfterMs. The state `stale` is this for a session that waits for nothing; a session that has waited for a reply
 * (or a question, or a permission) that long is waiting, and as old (`SessionSummary.staleAged`: the board shows the line to stop it for both).
 */
export function isStaleAged(input: DeriveInput): boolean {
  return !isDone(input) && input.alive && !isBusy(input) && idleMs(input) > input.staleAfterMs;
}

/**
 * The state of a session, first matching row wins: done > waiting > working > stale > idle. Inside waiting the order says what it waits for:
 *   done:    a SessionEnd was seen, the agents list says done/failed/stopped, or the session is no longer anywhere
 *   waiting: for a question: an alive session has an unanswered AskUserQuestion or ExitPlanMode call in its transcript
 *            for a permission: a decision is pending (hooks), or the agents list says "permission prompt"
 *            for an unknown cause: the agents list says waiting (status), is blocked (state) or gives some other waitingFor;
 *            blocked with no cause named, no running turn and a closing text is a reply (R191), whether that text asks or not
 *            for a reply (ruling R53): an alive session whose last turn ended in text that asks the human something (`askedForReply`),
 *            and which is otherwise idle: the agents list does not say working, nor busy (a turn that is running has text rows in it, and
 *            only a turn that has ended asks for a reply)
 *   working: the agents list says working (state), or an alive session is busy there (the registry's status only when the
 *            agents list has none)
 *   stale:   alive but idle, and last updated more than staleAfterMs ago
 * The agents list is the authority for a background session, so its `state` counts whether or not the process is still alive:
 * the process of a `claude --bg` worker that is working or blocked may have exited, and the list goes on saying so.
 */
export function deriveStatus(input: DeriveInput): Derived {
  if (isDone(input)) return { state: 'done', waitingFor: null };
  // An AskUserQuestion call raises a permission request of its own, so when both are there the question is what is being waited for.
  if (input.alive && input.pendingQuestion) return waiting('question');
  if (input.pendingDecision) return waiting('permission');
  if (agentsSayBlocked({ state: input.agentsState, status: input.agentsStatus, waitingFor: input.waitingFor })) {
    if (/permission/i.test(input.waitingFor ?? '')) return waiting('permission');
    return waiting(input.alive && (input.askedForReply || input.closedWithText === true) && !input.waitingFor && !isBusy(input) ? 'reply' : null);
  }
  const busy = isBusy(input);
  if (input.alive && input.askedForReply && !busy) return waiting('reply');
  if (busy) return { state: 'working', waitingFor: null };
  if (isStaleAged(input)) return { state: 'stale', waitingFor: null };
  return { state: 'idle', waitingFor: null };
}

/** The state alone, for a caller that has no use for what a waiting session waits for. */
export function deriveState(input: DeriveInput): SessionState {
  return deriveStatus(input).state;
}
