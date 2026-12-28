import type { ActivityEvent, LearnRun, Lesson, Observation, DecisionRequest, Dispatch, DispatchRun, InboxItem, GlossaryEntry, GlossaryProposal, GlossarySelection, GlossaryRender, KbNote, LedgerRow, SessionSummary, SubagentSummary, TokenUsage, TranscriptPage, TranscriptRow } from '@taskmaster/shared'

// Fixtures are whole SessionSummary / SubagentSummary literals, so that a field added to the shared types stops these from compiling.

/** 2026-10-22 12:00:00 UTC, the "now" of the tests that show a time. */
export const NOW = Date.UTC(2026, 9, 22, 12, 0, 0)

export function tokens(over: Partial<TokenUsage> = {}): TokenUsage {
  return { context: 132_400, windowSize: 1_000_000, windowSource: 'model', ...over }
}

export function subagent(over: Partial<SubagentSummary> = {}): SubagentSummary {
  return {
    toolUseId: 'toolu_01',
    agentId: 'a0b1c2',
    type: 'general-purpose',
    description: 'Implement Task 1: repo scaffold',
    model: 'claude-sonnet-5-5',
    effort: 'max',
    tokens: tokens({ context: 98_000 }),
    status: 'done',
    activity: null,
    startedAt: NOW - 90_000,
    finishedAt: NOW - 65_000,
    transcriptPath: null,
    transcriptBytes: null,
    ...over,
  }
}

export function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: 's1',
    pid: 4101,
    alive: true,
    agentsId: null,
    name: 'storefront-server-e7',
    title: null,
    cwd: '/Users/meet/workspace/Backend/storefront-server',
    repo: 'Backend/storefront-server',
    kind: 'interactive',
    state: 'idle',
    staleAged: false,
    startedAt: NOW - 3_600_000,
    updatedAt: NOW - 180_000,
    activity: 'Running Bash: npm test',
    model: 'claude-fable-5-1',
    effort: 'xhigh',
    tokens: tokens(),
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
  }
}

/** One transcript row, an assistant text row unless a test says otherwise. */
export function row(over: Partial<TranscriptRow> = {}): TranscriptRow {
  return { at: NOW - 60_000, role: 'assistant', text: 'Looking at the retry task.', uuid: 'u1', ...over }
}

/** The tool_use row of the call `id`. */
export function toolCall(id: string, over: Partial<TranscriptRow> = {}): TranscriptRow {
  return row({
    role: 'tool',
    text: '{\n  "command": "npm test"\n}',
    tool: { name: 'Bash', summary: 'Run the tests', id },
    uuid: `call-${id}`,
    ...over,
  })
}

/** The tool_result row that answers the call `id`. */
export function toolResult(id: string, over: Partial<TranscriptRow> = {}): TranscriptRow {
  return row({
    role: 'tool',
    text: 'all 12 passed',
    result: { forToolUseId: id, summary: 'all 12 passed', isError: false },
    uuid: `result-${id}`,
    ...over,
  })
}

/** `count` assistant rows from different lines, "<name> 1" to "<name> <count>", oldest first. */
export function rowsOf(name: string, count: number): TranscriptRow[] {
  return Array.from({ length: count }, (_, index) => row({ uuid: `${name}-${index + 1}`, text: `${name} ${index + 1}`, at: NOW - 3_600_000 + index * 1_000 }))
}

export function page(rows: TranscriptRow[], nextBefore: number | null = null): TranscriptPage {
  return { rows, nextBefore }
}

/**
 * One line of the activity feed, a tool call of session `s1`. Like the server's, its `ledgerId` is its `id` (the feed is a projection of
 * ledger rows), so a test that gives another `id` gets the same `ledgerId`; one that wants none says `ledgerId: null`.
 */
export function activityEvent(over: Partial<ActivityEvent> = {}): ActivityEvent {
  const id = over.id ?? 'e1'
  return {
    id,
    at: NOW - 60_000,
    sessionId: 's1',
    repo: 'Backend/storefront-server',
    kind: 'tool',
    summary: 'Running Bash: npm test',
    ledgerId: id,
    ...over,
  }
}

/** The ledger row behind an activity line: the PreToolUse hook of a Bash call. */
export function ledgerRow(over: Partial<LedgerRow> = {}): LedgerRow {
  return {
    v: 1,
    id: 'e1',
    at: NOW - 60_000,
    event: 'hook.PreToolUse',
    sessionId: 's1',
    repo: 'Backend/storefront-server',
    agentId: null,
    agentType: null,
    cliVersion: '2.1.308',
    payload: { tool_name: 'Bash', tool_input: { command: 'npm test' } },
    ...over,
  }
}

/** A whole glossary entry: the club-together fixture of the server's tests unless said otherwise. */
export function glossaryEntry(over: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    slug: 'club-together', kind: 'term', term: 'club-together', aliases: ['club together', 'clubbing'], names: [],
    meaning: 'Merge small tasks into one request.', not: 'a git merge',
    examples: [{ say: 'club these three', infer: 'merge the three tasks into one request' }], detail: null,
    scope: ['workspace'], priority: 0, related: [], sources: [], status: 'active', createdAt: 1000, updatedAt: 1000, updatedBy: 'fixture',
    ...over,
  }
}

