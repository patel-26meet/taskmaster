export type SessionState = 'done' | 'waiting' | 'working' | 'stale' | 'idle';   // listed in precedence order
// What a waiting session waits for: a permission decision, an answer to an AskUserQuestion or ExitPlanMode call, or a reply to a question the
// assistant asked in prose (a heuristic on the last text it wrote, store/ask.ts; Plan 3 replaces it with structured decisions).
export type WaitingFor = 'permission' | 'question' | 'reply';
export interface TokenUsage {
  context: number;                       // tokens in context after the last assistant turn (input + cache_creation + cache_read)
  // For a session: the context_window.context_window_size its statusline reported last (ruling R54), when it reported one. Otherwise, and
  // for every subagent: config.contextWindow[model] ?? config.contextWindow[model without a trailing -YYYYMMDD] ?? config.contextWindow.default
  windowSize: number | null;
  // 'statusline' when the size is the one the statusline reported, 'model' when the config map has an entry for the model id (as written,
  // or without a trailing -YYYYMMDD), else 'default'
  windowSource: 'statusline' | 'model' | 'default';
}
export interface SubagentSummary {
  toolUseId: string; agentId: string | null; type: string; description: string;
  // The exact model id (never an alias). Precedence: the subagent transcript's last assistant `message.model`, then the
  // parent transcript's `toolUseResult.resolvedModel`, then the Agent tool_use `input.model`, else null.
  model: string | null;
  effort: string | null;     // from the subagent's own transcript (top-level `effort` ?? `perTurnEffort` of its last assistant row)
  tokens: TokenUsage | null; // from the subagent's own transcript; null until it has an assistant row with usage
  status: 'running' | 'done' | 'unknown';
  activity: string | null;   // the subagent's own current line from hook events ("Running Bash: ..."), null when none
  startedAt: number; finishedAt: number | null; transcriptPath: string | null;
  // How many bytes of the subagent's own transcript the server has read (up to the end of its last complete line): it changes with each row
  // the subagent writes, and with nothing else, so a page that shows the transcript reads it again when this changes. null when the
  // server has no transcript of its own for the subagent to read.
  transcriptBytes: number | null;
}
export interface SessionSummary {
  sessionId: string; pid: number | null; alive: boolean;
  agentsId: string | null;   // the `id` from `claude agents --json` (present for background sessions); what `claude stop|rm|attach <id>` take
  name: string; title: string | null; cwd: string; repo: string;
  kind: 'interactive' | 'background'; state: SessionState;        // registry 'bg' is normalised to 'background'
  // The process is alive, its turn is not running and nothing has updated the session for staleAfterDays, whatever `state` says: the state is `stale`
  // when the session waits for nothing, and a session parked on a question (waiting) that long is as old. The board shows the line to stop it when true.
  staleAged: boolean;
  startedAt: number; updatedAt: number; activity: string;
  model: string | null; effort: string | null;
  tokens: TokenUsage;
  subagents: SubagentSummary[]; pendingDecision: boolean;
  waitingFor: WaitingFor | null;   // what the session waits for while `state` is waiting; null when it is not waiting or the cause is not known
  lastApiError: { at: number; text: string } | null;   // the newest API error row of the transcript ("You've hit your session limit ..."), null when there is none
  askLine: string | null;          // only when waitingFor is 'reply': the last non-empty line of the paragraph that asks, at most 160 characters (the last a "…" when it was cut)
  ticket: string | null;           // the AS ticket the session works on: its dispatch's, else the one its branch names
  transcriptPath: string | null;
  // How many bytes of the transcript the server has read (up to the end of its last complete line), 0 before it has read any: it changes
  // with each row the session writes, and with nothing else, so a page that shows the transcript reads it again when this changes.
  transcriptBytes: number;
  endedAt: number | null; endReason: string | null;     // set when state is done
  job: { id: string; state: string; detail: string; result: string | null } | null;
}
export interface ActivityEvent {
  id: string; at: number; sessionId: string; repo: string;
  kind: 'prompt' | 'tool' | 'permission' | 'subagent.start' | 'subagent.stop' | 'stop' | 'notification' | 'session.start' | 'session.end' | 'glossary' | 'kb' | 'notify';
  summary: string; ledgerId: string | null;      // null for events projected from transcripts before the ledger existed
}
export interface HookEnvelope { event: string; receivedAt: number; payload: Record<string, unknown>; }
// One line of data/ledger/YYYY-MM-DD.jsonl. `event` is `hook.<Name>` for a hook, else `spawn`, `prompt`, ... `payload` is the event's
// own data in full, except for a top-level field over 32 KB: a string or an array is replaced by { truncated: true, bytes, sha256 },
// an object keeps its small members and has its large ones replaced that way (the whole object only if that is not enough). A `prompt`
// row whose `text` was cut also has `preview`, the text on one line cut to 120 characters (the last of them a "…").
// The lines the server cuts to a cap (an activity line, an ask line, a summary, a text of 20 KB) end with "…" when they were cut.
export interface LedgerRow {
  v: 1; id: string; at: number;      // id is a ULID set when the row is appended; at is ms since epoch, the time of the event the row records (the time of writing for a hook)
  event: string;
  sessionId: string | null; repo: string | null; agentId: string | null; agentType: string | null;
  cliVersion: string | null;
  payload: Record<string, unknown>;
}
// One row of a transcript as the API serves it (GET /api/sessions/:id/transcript and the subagent transcript): a transcript line
// reduced to what a reader needs. A line can give zero rows (attachments, titles, thinking...) or several (one per content block).
export interface TranscriptRow {
  at: number;                                   // ms; 0 when the row has no timestamp
  role: 'user' | 'assistant' | 'tool' | 'meta';
  text: string;                                 // prompt / assistant text / tool input as pretty JSON (capped 20 KB) / result text (capped 20 KB, a "…" at the end when cut) / system message
  tool?: { name: string; summary: string; id: string };                      // role 'tool': a tool_use block
  result?: { forToolUseId: string; summary: string; isError: boolean };     // role 'tool': a tool_result block
  uuid: string | null;                          // the uuid of the transcript line the row came from (rows of one line share it)
}
// One page of a transcript, oldest row first. `nextBefore` is the byte offset to pass as `before` to get the page of rows that precede
// these; null when this page starts at the beginning of the file.
export interface TranscriptPage { rows: TranscriptRow[]; nextBefore: number | null; }

