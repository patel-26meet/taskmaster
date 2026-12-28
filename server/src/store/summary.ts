import type { SessionState, SessionSummary, SubagentSummary, TokenUsage, TurnFacts, WaitingFor } from '@taskmaster/shared';
import type { Config } from '../config';
import { repoFromCwd } from '../config';
import type { AgentsEntry } from '../sources/agents';
import type { JobInfo } from '../sources/jobs';
import type { RegistryEntry } from '../sources/registry';
import type { StatuslineReading } from '../sources/statusline';
import type { SubagentMeta } from '../sources/subagents';
import { mergeSubagents } from '../sources/subagents';
import type { TranscriptFacts, TranscriptTailer } from '../sources/transcript';
import { clip, isRecord, numberOrNull, numberOrZero, textOrEmpty, textOrNull } from '../util/values';
import { ASK_LINE_MAX, askLineOf } from './ask';
import type { DeriveInput } from './derive';
import { deriveStatus, isStaleAged, isTerminalAgentsState } from './derive';
import type { PendingRequest, RecentCall } from './requests';

// Everything the store knows about one session is kept in a SessionEntry as separate pieces: what each source said (the
// agents list, the registry, the jobs), what the transcript yielded (facts), and what hook events reported (HookState).
// `buildSummary` is the one place that puts them together, so the precedence rules between them live here and nowhere else.

/** The end reason the store gives a session it can no longer find anywhere. Never replaces a real reason. */
export const PROCESS_GONE = 'process gone';

const DAY_MS = 86_400_000;

/** What SessionStart, UserPromptSubmit, PreToolUse and the other state-bearing hook events have told the store. */
export interface HookState {
  ended: boolean;                          // a SessionEnd was seen, or the session was found gone (endReason PROCESS_GONE)
  endedAt: number | null;
  endReason: string | null;
  requests: Map<string, PendingRequest>;   // the permission prompts nothing has answered yet, oldest first (hooks.ts says how they are kept, requests.ts which call each is about)
  calls: RecentCall[];                     // the last calls a PreToolUse announced, oldest first (requests.ts says how many)
  lastStopAt: number | null;
  lastPromptAt: number | null;             // when the last UserPromptSubmit of the person was received (not one the harness wrote, ruling R59)
  runningLine: string | null;              // the session's current line from hooks, e.g. "Running Bash: List files"
  lastHookAt: number | null;
  transcriptPath: string | null;           // the first transcript_path a hook event carried
  subagents: Map<string, SubagentSummary>; // by agent_id; toolUseId is "hook:<agent_id>"
  pendingStarts: Map<string, number>;      // by agent_id: when a SubagentStart that told no type was received, for an agent nothing shows yet (ruling R57; hooks.ts says more)
}

/** The tailer and facts of one subagent's own transcript (Amendment 1). */
export interface SubagentTail {
  tailer: TranscriptTailer;
  facts: TranscriptFacts | null;
}

export interface SessionEntry {
  sessionId: string;
  agents: AgentsEntry | null;
  registry: RegistryEntry | null;
  tailer: TranscriptTailer | null;
  tailerPath: string | null;               // the file `tailer` reads: a different path means a different transcript
  facts: TranscriptFacts | null;
  subagentMeta: SubagentMeta[];            // agent-<id>.meta.json files found next to the transcript
  subagentTails: Map<string, SubagentTail>; // by subagent transcript path
  job: JobInfo | null;
  hook: HookState;
  hookCwd: string;                         // the cwd of the first hook payload that had one
  firstSeenAt: number;
  present: boolean;                        // set by the store: in a source right now, or a hook event within 15 s
  agentsEnd: { at: number; reason: string } | null; // the agents list said done/failed/stopped, remembered if the entry vanishes
  seenUnfinished: boolean;                 // the agents list itself reported this session as not finished at some poll of this run (sticky)
  seenBlocked: boolean;                    // a list that came back showed this session blocked (a dialog open) at some poll of this run (sticky): ruling R58 holds for it
  knownPath: string | null;                // a transcript path found by searching the projects directory (or saved earlier)
  saved: SessionSummary | null;            // the summary loaded at boot: stands in for the facts until the transcript is read
  emittedSpawns: Set<string>;              // Agent tool_use ids already announced
  emittedPrompts: Set<string>;             // prompt keys already announced
  lastEmitted: string | null;              // stable JSON of the summary last emitted (or loaded)
  summary: SessionSummary;
}

