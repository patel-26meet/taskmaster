import type { ActivityEvent, AutopilotAnswer, AutopilotCheck, AutopilotRun, AutopilotView, AwayState, BlockCost, DecisionAnswer, Dispatch, DispatchEngine, DispatchStart, GlossaryEntry, GlossaryMatch, GlossaryProposal, GlossaryRender, GlossarySelection, InboxItem, KbIndexEntry, KbKind, KbNote, KbScore, KbSearchHit, LearnState, LedgerRow, Lesson, MemoryFile, RepoGroup, RepoSuggestions, RepoSuggestRequest, RuleSize, SessionFile, SessionFileText, SessionSummary, TerminalRow, TicketList, TicketView, TranscriptPage, TranscriptRow } from '@taskmaster/shared'

// Every path is relative: the Vite dev server proxies /api to the API server, and a build served from the API's own origin
// needs no change.

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url)
  if (!response.ok) throw Object.assign(new Error(`GET ${url} failed: ${response.status}`), { status: response.status })
  return (await response.json()) as T
}

/** The sessions inside the workspace, or all of them. */
export function fetchSessions(all: boolean): Promise<SessionSummary[]> {
  return getJson(all ? '/api/sessions?all=true' : '/api/sessions')
}

export function fetchSession(id: string): Promise<SessionSummary> {
  return getJson(`/api/sessions/${encodeURIComponent(id)}`)
}

/** The latest page of a transcript, or the page before the byte offset `before` (the `nextBefore` of the page after it). */
export function fetchTranscript(id: string, before?: number): Promise<TranscriptPage> {
  const query = before === undefined ? '' : `?before=${before}`
  return getJson(`/api/sessions/${encodeURIComponent(id)}/transcript${query}`)
}

/** The whole transcript of one subagent. */
export function fetchSubagentTranscript(id: string, agentId: string): Promise<TranscriptPage> {
  return getJson(`/api/sessions/${encodeURIComponent(id)}/subagents/${encodeURIComponent(agentId)}/transcript`)
}

export interface ActivityFilter {
  limit?: number
  repo?: string
  kind?: ActivityEvent['kind']
}

/** The activity feed, newest event first (the server sorts it). */
export function fetchActivity({ limit, repo, kind }: ActivityFilter): Promise<ActivityEvent[]> {
  const params = new URLSearchParams()
  if (limit !== undefined) params.set('limit', String(limit))
  if (repo !== undefined) params.set('repo', repo)
  if (kind !== undefined) params.set('kind', kind)
  const query = params.toString()
  return getJson(query === '' ? '/api/activity' : `/api/activity?${query}`)
}

/** The ledger rows of one session, in the ledger's own order (newest written first). */
export function fetchSessionLedger(sessionId: string, limit: number): Promise<LedgerRow[]> {
  return getJson(`/api/ledger?session=${encodeURIComponent(sessionId)}&limit=${limit}`)
}

const DAY_MS = 86_400_000

/**
 * The full ledger row with this id, or null when the ledger has none. `at` is the time of the row (the time of the event it is the
 * line of): the ledger is asked for the day before it and the day after it, so that it opens the files of those days and not every one.
 */
export async function fetchLedgerRow(id: string, at: number): Promise<LedgerRow | null> {
  const params = new URLSearchParams({ id, since: String(at - DAY_MS), until: String(at + DAY_MS) })
  const rows = await getJson<LedgerRow[]>(`/api/ledger?${params.toString()}`)
  return rows.at(0) ?? null
}

/** What the server says of a failed request: the message of its `{ error }` body, else the status. */
async function failure(method: string, url: string, response: Response): Promise<Error> {
  let message = `${method} ${url} failed: ${response.status}`
  try {
    const body: unknown = await response.json()
    if (isObject(body) && typeof body.error === 'string') message = body.error
  } catch {
    // no JSON body: the status line says it
  }
  return Object.assign(new Error(message), { status: response.status })
}

/** A read of the glossary routes, which say what is wrong with a request in their `{ error }` body. */
async function readJson<T>(url: string): Promise<T> {
  const response = await fetch(url)
  if (!response.ok) throw await failure('GET', url, response)
  return (await response.json()) as T
}