// The glossary: Meet's terms and rules, one file per entry under data/glossary. A scope is '*', 'workspace', or a repo path relative
// to the workspace root, matched by prefix.
export type GlossaryKind = 'term' | 'rule';
export type GlossaryScope = '*' | 'workspace' | string;
export interface GlossaryName { repo: string; name: string; }
export interface GlossaryExample { say: string; infer: string; }
export interface GlossaryEntry {
  slug: string; kind: GlossaryKind; term: string;
  aliases: string[]; names: GlossaryName[];
  meaning: string; not: string | null; examples: GlossaryExample[]; detail: string | null;
  scope: GlossaryScope[]; priority: number; related: string[]; sources: string[];
  status: 'active' | 'retired'; createdAt: number; updatedAt: number; updatedBy: string;
}
export interface GlossaryProposal extends Omit<GlossaryEntry, 'status'> {
  status: 'proposed'; file: string;                       // file: the basename under data/glossary/proposals
  proposedBy: { sessionId: string | null; repo: string | null; agentType: string | null; model: string | null };
  proposedAt: number; evidence: string | null;
  lesson?: string;                                        // the learner's lesson this proposal came from
}
export type DecisionKind = 'permission' | 'question' | 'plan';
export interface DecisionRequest {
  id: string; kind: DecisionKind; sessionId: string; agentId: string | null; agentType: string | null;
  repo: string | null; sessionName: string | null; toolName: string; toolUseId: string | null;
  input: unknown; askedAt: number; expiresAt: number;
}
export type DecisionAnswer =
  | { kind: 'permission'; behavior: 'allow' }
  | { kind: 'permission'; behavior: 'deny'; message: string }
  | { kind: 'question'; answers: Record<string, string> }
  | { kind: 'plan'; approve: true }
  | { kind: 'plan'; approve: false; feedback: string };