/** JSON with object keys sorted, so two summaries with the same content compare equal whatever order they were built in. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    isRecord(item) ? Object.fromEntries(Object.entries(item).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item,
  );
}

export function newHookState(): HookState {
  return {
    ended: false,
    endedAt: null,
    endReason: null,
    requests: new Map(),
    calls: [],
    lastStopAt: null,
    lastPromptAt: null,
    runningLine: null,
    lastHookAt: null,
    transcriptPath: null,
    subagents: new Map(),
    pendingStarts: new Map(),
  };
}

/** The line of the permission request asked last that has one: what the session is waiting for. Null when none is pending, or none has a line. */
export function pendingLine(hook: HookState): string | null {
  let line: string | null = null;
  for (const request of hook.requests.values()) line = request.line ?? line;
  return line;
}

/** A summary with nothing known: the starting point `buildSummary` keeps what it knew from, and what a bad saved file falls back to. */
export function blankSummary(sessionId: string): SessionSummary {
  return {
    sessionId,
    pid: null,
    alive: false,
    agentsId: null,
    name: '',
    title: null,
    cwd: '',
    repo: '',
    kind: 'interactive',
    state: 'idle',
    staleAged: false,
    startedAt: 0,
    updatedAt: 0,
    activity: '',
    model: null,
    effort: null,
    tokens: { context: 0, windowSize: null, windowSource: 'default' },
    subagents: [],
    pendingDecision: false,
    waitingFor: null,
    lastApiError: null,
    askLine: null,
    ticket: null,
    transcriptPath: null,
    transcriptBytes: 0,
    endedAt: null,
    endReason: null,
    job: null,
  };
}

export function newEntry(sessionId: string, firstSeenAt: number): SessionEntry {
  return {
    sessionId,
    agents: null,
    registry: null,
    tailer: null,
    tailerPath: null,
    facts: null,
    subagentMeta: [],
    subagentTails: new Map(),
    job: null,
    hook: newHookState(),
    hookCwd: '',
    firstSeenAt,
    present: true,
    agentsEnd: null,
    seenUnfinished: false,
    seenBlocked: false,
    knownPath: null,
    saved: null,
    emittedSpawns: new Set(),
    emittedPrompts: new Set(),
    lastEmitted: null,
    summary: blankSummary(sessionId),
  };
}

/**
 * An entry for a summary loaded at boot. It counts as present until the first refreshSessions decides, so nothing is turned
 * done before the sources have been looked at. A summary that was already done keeps its reason and time: a reason that is
 * an agents list state goes back to being an agents end, any other (a SessionEnd reason, or "process gone") is a hook end.
 */
export function restoredEntry(summary: SessionSummary): SessionEntry {
  const entry = newEntry(summary.sessionId, summary.startedAt);
  entry.summary = summary;
  entry.saved = summary;
  entry.knownPath = summary.transcriptPath;
  entry.lastEmitted = stableJson(summary);
  if (summary.state === 'done') {
    const at = summary.endedAt ?? summary.updatedAt;
    const reason = summary.endReason ?? PROCESS_GONE;
    if (isTerminalAgentsState(reason)) {
      entry.agentsEnd = { at, reason };
    } else {
      entry.hook.ended = true;
      entry.hook.endedAt = at;
      entry.hook.endReason = reason;
    }
  }
  return entry;
}

// Claude Code can write a model id with its release date ("claude-haiku-4-5-20251001"); the config lists the undated id.
const DATE_SUFFIX = /-\d{8}$/;

/** The size configured for exactly this id, or null. `default` is the fallback entry, never a model's own. */
function configuredWindow(config: Config, id: string): number | null {
  if (id === 'default' || !Object.hasOwn(config.contextWindow, id)) return null;
  const size = config.contextWindow[id];
  return Number.isFinite(size) && size > 0 ? size : null;
}

/**
 * The window a model is measured against, and where the size came from: the entry for the exact id, else the entry for the id
 * with a trailing -YYYYMMDD removed (so claude-haiku-4-5-20251001 uses claude-haiku-4-5), else the default. `windowSource` is
 * 'model' for either of the first two and 'default' otherwise. The model id itself is never rewritten: it is shown as written.
 * Sessions and subagents both measure their context through this.
 */