async function sendJson<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method }
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  const response = await fetch(url, init)
  if (!response.ok) throw await failure(method, url, response)
  return response.status === 204 ? (undefined as T) : ((await response.json()) as T)
}

/** The `repo` parameter of the glossary routes: "." is `workspace`, null and "" (a session outside the workspace) are `outside`. */
function repoParam(repo: string | null): string {
  if (repo === null || repo === '') return 'outside'
  return repo === '.' ? 'workspace' : repo
}

export interface GlossaryList {
  entries: GlossaryEntry[]
  invalid: { file: string; error: string }[]
}

/** Every entry, retired ones too (the page hides them), and the files that did not parse. */
export function fetchGlossary(): Promise<GlossaryList> {
  return readJson('/api/glossary?includeRetired=true')
}

export function fetchProposals(): Promise<GlossaryProposal[]> {
  return readJson('/api/glossary/proposals')
}

export function fetchProposalCosts(): Promise<Record<string, BlockCost[]>> {
  return readJson('/api/glossary/proposals/costs')
}

export function fetchRules(repo: string | null): Promise<RuleSize[]> {
  return readJson(`/api/glossary/render/rules?repo=${encodeURIComponent(repoParam(repo))}`)
}

export function fetchRenderAll(): Promise<GlossaryRender[]> {
  return readJson('/api/glossary/render/all')
}

export function fetchRender(repo: string | null): Promise<GlossaryRender> {
  return readJson(`/api/glossary/render?repo=${encodeURIComponent(repoParam(repo))}`)
}

export function fetchSelections(limit = 100): Promise<GlossarySelection[]> {
  return readJson(`/api/glossary/selections?limit=${limit}`)
}

export function postMissed(id: string, slug: string): Promise<void> {
  return sendJson('POST', `/api/glossary/selections/${encodeURIComponent(id)}/missed`, { slug })
}

export function fetchTry(repo: string | null, text: string): Promise<GlossaryMatch[]> {
  return readJson(`/api/glossary/try?repo=${encodeURIComponent(repoParam(repo))}&text=${encodeURIComponent(text)}`)
}

export function putEntry(entry: GlossaryEntry): Promise<GlossaryEntry> {
  return sendJson('PUT', `/api/glossary/${encodeURIComponent(entry.slug)}`, entry)
}

export function retireEntry(slug: string): Promise<GlossaryEntry> {
  return sendJson('DELETE', `/api/glossary/${encodeURIComponent(slug)}`)
}

export function postProposal(proposal: Partial<GlossaryProposal>): Promise<GlossaryProposal> {
  return sendJson('POST', '/api/glossary/proposals', proposal)
}

export function approveProposal(file: string, edits?: Partial<GlossaryEntry>): Promise<GlossaryEntry> {
  return sendJson('POST', `/api/glossary/proposals/${encodeURIComponent(file)}/approve`, edits === undefined ? {} : { edits })
}

export function fetchLearn(): Promise<LearnState> {
  return readJson('/api/learn')
}

export function runLearn(): Promise<{ started: true }> {
  return sendJson('POST', '/api/learn/run')
}

export function rejectLesson(id: string): Promise<Lesson> {
  return sendJson('POST', `/api/learn/lessons/${encodeURIComponent(id)}/reject`)
}

export function restoreLesson(id: string): Promise<Lesson> {
  return sendJson('POST', `/api/learn/lessons/${encodeURIComponent(id)}/restore`)
}

export function mergeLesson(id: string, slug: string, meaning?: string): Promise<GlossaryProposal> {
  return sendJson('POST', `/api/learn/lessons/${encodeURIComponent(id)}/merge`, meaning === undefined || meaning === '' ? { slug } : { slug, meaning })
}

export function rejectProposal(file: string, reason?: string): Promise<void> {
  return sendJson('POST', `/api/glossary/proposals/${encodeURIComponent(file)}/reject`, reason === undefined || reason === '' ? {} : { reason })
}

export interface KbFilter {
  repo?: string
  kind?: KbKind
  status?: KbNote['status']
}

export interface KbList {
  notes: KbNote[]
  invalid: { file: string; error: string }[]
  staleBefore: number
}

export type KbPatch = Partial<Pick<KbNote, 'title' | 'body' | 'why' | 'verify' | 'tags' | 'when' | 'kind'>>