export type AnsweredBy = 'inbox' | 'terminal' | 'timeout' | 'released';
export type WaitResult = { status: 'answered'; answer: DecisionAnswer } | { status: 'pending' } | { status: 'gone'; by: AnsweredBy };
export interface AwayState { on: boolean; changedAt: number | null; by: 'board' | 'slack' | null }
export type InboxKind = DecisionKind | 'asks' | 'finished' | 'proposal' | 'gate';
export type FinishedOutcome = 'done' | 'failures' | 'badly';
export interface TurnFacts {
  startedAt: number; endedAt: number | null; toolCalls: number; filesEdited: string[];
  commits: { sha: string | null; message: string }[]; pushed: boolean; failedCommand: string | null; lastMessage: string | null; lastText: string | null;
}
export interface InboxItem {
  id: string;
  kind: InboxKind; at: number; sessionId: string | null; agentId: string | null; agentType: string | null;
  repo: string | null; name: string | null; model: string | null; branch: string | null;
  decision: DecisionRequest | null; turn: TurnFacts | null; outcome: FinishedOutcome | null;
  ask: string | null; proposal: GlossaryProposal | null;
  dispatchId: string | null; askText: string | null;
  autopilot?: AutopilotRun | null;
}
export interface GlossarySelection {
  id: string; at: number; sessionId: string; agentId: string | null; repo: string | null; promptSha256: string;
  source: 'jev' | 'literal' | 'fallback' | 'skipped'; picked: string[]; scores: Record<string, number>;
  ms: number; inputTokens: number | null; missed: string[]; threshold: number; nearMiss: number; delivered?: boolean;
}
export interface GlossaryRender { repo: string; block: string; bytes: number; included: string[]; omitted: string[]; overCap: boolean; }
export interface BlockCost {
  repo: string; before: number; after: number; cap: number; fits: boolean; inBlock: boolean; pushedOut: string[];
  alreadyCut: number;         // terms the block already cuts before this proposal
}
export interface RuleSize { slug: string; chars: number; }
export interface GlossaryMatch { slug: string; term: string; word: string; start: number; end: number; infer: string; }   // "try a sentence"
// The knowledge base: notes that sessions and Meet write for later sessions, one file per note under data/kb.
export type KbFlag = 'noise' | 'quiet' | 'used';
export interface KbScore {
  id: string; shown: number; opened: number; confirmed: number; lastOpenedAt: number | null; flags: KbFlag[];
}
export type KbKind = 'gotcha' | 'fact' | 'decision' | 'temp';
export interface KbNote {
  id: string; title: string; kind: KbKind;
  when: { repos: string[]; moment: string | null };
  body: string; why: string | null; verify: string | null; tags: string[];
  status: 'active' | 'retired' | 'promoted';
  createdBy: { sessionId: string | null; repo: string | null; agentType: string | null; model: string | null };
  createdAt: number; updatedAt: number; lastConfirmedAt: number;
  confirmations: { at: number; sessionId: string | null }[];
  history: { at: number; by: string; change: string }[];
}
export interface KbIndexEntry { id: string; title: string; tags: string[]; repos: string[]; kind: KbKind; status: KbNote['status']; lastConfirmedAt: number; }
export interface KbIndex { v: 1; builtAt: number; notes: KbIndexEntry[]; }
export interface KbSearchHit { note: KbNote; score: number; }
export interface MemoryFile { project: string; name: string; path: string; bytes: number; updatedAt: number; }
export type NotificationKind = 'proposal' | 'waiting' | 'backgroundDone' | 'processGone' | 'injectionOverCap' | 'usageLimit' | 'kbWritten' | 'stale' | 'decision' | 'finished' | 'dispatchFallback' | 'dispatchFailed' | 'dispatchBranchDrift' | 'gate';
export const NOTIFICATION_DEFAULTS: Readonly<Record<NotificationKind, boolean>> = {
  proposal: true, waiting: true, backgroundDone: true, processGone: true, injectionOverCap: true, usageLimit: true, kbWritten: false, stale: false, decision: true, finished: true, dispatchFallback: true, dispatchFailed: true, dispatchBranchDrift: true, gate: true,
};