export function windowFor(config: Config, model: string | null): Pick<TokenUsage, 'windowSize' | 'windowSource'> {
  if (model !== null) {
    const size = configuredWindow(config, model) ?? configuredWindow(config, model.replace(DATE_SUFFIX, ''));
    if (size !== null) return { windowSize: size, windowSource: 'model' };
  }
  return { windowSize: config.contextWindow.default, windowSource: 'default' };
}

/**
 * The window a session is measured against: the size its statusline reported last, when it reported one (Claude Code gives its statusLine
 * command the exact window the session runs with, ruling R54), else the config's (`windowFor`). A subagent has no statusline of its own:
 * subagents are measured by `windowFor` alone.
 */
function sessionWindow(reading: StatuslineReading | undefined, config: Config, model: string | null): Pick<TokenUsage, 'windowSize' | 'windowSource'> {
  if (reading !== undefined && reading.windowSize !== null) return { windowSize: reading.windowSize, windowSource: 'statusline' };
  return windowFor(config, model);
}

/**
 * The subagents that the sources other than the hooks list: the ones the parent transcript lists (their transcript path and agent id filled in from
 * the meta files) or, until the transcript has been read in this run, the ones in the summary saved by an earlier run.
 */
function listedSubagents(entry: SessionEntry): SubagentSummary[] {
  return entry.facts !== null ? mergeSubagents(entry.facts.subagents, entry.subagentMeta) : (entry.saved?.subagents ?? []);
}

/**
 * Whether a source other than the hooks lists the agent with this id: an Agent call of the parent transcript (its result row, or its meta file, says which
 * agent it went to), or, until the transcript has been read in this run, the summary saved by an earlier run. A SubagentStop for an agent that this does
 * not know, and that no hook event has made a subagent of, makes none (ruling R57).
 */
export function knowsSubagent(entry: SessionEntry, agentId: string): boolean {
  return listedSubagents(entry).some((subagent) => subagent.agentId === agentId);
}

/**
 * A subagent that nothing but a SubagentStop made, as earlier versions kept them (ruling R57): its toolUseId is `hook:<id>`, its type is `unknown`, it
 * began and ended in the same instant (the Stop was the first and last thing heard of it), and its transcript is not on disk (none is named, or the file is
 * not there). Claude Code ends short agents of its own like that, and none of those in the ledger of the machine this was written on had a transcript.
 */
export function isPhantom(subagent: SubagentSummary, exists: (path: string) => boolean): boolean {
  return (
    subagent.toolUseId.startsWith('hook:') &&
    subagent.type === 'unknown' &&
    subagent.startedAt === subagent.finishedAt &&
    (subagent.transcriptPath === null || !exists(subagent.transcriptPath))
  );
}

/**
 * The subagents of a session before their own transcripts are looked at: the ones the parent transcript lists (their
 * transcript path and agent id filled in from the meta files), with the hook state of each laid over it, then the
 * hook-only ones. Every subagent that goes out is a new object: `mergeSubagents` hands unmatched summaries back by
 * reference from the facts, which must never be written onto.
 */
export function mergedSubagents(entry: SessionEntry): SubagentSummary[] {
  const base = listedSubagents(entry);
  const fromHooks = entry.hook.subagents;
  if (fromHooks.size === 0) return base;
  const matched = new Set<string>();
  const merged = base.map((subagent) => {
    const agentId = subagent.agentId;
    const hooked = agentId === null ? undefined : fromHooks.get(agentId);
    if (agentId === null || hooked === undefined) return subagent;
    matched.add(agentId);
    // Hook events are fresher than a transcript that calls a background subagent "done" the moment it is launched.
    return {
      ...subagent,
      status: hooked.status,
      finishedAt: hooked.finishedAt,
      transcriptPath: hooked.transcriptPath ?? subagent.transcriptPath,
      activity: hooked.activity ?? subagent.activity,
    };
  });
  for (const [agentId, hooked] of fromHooks) {
    if (!matched.has(agentId)) merged.push({ ...hooked });
  }
  return merged;
}

/**
 * Model, effort, tokens and activity from the subagent's own transcript, over what the parent transcript and hooks gave, and how much of
 * that transcript has been read (null while nothing has been looked at: the subagent has no transcript of its own, or no one has read it).
 */