/** The notes (every status unless the filter says one), the files that did not parse, and the time before which a note is stale. */
export function fetchKb(filter: KbFilter = {}): Promise<KbList> {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filter)) if (value !== undefined) params.set(key, value)
  const query = params.toString()
  return readJson(query === '' ? '/api/kb' : `/api/kb?${query}`)
}

/** Per note: in how many sessions it was shown and opened, how often it was confirmed, and its flags. */
export async function fetchKbScorecard(): Promise<KbScore[]> {
  return (await readJson<{ scores: KbScore[] }>('/api/kb/scorecard')).scores
}

export function fetchKbSearch(q: string, repo?: string): Promise<KbSearchHit[]> {
  const params = new URLSearchParams({ q })
  if (repo !== undefined) params.set('repo', repo)
  return readJson(`/api/kb/search?${params.toString()}`)
}

export function fetchKbNote(id: string): Promise<KbNote> {
  return readJson(`/api/kb/${encodeURIComponent(id)}`)
}

export function patchKbNote(id: string, patch: KbPatch): Promise<KbNote> {
  return sendJson('PATCH', `/api/kb/${encodeURIComponent(id)}`, patch)
}

export function confirmKbNote(id: string): Promise<KbNote> {
  return sendJson('POST', `/api/kb/${encodeURIComponent(id)}/confirm`, {})
}

export function retireKbNote(id: string): Promise<KbNote> {
  return sendJson('POST', `/api/kb/${encodeURIComponent(id)}/retire`, {})
}

/** Answers with the glossary proposal the note became; a note that is not active is turned down (409) with its message. */
export function promoteKbNote(id: string): Promise<GlossaryProposal> {
  return sendJson('POST', `/api/kb/${encodeURIComponent(id)}/promote`, {})
}

export function fetchMemory(): Promise<MemoryFile[]> {
  return readJson('/api/memory')
}

export function fetchMemoryFile(path: string): Promise<{ path: string; text: string }> {
  return readJson(`/api/memory/file?path=${encodeURIComponent(path)}`)
}

export interface GlossaryFrame {
  entries: number
  proposals: number
}
export interface LearnFrame {
  lessons: number
  running: boolean
}
export interface KbFrame {
  notes: number
  latest: KbIndexEntry | null
}
export interface NotifyFrame {
  kind: string
  text: string
  at: number
  url?: string | null
}
export interface DecisionFrame {
  pending: number
}
export interface InboxFrame {
  count: number
}

export function fetchDispatches(): Promise<Dispatch[]> {
  return readJson('/api/dispatch')
}

export function fetchTerminals(): Promise<TerminalRow[]> {
  return readJson('/api/terminals')
}

export function fetchTerminalFiles(id: string): Promise<SessionFile[]> {
  return getJson(`/api/terminals/${encodeURIComponent(id)}/files`)
}

export function fetchTerminalFile(id: string, path: string): Promise<SessionFileText> {
  return getJson(`/api/terminals/${encodeURIComponent(id)}/file?path=${encodeURIComponent(path)}`)
}

export function openTerminal(sessionId: string): Promise<{ dispatchId: string }> {
  return sendJson('POST', `/api/terminals/${encodeURIComponent(sessionId)}/open`)
}

export function closeTerminal(id: string): Promise<{ closed: string }> {
  return sendJson('POST', `/api/terminals/${encodeURIComponent(id)}/close`)
}

export interface RepoChoice { repo: string; dir: string; base: string | null }

export function fetchRepos(): Promise<RepoChoice[]> {
  return readJson('/api/dispatch/repos')
}

export function suggestRepos(request: RepoSuggestRequest): Promise<RepoSuggestions> {
  return sendJson('POST', '/api/dispatch/suggest', request)
}

export function fetchGroups(): Promise<RepoGroup[]> {
  return readJson('/api/dispatch/groups')
}

export function saveGroup(name: string, repos: string[]): Promise<RepoGroup> {
  return sendJson('POST', '/api/dispatch/groups', { name, repos })
}

export function deleteGroup(slug: string): Promise<void> {
  return sendJson('DELETE', `/api/dispatch/groups/${slug}`)
}

const repoPath = (repo: string): string => repo.split('/').map(encodeURIComponent).join('/')