export type DispatchEngine = 'claude' | 'cursor';
export type DispatchRoute = 'auto' | 'claude' | 'cursor';
export type DispatchStatus = 'starting' | 'running' | 'waiting' | 'idle' | 'failed' | 'stopped';
export type FallbackReason = 'usageLimit' | 'earlyFailure';
export const PERMISSION_MODES = ['acceptEdits', 'default', 'plan', 'auto'] as const;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export interface DispatchRun {
  n: number; engine: DispatchEngine; startedAt: number; endedAt: number | null;
  sessionId: string | null; agentsId: string | null;
  chatId: string | null; pid: number | null; logFile: string | null; tmux?: string;
  outcome: 'ok' | 'failed' | 'fellBack' | 'stopped' | null; reason: string | null;
  // seenAt: when a summary was first found for the run; a seen run with no summary has had its session swept.
  logBytes?: number; seenAt?: number | null; turnAt?: number; turnSeenAt?: number; turnBusyAt?: number; turnAssumed?: boolean; turnEndedAt?: number;
}
export interface DispatchReply { id: string; at: number; text: string; engine: DispatchEngine; source: 'reply' | 'inbox' | 'autopilot'; sentAt: number | null; failed?: string; }
export interface ExtraRepo { repo: string; repoDir: string; worktree: string | null; branch: string | null }
export interface RepoGroup { slug: string; name: string; repos: string[] }
export interface RepoSuggestion { repo: string; score: number; why: string[] }
export interface RepoSuggestRequest { title?: string; brief?: string; ticket?: string }
export interface RepoSuggestions { picks: string[]; ranked: RepoSuggestion[] }
export interface Dispatch {
  id: string; title: string | null; repo: string; repoDir: string; cwd: string | null; worktree: string | null; branch: string | null;
  extraRepos: ExtraRepo[];
  extraPrefix: string;
  branchMade: string[];
  worktreesReused: string[];
  ticket: string | null;
  resumedFrom: string | null;
  drift: { repo: string; branch: string | null }[];
  brief: string; route: DispatchRoute; model: string | null; effort: (typeof EFFORTS)[number] | null;
  permissionMode: (typeof PERMISSION_MODES)[number]; useWorktree: boolean;
  status: DispatchStatus; runs: DispatchRun[]; queue: DispatchReply[]; fellBack: boolean; error: string | null; notified: string[];
  createdAt: number; updatedAt: number;
}
export interface DispatchStart {
  title?: string | null; repo: string; brief: string; route: DispatchRoute;
  model?: string | null; effort?: Dispatch['effort']; permissionMode?: Dispatch['permissionMode']; useWorktree?: boolean;
  extraRepos?: string[]; branch?: string; reuseBranch?: boolean; ticket?: string;
}