function withOwnTranscript(subagent: SubagentSummary, entry: SessionEntry, config: Config): SubagentSummary {
  const tail = subagent.transcriptPath === null ? undefined : entry.subagentTails.get(subagent.transcriptPath);
  const transcriptBytes = tail === undefined ? null : tail.tailer.offset;
  const facts = tail?.facts ?? null;
  if (facts === null) return { ...subagent, transcriptBytes };
  return {
    ...subagent,
    transcriptBytes,
    // The exact id from the subagent's last assistant row beats the parent's resolvedModel, which beats the tool_use input.
    model: facts.model ?? subagent.model,
    effort: facts.effort ?? subagent.effort,
    tokens:
      facts.model !== null && facts.contextTokens > 0
        ? { context: facts.contextTokens, ...windowFor(config, facts.model) }
        : subagent.tokens,
    activity: subagent.activity ?? (facts.activity === '' ? null : facts.activity),
  };
}

/**
 * When and why a session that is done ended: a real SessionEnd reason first, then the agents list state, then "process gone".
 * The store records the end (hook.ended, or agentsEnd) before it builds the summary of a session that is done, so the last
 * line is only a total answer for an entry that was never settled; it is not a second way to find out that a session ended.
 */
function endOf(entry: SessionEntry, now: number): { at: number; reason: string } {
  const { hook, agentsEnd } = entry;
  if (hook.ended && hook.endReason !== null && hook.endReason !== PROCESS_GONE) return { at: hook.endedAt ?? now, reason: hook.endReason };
  if (agentsEnd !== null) return agentsEnd;
  return { at: hook.endedAt ?? now, reason: PROCESS_GONE };
}

/** The first of the values that is a positive number. */
function firstPositive(...values: (number | undefined)[]): number | null {
  for (const value of values) {
    if (value !== undefined && value > 0) return value;
  }
  return null;
}

export interface BuildContext {
  config: Config;
  now: number;
  isPidAlive: (pid: number) => boolean;
  /** What the statusline of each session reported last, by session id (the store reads <dataDir>/statusline into it). */
  statusline: ReadonlyMap<string, StatuslineReading>;
}

/**
 * The line that asks, when the transcript's last row is assistant text whose final paragraph asks the human something (store/ask.ts) and no
 * prompt has been submitted since: a UserPromptSubmit tells of one sooner than the transcript shows the row, and the text must be newer than
 * it. Until the transcript has been read in this run, the line that the summary saved by the last run had (it waited for a reply then) stands
 * in, as its model and activity do, unless a prompt of the person has come in this run: a session whose transcript cannot be found waits on.
 */
function pendingAskLine(entry: SessionEntry): string | null {
  const { lastPromptAt } = entry.hook;
  if (entry.facts === null) return lastPromptAt === null && entry.saved?.waitingFor === 'reply' ? entry.saved.askLine : null;
  const closing = unansweredClosing(entry);
  return closing === null ? null : askLineOf(closing.paragraph, closing.line);
}

function unansweredClosing(entry: SessionEntry): { paragraph: string; line: string } | null {
  const closing = entry.facts?.closingText ?? null;
  const { lastPromptAt } = entry.hook;
  return closing === null || (lastPromptAt !== null && closing.at <= lastPromptAt) ? null : closing;
}

/** R191: a session that waits for a reply its text did not ask in words shows the last line of its last paragraph. */
function replyLine(entry: SessionEntry, asked: string | null): string | null {
  if (asked !== null) return asked;
  const line = unansweredClosing(entry)?.line.trim() ?? '';
  return line === '' ? null : clip(line, ASK_LINE_MAX);
}

export interface InboxView { turn: TurnFacts | null; stoppedAt: number | null; closingAt: number; interruptedAt: number }

/** What the inbox needs of a session beyond its summary: the turn since the last prompt and when the main agent last stopped. Not on the board's card. */
export function inboxViewOf(entry: SessionEntry): InboxView {
  return { turn: entry.facts?.turn ?? null, stoppedAt: entry.hook.lastStopAt, closingAt: entry.facts?.closingText?.at ?? 0, interruptedAt: entry.facts?.interruptedAt ?? 0 };
}

/**
 * The summary of a session from everything the store knows about it. Pure: it reads the entry and writes nothing.
 * Precedence, field by field:
 *   cwd, name, kind, startedAt: the agents list, then the registry, then the first hook payload, then what was shown before
 *   model, effort, title, context size, activity, subagents: the transcript facts (the hook line wins for activity); until
 *     the transcript has been read in this run, the summary saved at boot stands in
 *   the window of the context: the one the session's statusline reported, then the config's for the model (`sessionWindow`)
 *   state, waitingFor, staleAged: deriveStatus and isStaleAged over all of them; askLine only while it is a reply that is waited for (the
 *     saved one stands in until the transcript has been read in this run)
 */