export function fetchBranches(repo: string): Promise<string[]> {
  return readJson(`/api/dispatch/repos/${repoPath(repo)}/branches`)
}

export function putBase(repo: string, branch: string): Promise<void> {
  return sendJson('PUT', `/api/dispatch/bases/${repoPath(repo)}`, { branch })
}

export function startDispatch(body: DispatchStart): Promise<Dispatch> {
  return sendJson('POST', '/api/dispatch', body)
}

export interface DispatchReplyBody {
  text: string
  engine?: DispatchEngine
  interrupt?: boolean
  source?: 'reply' | 'inbox'
}

export function replyDispatch(id: string, body: DispatchReplyBody): Promise<Dispatch> {
  return sendJson('POST', `/api/dispatch/${encodeURIComponent(id)}/reply`, body)
}

/** Resumes a background session that taskmaster did not start; the server answers 202. */
export function replySession(sessionId: string, text: string): Promise<{ ok: true }> {
  return sendJson('POST', `/api/sessions/${encodeURIComponent(sessionId)}/reply`, { text })
}

export function stopDispatch(id: string): Promise<Dispatch> {
  return sendJson('POST', `/api/dispatch/${encodeURIComponent(id)}/stop`)
}

/** The rows of a Cursor run, read from its output log; the server stamps `at`. */
export function fetchDispatchRows(id: string, n: number): Promise<TranscriptRow[]> {
  return readJson(`/api/dispatch/${encodeURIComponent(id)}/runs/${n}/rows`)
}

export function fetchAutopilot(key: string, hold: boolean): Promise<AutopilotView> {
  return readJson(`/api/autopilot/${encodeURIComponent(key)}?hold=${hold ? 1 : 0}`)
}

/** A start the pre-checks refused rejects with the failed `checks` on the error. */
export async function startAutopilot(key: string, hold: boolean): Promise<AutopilotRun> {
  const url = `/api/autopilot/${encodeURIComponent(key)}/start`
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hold }) })
  if (response.ok) return (await response.json()) as AutopilotRun
  const body: unknown = await response.json().catch(() => null)
  const message = isObject(body) && typeof body.error === 'string' ? body.error : `POST ${url} failed: ${response.status}`
  const checks = isObject(body) && Array.isArray(body.checks) ? (body.checks as AutopilotCheck[]) : []
  throw Object.assign(new Error(message), { status: response.status, checks })
}

export function answerAutopilot(key: string, answer: AutopilotAnswer): Promise<AutopilotRun> {
  return sendJson('POST', `/api/autopilot/${encodeURIComponent(key)}/answer`, answer)
}

export function fetchInbox(): Promise<InboxItem[]> {
  return readJson('/api/inbox')
}

export function markSeen(id: string): Promise<void> {
  return sendJson('POST', `/api/inbox/${encodeURIComponent(id)}/seen`)
}

export function answerDecision(id: string, answer: DecisionAnswer): Promise<void> {
  return sendJson('POST', `/api/decisions/${encodeURIComponent(id)}/answer`, answer)
}

export function releaseDecision(id: string): Promise<void> {
  return sendJson('POST', `/api/decisions/${encodeURIComponent(id)}/release`)
}