export type TicketType = 'Epic' | 'Story' | 'Task' | 'Bug' | 'Subtask' | string;
export interface TicketRow {
  key: string; type: TicketType; summary: string; status: string; assignee: string | null; mine: boolean;
  epic: { key: string; summary: string } | null;
  subtasks: { key: string; summary: string; status: string }[];
  // The smallest of 1, 3, 7, 14, 30, 90 days within which the ticket was assigned to Meet (or created); null when older or not his.
  assignedWithinDays?: number | null;
}
export interface TicketList { rows: TicketRow[]; fetchedAt: number | null; error: string | null; scope: 'mine' | 'all' }
export const TICKET_EVENT_KINDS = ['spec', 'pr', 'status', 'subtask', 'evidence', 'gate'] as const;
export const GATE_KINDS = ['ship', 'findings', 'criteria', 'blocked'] as const;
export type GateKind = (typeof GATE_KINDS)[number];
// A gate row: value is the GateKind, file the path the session gave, text what the file held when the gate was opened.
export interface TicketEvent { at: number; kind: (typeof TICKET_EVENT_KINDS)[number]; value: string; sessionId: string | null; cwd: string; file?: string; text?: string }
export interface TicketLinks { dispatches: string[]; sessions: string[]; events: TicketEvent[]; lastRepos: string[]; branch: string | null }
export interface TicketDetail extends TicketRow { description: string; descriptionDoc: unknown; parent: { key: string; type: TicketType } | null; url: string }
export interface TicketView extends TicketDetail { links: TicketLinks; error: string | null }

// Ticket autopilot: one run per ticket, from the Autopilot button to its gates (docs/2026-11-23-ticket-autopilot-plan.md).
export type AutopilotStage = 'building' | 'held' | 'reviewing' | 'yourCall' | 'fixing' | 'needsYou' | 'finished' | 'off';
export type AutopilotCardKind = 'held' | 'yourCall' | 'needsYou' | 'finished';
export interface CriteriaLine { met: boolean; text: string }
export interface AutopilotCard {
  kind: AutopilotCardKind; at: number;
  dispatchId: string;                  // the dispatch an answer is sent to
  reason: string | null;               // needsYou: why; yourCall: why the criteria are missing
  text: string | null;                 // held: the ship file; needsYou: the blocked file or the error; finished: the last message
  criteria: CriteriaLine[] | null;     // yourCall; null when the criteria check did not finish
  findings: string[];                  // yourCall: one per list item of the findings file
  findingsText: string | null;
}
export interface AutopilotRun {
  key: string; summary: string; hold: boolean; released: boolean;
  stage: AutopilotStage; resumeStage: 'building' | 'reviewing' | 'fixing' | null;
  buildDispatchId: string; reviewDispatchId: string | null;
  brief: string; specPath: string | null; branch: string; repos: string[];
  stageAt: number; nudgedAt: number | null; idleSince: number | null;
  reviewHeads: Record<string, string> | null;
  card: AutopilotCard | null;
  startedAt: number; updatedAt: number; endedAt: number | null;
}
export interface AutopilotCheck { name: 'jira' | 'spec' | 'branch' | 'repos' | 'live'; ok: boolean; detail: string }
export interface AutopilotView { run: AutopilotRun | null; brief: string; holdDefault: boolean }
export type AutopilotAnswer =
  | { action: 'release' } | { action: 'sendBack'; note: string } | { action: 'takeOver' }
  | { action: 'fix'; picked: string[] } | { action: 'fixNone' } | { action: 'rerunCriteria' }
  | { action: 'reply'; text: string } | { action: 'takeOff' } | { action: 'dismiss' };

export interface TerminalRow {
  id: string; title: string; repo: string; branch: string | null; ticket: string | null; model: string | null;
  engine: DispatchEngine; dispatchId: string | null; sessionId: string | null;
  state: 'live' | 'ended' | 'vscode'; waitingFor: WaitingFor | null; updatedAt: number; note?: string;
}
export type TermClientMsg = { t: 'in'; d: string } | { t: 'size'; cols: number; rows: number };

// A Markdown file a session wrote or edited (Write/Edit calls of its transcript and its subagents'), newest change first in a list.
export interface SessionFile { path: string; name: string; shown: string; writes: number; lastAt: number; exists: boolean }
export interface SessionFileText { path: string; text: string; mtime: number; truncated: boolean }