export function glossaryProposal(over: Partial<GlossaryProposal> = {}): GlossaryProposal {
  const { status: _status, ...entry } = glossaryEntry({ slug: 'replica', term: 'replica', aliases: [], not: null, examples: [], meaning: 'One parallel copy of a worker.' })
  return {
    ...entry, status: 'proposed', file: 'replica-01JZ0000000000000000000000',
    proposedBy: { sessionId: 's1', repo: 'Backend/pipelines', agentType: 'general-purpose', model: null },
    proposedAt: NOW, evidence: 'Meet said: spin up two replicas.',
    ...over,
  }
}

export function glossaryRender(over: Partial<GlossaryRender> = {}): GlossaryRender {
  return { repo: '.', block: '# Meet\'s vocabulary', bytes: 1200, included: [], omitted: [], overCap: false, ...over }
}

/** A knowledge note with a why, confirmed at NOW, unless said otherwise. */
export function kbNote(over: Partial<KbNote> = {}): KbNote {
  return {
    id: '01JZ0000000000000000000KB1', title: 'Pipelines retry on 429', kind: 'gotcha', when: { repos: ['Backend/pipelines'], moment: null },
    body: 'The hydrate step retries on 429 with no cap.', why: 'It once looped for an hour.', verify: null, tags: ['retry'], status: 'active',
    createdBy: { sessionId: 's1', repo: 'Backend/pipelines', agentType: 'general-purpose', model: 'claude-opus-4-7' },
    createdAt: NOW - 70 * 86_400_000, updatedAt: NOW - 70 * 86_400_000, lastConfirmedAt: NOW, confirmations: [],
    history: [{ at: NOW - 70 * 86_400_000, by: 'board', change: 'created' }],
    ...over,
  }
}

export function decisionRequest(over: Partial<DecisionRequest> = {}): DecisionRequest {
  return {
    id: 'd1', kind: 'permission', sessionId: 's1', agentId: null, agentType: null, repo: 'Backend/storefront-server',
    sessionName: 'storefront-server-e7', toolName: 'Bash', toolUseId: 'toolu_1', input: { command: 'npm test' },
    askedAt: NOW - 60_000, expiresAt: NOW + 540_000, ...over,
  }
}

export function inboxItem(over: Partial<InboxItem> = {}): InboxItem {
  return {
    id: 'd1', kind: 'permission', at: NOW - 60_000, sessionId: 's1', agentId: null, agentType: null,
    repo: 'Backend/storefront-server', name: 'storefront-server-e7', model: 'claude-fable-5-1', branch: 'main',
    decision: decisionRequest(), turn: null, outcome: null, ask: null, proposal: null, dispatchId: null, askText: null, ...over,
  }
}

export function glossarySelection(over: Partial<GlossarySelection> = {}): GlossarySelection {
  return {
    id: 'sel1', at: NOW - 60_000, sessionId: 's1', agentId: null, repo: 'Backend/storefront-server', promptSha256: 'abc',
    source: 'jev', picked: ['club-together'], scores: { 'club-together': 0.9, replica: 0.3, stage: 0.1, queue: 0.4 },
    ms: 412, inputTokens: 1830, missed: [], threshold: 0.4, nearMiss: 0.25, ...over,
  }
}

export function dispatchRun(over: Partial<DispatchRun> = {}): DispatchRun {
  return { n: 1, engine: 'claude', startedAt: NOW, endedAt: null, sessionId: 's1', agentsId: 'aaaa1111', chatId: null, pid: null, logFile: null, outcome: null, reason: null, ...over }
}

export function dispatch(over: Partial<Dispatch> = {}): Dispatch {
  return {
    id: 'dsp1', title: 'Fix the retry', repo: 'Backend/x', repoDir: '/w/Backend/x', cwd: null, worktree: null, branch: null, extraRepos: [], extraPrefix: '', branchMade: [], worktreesReused: [], ticket: null, resumedFrom: null, drift: [], brief: 'do it', route: 'auto',
    model: null, effort: null, permissionMode: 'acceptEdits', useWorktree: true, status: 'running', runs: [dispatchRun()], queue: [], fellBack: false,
    error: null, notified: [], createdAt: NOW - 60_000, updatedAt: NOW - 60_000, ...over,
  }
}

export function observation(over: Partial<Observation> = {}): Observation {
  return { at: NOW, sessionId: 's1', repo: 'Backend/pipelines', source: 'prompt', ref: 'row-1', quote: 'stop adding a trailing summary', standing: false, contradicts: false, ...over }
}

export function lesson(over: Partial<Lesson> = {}): Lesson {
  return {
    id: 'l1', text: 'No trailing summary after a change.', kind: 'rule', status: 'watching', slug: null, proposal: null, proposedAt: null,
    createdAt: NOW, updatedAt: NOW, observations: [observation()], ...over,
  }
}

export function learnRun(over: Partial<LearnRun> = {}): LearnRun {
  return { at: NOW, ok: true, reason: null, candidates: 12, observed: 5, proposed: 1, inputTokens: 42_000, outputTokens: 1_500, costUsd: 0.12, ms: 9_000, ...over }
}