export function buildSummary(entry: SessionEntry, ctx: BuildContext): SessionSummary {
  const { agents, registry, facts, job, hook } = entry;
  const { config, now } = ctx;
  const prev = entry.summary;
  const stored = facts === null ? entry.saved : null;

  const registryPid = registry !== null && registry.pid > 0 ? registry.pid : null;
  const currentPid = agents?.pid ?? registryPid;
  const alive = currentPid !== null && ctx.isPidAlive(currentPid);
  const cwd = agents?.cwd || registry?.cwd || entry.hookCwd || prev.cwd;
  const startedAt = firstPositive(agents?.startedAt, registry?.startedAt, prev.startedAt) ?? entry.firstSeenAt;
  // Never earlier than what was shown before: a session that vanished from the registry keeps the time of its last update.
  const updatedAt = Math.max(registry?.updatedAt ?? 0, facts?.lastAt ?? 0, hook.lastHookAt ?? 0, startedAt, prev.updatedAt);

  const model = facts !== null ? facts.model : (stored?.model ?? null);
  const effort = facts !== null ? facts.effort : (stored?.effort ?? null);
  const title = facts !== null ? facts.title : (stored?.title ?? null);
  const context = facts !== null ? facts.contextTokens : (stored?.tokens.context ?? 0);
  // A session that waits for a permission shows what it waits for, whatever else a hook said since.
  const activity = pendingLine(hook) ?? hook.runningLine ?? (facts !== null ? facts.activity : (stored?.activity ?? ''));
  // Until the transcript has been read in this run, what was saved stands in: reading it again from the top comes to the same number.
  const transcriptBytes = entry.tailer?.offset ?? stored?.transcriptBytes ?? 0;

  // An agents entry that vanished leaves its terminal state behind, so the session does not flicker back to idle.
  const agentsState = agents !== null ? agents.state : (entry.agentsEnd?.reason ?? null);
  const askLine = pendingAskLine(entry);
  const lineForReply = replyLine(entry, askLine);
  const derived: DeriveInput = {
    ended: hook.ended,
    present: entry.present,
    agentsStatus: agents?.status ?? null,
    agentsState,
    waitingFor: agents?.waitingFor ?? null,
    registryStatus: registry?.status || null,
    alive,
    updatedAt,
    now,
    staleAfterMs: config.staleAfterDays * DAY_MS,
    staleSkipsWeekends: config.staleSkipsWeekends,
    pendingDecision: hook.requests.size > 0,
    pendingQuestion: facts !== null && facts.pendingQuestion !== null,
    askedForReply: askLine !== null,
    closedWithText: lineForReply !== null,
  };
  const { state, waitingFor } = deriveStatus(derived);
  const end = state === 'done' ? endOf(entry, now) : null;

  return {
    sessionId: entry.sessionId,
    pid: currentPid ?? prev.pid,
    alive,
    agentsId: agents?.id ?? null,
    name: agents?.name || registry?.name || prev.name || entry.sessionId.slice(0, 8),
    title,
    cwd,
    repo: repoFromCwd(cwd, config.workspaceRoot),
    kind: agents?.kind ?? (registry === null ? prev.kind : registry.kind === 'bg' ? 'background' : 'interactive'),
    state,
    staleAged: isStaleAged(derived),
    startedAt,
    updatedAt,
    activity,
    model,
    effort,
    tokens: { context, ...sessionWindow(ctx.statusline.get(entry.sessionId), config, model) },
    subagents: mergedSubagents(entry).map((subagent) => withOwnTranscript(subagent, entry, config)),
    pendingDecision: hook.requests.size > 0,
    waitingFor,
    lastApiError: facts !== null ? facts.lastApiError : (stored?.lastApiError ?? null),
    askLine: waitingFor === 'reply' ? lineForReply : null,
    ticket: null,
    transcriptPath: hook.transcriptPath ?? entry.knownPath,
    transcriptBytes,
    endedAt: end?.at ?? null,
    endReason: end?.reason ?? null,
    job: job === null ? null : { id: job.id, state: job.state, detail: job.detail, result: job.result },
  };
}