export async function fetchRoute(sessionId: string): Promise<boolean> {
  return (await readJson<{ on: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/route`)).on
}

export function putRoute(sessionId: string, on: boolean): Promise<void> {
  return sendJson('PUT', `/api/sessions/${encodeURIComponent(sessionId)}/route`, { on })
}

export function fetchAway(): Promise<AwayState> {
  return readJson('/api/away')
}

export function putAway(on: boolean): Promise<AwayState> {
  return sendJson('PUT', '/api/away', { on })
}

export interface FocusResult {
  focused: boolean
  fallback: string | null
}

export function focusSession(sessionId: string): Promise<FocusResult> {
  return sendJson('POST', `/api/sessions/${encodeURIComponent(sessionId)}/focus`)
}

export interface StreamHandlers {
  session?: (summary: SessionSummary) => void
  removed?: (sessionId: string) => void
  activity?: (event: ActivityEvent) => void
  glossary?: (frame: GlossaryFrame) => void
  kb?: (frame: KbFrame) => void
  learn?: (frame: LearnFrame) => void
  notify?: (frame: NotifyFrame) => void
  decision?: (frame: DecisionFrame) => void
  away?: (state: AwayState) => void
  inbox?: (frame: InboxFrame) => void
  dispatch?: (frame: Dispatch[]) => void
  /**
   * The stream is open: the first time, and again after every reconnect: after a failure, after a stream that had gone quiet was replaced,
   * and when a tab that was hidden is visible again. The frames of the gap are lost, so refetch.
   */
  open?: () => void
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A frame of `removed` has to name the session: the handler cannot do anything with one that does not. */
function namesASession(value: unknown): boolean {
  return isObject(value) && typeof value.sessionId === 'string'
}

/**
 * A frame of `session` has to be a session the page can place: it is named, and it says which repo it is in (the board groups by it, and
 * filters the sessions outside the workspace by it). The server only sends whole summaries, so a frame without a repo is not one.
 */
function isSessionFrame(value: unknown): boolean {
  return namesASession(value) && typeof (value as Record<string, unknown>).repo === 'string'
}

/**
 * A frame of the activity feed has to be an event the page can show: ids and names that are text (the ledger id may be null), and a
 * time that can be made a date. A frame that lacks them would stop the page when it came to render it, so it is skipped.
 */
function isActivityEvent(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.id === 'string' &&
    typeof value.at === 'number' &&
    !Number.isNaN(new Date(value.at).getTime()) &&
    typeof value.sessionId === 'string' &&
    typeof value.repo === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.summary === 'string' &&
    (typeof value.ledgerId === 'string' || value.ledgerId === null)
  )
}

function isGlossaryFrame(value: unknown): boolean {
  return isObject(value) && typeof value.entries === 'number' && typeof value.proposals === 'number'
}

function isLearnFrame(value: unknown): boolean {
  return isObject(value) && typeof value.lessons === 'number' && typeof value.running === 'boolean'
}

function isKbFrame(value: unknown): boolean {
  return isObject(value) && typeof value.notes === 'number' && (value.latest === null || isObject(value.latest))
}

function isDecisionFrame(value: unknown): boolean {
  return isObject(value) && typeof value.pending === 'number'
}

function isAwayFrame(value: unknown): boolean {
  return isObject(value) && typeof value.on === 'boolean'
}

function isInboxFrame(value: unknown): boolean {
  return isObject(value) && typeof value.count === 'number'
}

function isDispatchFrame(value: unknown): boolean {
  return Array.isArray(value)
}

function isNotifyFrame(value: unknown): boolean {
  return isObject(value) && typeof value.kind === 'string' && typeof value.text === 'string' && typeof value.at === 'number'
}

/**
 * Hands the frames called `name` to `handle`. A frame whose data is not JSON, or is JSON of a shape `accepts` turns down, is
 * skipped (parsers never throw, and the stream goes on); what `accepts` lets through is trusted to be a `T`. Every frame, one that is
 * skipped too, is told to `heard` first: it shows that the stream is alive.
 */
function listen<T>(source: EventSource, name: string, accepts: (data: unknown) => boolean, handle: ((data: T) => void) | undefined, heard: () => void): void {
  if (handle === undefined) return
  source.addEventListener(name, (event) => {
    heard()
    let data: unknown
    try {
      data = JSON.parse(event.data)
    } catch {
      return
    }
    if (accepts(data)) handle(data as T)
  })
}

const RECONNECT_FIRST_MS = 1_000
const RECONNECT_MAX_MS = 30_000
// The server sends a ping every 15 s; a stream that has been quiet for three times that is dead.
const SILENCE_MS = 45_000

/**
 * Joins the live stream (GET /api/events) and hands each frame to its handler; the function it returns leaves it. All subscribers share
 * one EventSource (ruling R117: a browser allows 6 connections per host, and every hook used to open its own): it is opened for the
 * first subscriber and closed when the last one leaves. `open` goes to every subscriber on each real (re)open; one that joins a stream
 * that is already open is not told of an open it did not see.
 *
 * The browser reconnects by itself when a connection drops, but not when its reconnect is answered with something that is not a
 * stream: behind the Vite proxy that is a 502 while the API restarts, and the EventSource is then CLOSED and silent for good. So
 * a stream that comes to an error in the CLOSED state is replaced by a new one, after 1 s, then 2 s, 4 s ... up to 30 s between
 * attempts; the wait starts again from 1 s once a stream opens. The server replays nothing, so a caller that cares about the
 * frames of a gap refetches its list in `open`.
 *
 * A stream is also replaced when it has said nothing for 45 s (ruling R45): the server sends a `ping` every 15 s, and a connection
 * that looks open and is dead (the server was killed with no goodbye, a proxy stopped passing frames) shows no error at all. Any frame
 * starts the 45 s again. The timer runs from the moment a stream is made until it has an error: after an error the browser is
 * reconnecting by itself, or the stream is replaced after the wait above, and the stream that follows has a timer of its own.
 *
 * And a tab that is hidden has no stream (ruling R45): it is closed when the tab is hidden, and opened again, as after any other gap,
 * when the tab is visible. A page that starts in a hidden tab opens its stream when the tab is first shown. The exception is a browser
 * that shows notifications (a `notify` handler and permission granted): its stream carries `?notify=1`, which tells the server to
 * leave the banner to it, and stays open while hidden, since that is when a notification is needed (ruling R155).
 */
const FRAMES = ['session', 'removed', 'activity', 'glossary', 'kb', 'learn', 'notify', 'decision', 'away', 'inbox', 'dispatch'] as const
type FrameName = (typeof FRAMES)[number]
const subscribers = new Set<StreamHandlers>()
export type StreamStatus = 'live' | 'down'
const statusListeners = new Set<(status: StreamStatus) => void>()
let status: StreamStatus = 'down'

function setStatus(next: StreamStatus): void {
  if (next === status) return
  status = next
  for (const listener of [...statusListeners]) guarded(() => listener(next))
}

/** Tells `listener` the state of the shared stream now, and at each change: `live` once it is open, `down` after an error or a stop. */
export function onStatus(listener: (status: StreamStatus) => void): () => void {
  statusListeners.add(listener)
  listener(status)
  return () => void statusListeners.delete(listener)
}
let shared: ReturnType<typeof openShared> | undefined

export function subscribe(handlers: StreamHandlers): () => void {
  // a set holds an object once: wrap, so that the same handlers subscribed twice are two subscriptions
  const mine: StreamHandlers = { ...handlers }
  subscribers.add(mine)
  shared ??= openShared()
  const stream = shared
  stream.listenTo(mine)
  stream.start()
  // A joiner of a stream that is open already is told of it, once, after this call: its first open is then the one its hook skips.
  if (stream.isOpen()) {
    queueMicrotask(() => {
      if (subscribers.has(mine)) guarded(() => mine.open?.())
    })
  }
  let left = false
  return () => {
    if (left) return
    left = true
    subscribers.delete(mine)
    if (subscribers.size === 0) {
      shared?.stop()
      shared = undefined
    }
  }
}

/** One subscriber's handler may throw: it is reported, and the others still get what was dispatched. */
function guarded(call: () => void): void {
  try {
    call()
  } catch (error) {
    console.error('stream handler failed', error)
  }
}

function openShared(): { stop: () => void; start: () => void; listenTo: (handlers: StreamHandlers) => void; isOpen: () => boolean } {
  let stream: EventSource | undefined
  let reopening: ReturnType<typeof setTimeout> | undefined
  let watching: ReturnType<typeof setTimeout> | undefined
  let wait = RECONNECT_FIRST_MS
  let stopped = false
  const wanted = new Set<FrameName>()

  let flagged = false
  const hidden = () => document.visibilityState === 'hidden'
  const notifying = () => wanted.has('notify') && typeof Notification !== 'undefined' && Notification.permission === 'granted'
  const each = <K extends keyof StreamHandlers>(name: K) => (data: Parameters<NonNullable<StreamHandlers[K]>>[0]) => {
    for (const handlers of [...subscribers]) guarded(() => (handlers[name] as ((data: unknown) => void) | undefined)?.(data))
  }

  /** The stream said something (or has just been made): it has 45 s from now. */
  function heard(): void {
    clearTimeout(watching)
    watching = setTimeout(replace, SILENCE_MS)
  }

  /** The stream has gone quiet: it is closed, and a new one is opened at once. */
  function replace(): void {
    stream?.close()
    setStatus('down')
    connect()
  }

  function connect(): void {
    clearTimeout(reopening)
    flagged = notifying()
    const source = new EventSource(flagged ? '/api/events?notify=1' : '/api/events')
    stream = source
    heard()
    source.addEventListener('open', () => {
      wait = RECONNECT_FIRST_MS
      heard()
      setStatus('live')
      for (const handlers of [...subscribers]) guarded(() => handlers.open?.())
    })
    source.addEventListener('error', () => {
      setStatus('down')
      clearTimeout(watching)   // the browser is reconnecting, or the stream is replaced below: either way there is a new stream to watch
      if (stopped || source.readyState !== EventSource.CLOSED) return // CONNECTING: the browser is on it
      clearTimeout(reopening)
      reopening = setTimeout(connect, wait)
      wait = Math.min(wait * 2, RECONNECT_MAX_MS)
    })
    source.addEventListener('ping', heard)
    for (const name of wanted) attach(source, name)
  }

  /** Only the frames some subscriber has a handler for are listened to. */
  function attach(source: EventSource, name: FrameName): void {
    if (name === 'session') listen<SessionSummary>(source, name, isSessionFrame, each('session'), heard)
    else if (name === 'removed') listen<{ sessionId: string }>(source, name, namesASession, (frame) => each('removed')(frame.sessionId), heard)
    else if (name === 'activity') listen<ActivityEvent>(source, name, isActivityEvent, each('activity'), heard)
    else if (name === 'glossary') listen<GlossaryFrame>(source, name, isGlossaryFrame, each('glossary'), heard)
    else if (name === 'learn') listen<LearnFrame>(source, name, isLearnFrame, each('learn'), heard)
    else if (name === 'kb') listen<KbFrame>(source, name, isKbFrame, each('kb'), heard)
    else if (name === 'decision') listen<DecisionFrame>(source, name, isDecisionFrame, each('decision'), heard)
    else if (name === 'away') listen<AwayState>(source, name, isAwayFrame, each('away'), heard)
    else if (name === 'inbox') listen<InboxFrame>(source, name, isInboxFrame, each('inbox'), heard)
    else if (name === 'dispatch') listen<Dispatch[]>(source, name, isDispatchFrame, each('dispatch'), heard)
    else listen<NotifyFrame>(source, name, isNotifyFrame, each('notify'), heard)
  }

  function listenTo(handlers: StreamHandlers): void {
    for (const name of FRAMES) {
      if (handlers[name] === undefined || wanted.has(name)) continue
      wanted.add(name)
      if (stream !== undefined) attach(stream, name)
    }
    if (stream !== undefined && !flagged && notifying()) replace()
  }

  function start(): void {
    if (stream === undefined && !stopped && (!hidden() || notifying())) connect()
  }

  /** Lets go of the stream, and of everything that was waiting for it: a reopen after a failure, the watch for silence. */
  function pause(): void {
    clearTimeout(reopening)
    clearTimeout(watching)
    stream?.close()
    stream = undefined
    setStatus('down')
  }

  function onVisibility(): void {
    if (stopped) return
    if (hidden()) {
      if (!notifying()) pause()
    } else if (stream === undefined) {
      wait = RECONNECT_FIRST_MS
      connect()
    } else if (!flagged && notifying()) {
      replace()
    }
  }

  document.addEventListener('visibilitychange', onVisibility)
  return {
    listenTo,
    start,
    isOpen: () => stream?.readyState === EventSource.OPEN,
    stop: () => {
      stopped = true
      document.removeEventListener('visibilitychange', onVisibility)
      pause()
    },
  }
}

/** The AS tickets from the server's cache (it asks Jira when it has none): Meet's own, or all of AS. */
export function fetchTickets(scope: 'mine' | 'all'): Promise<TicketList> {
  return readJson(`/api/tickets?scope=${scope}`)
}

/** Asks Jira again now and returns the new list. */
export function refreshTickets(scope: 'mine' | 'all'): Promise<TicketList> {
  return sendJson('POST', `/api/tickets/refresh?scope=${scope}`)
}

export function fetchTicket(key: string): Promise<TicketView> {
  return readJson(`/api/tickets/${encodeURIComponent(key)}`)
}