// Reading a saved summary back. The files are ours, but they may come from an older version or have been edited by hand,
// so each field is checked and a bad one takes its default instead of failing the whole file.

const STATES: readonly SessionState[] = ['done', 'waiting', 'working', 'stale', 'idle'];
const WAITING_FOR: readonly WaitingFor[] = ['permission', 'question', 'reply'];
const WINDOW_SOURCES: readonly TokenUsage['windowSource'][] = ['statusline', 'model', 'default'];

/** A number of bytes: a whole number of at least 0, or null for anything else (a file from before the field, or one that was edited). */
function bytesOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function restoreTokens(value: unknown): TokenUsage {
  const fields = isRecord(value) ? value : {};
  return {
    context: numberOrZero(fields.context),
    windowSize: numberOrNull(fields.windowSize),
    windowSource: WINDOW_SOURCES.find((source) => source === fields.windowSource) ?? 'default',
  };
}

function restoreSubagent(value: unknown): SubagentSummary | null {
  if (!isRecord(value) || typeof value.toolUseId !== 'string' || value.toolUseId === '') return null;
  return {
    toolUseId: value.toolUseId,
    agentId: textOrNull(value.agentId),
    type: textOrEmpty(value.type),
    description: textOrEmpty(value.description),
    model: textOrNull(value.model),
    effort: textOrNull(value.effort),
    tokens: isRecord(value.tokens) ? restoreTokens(value.tokens) : null,
    status: value.status === 'running' || value.status === 'done' ? value.status : 'unknown',
    activity: textOrNull(value.activity),
    startedAt: numberOrZero(value.startedAt),
    finishedAt: numberOrNull(value.finishedAt),
    transcriptPath: textOrNull(value.transcriptPath),
    transcriptBytes: bytesOrNull(value.transcriptBytes),
  };
}

function restoreApiError(value: unknown): SessionSummary['lastApiError'] {
  return isRecord(value) && typeof value.text === 'string' && value.text !== '' ? { at: numberOrZero(value.at), text: value.text } : null;
}

/** A summary read from parsed JSON, or null when it has no session id. `repo` is recomputed, so a changed workspaceRoot applies. */
export function restoreSummary(data: unknown, workspaceRoot: string): SessionSummary | null {
  if (!isRecord(data) || typeof data.sessionId !== 'string' || data.sessionId === '') return null;
  const { sessionId } = data;
  const cwd = textOrEmpty(data.cwd);
  const job = data.job;
  const waitingFor = WAITING_FOR.find((value) => value === data.waitingFor) ?? null;   // a file from before the field has none
  return {
    sessionId,
    pid: typeof data.pid === 'number' && Number.isInteger(data.pid) && data.pid > 0 ? data.pid : null,
    alive: data.alive === true,
    agentsId: textOrNull(data.agentsId),
    name: textOrEmpty(data.name) || sessionId.slice(0, 8),
    title: textOrNull(data.title),
    cwd,
    repo: repoFromCwd(cwd, workspaceRoot),
    kind: data.kind === 'background' ? 'background' : 'interactive',
    state: STATES.find((state) => state === data.state) ?? 'idle',
    staleAged: data.staleAged === true,
    startedAt: numberOrZero(data.startedAt),
    updatedAt: numberOrZero(data.updatedAt),
    activity: textOrEmpty(data.activity),
    model: textOrNull(data.model),
    effort: textOrNull(data.effort),
    tokens: restoreTokens(data.tokens),
    subagents: Array.isArray(data.subagents) ? data.subagents.flatMap((item: unknown) => restoreSubagent(item) ?? []) : [],
    pendingDecision: data.pendingDecision === true,
    waitingFor,
    lastApiError: restoreApiError(data.lastApiError),
    askLine: waitingFor === 'reply' ? textOrNull(data.askLine) : null,
    ticket: null,
    transcriptPath: textOrNull(data.transcriptPath),
    transcriptBytes: bytesOrNull(data.transcriptBytes) ?? 0,
    endedAt: numberOrNull(data.endedAt),
    endReason: textOrNull(data.endReason),
    job:
      isRecord(job) && typeof job.id === 'string'
        ? { id: job.id, state: textOrEmpty(job.state), detail: textOrEmpty(job.detail), result: textOrNull(job.result) }
        : null,
  };
}
