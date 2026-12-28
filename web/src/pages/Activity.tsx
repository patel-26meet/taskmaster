import { useQuery } from '@tanstack/react-query'
import type { ActivityEvent } from '@taskmaster/shared'
import { ChevronRight } from 'lucide-react'
import { type MouseEvent, memo, type ReactNode, useId, useState } from 'react'
import { Link } from 'react-router'
import { fetchLedgerRow } from '../api/client'
import { Alert } from '../components/Alert'
import { FilterChip, FilterChips } from '../components/FilterChip'
import { Prompt } from '../components/term/Prompt'
import { type ActivityKind, eventKey, useActivity } from '../hooks/useActivity'
import { formatClock, formatDay } from '../lib/format'
import { repoLabel } from '../lib/group'
import { cn } from '../lib/utils'

/** The colour of the kind word on a line; the chips do not use it. */
const KIND_COLOR: Record<ActivityKind, string> = {
  prompt: 'text-term-blue',
  tool: 'text-term-fg2',
  permission: 'text-term-amber',
  'subagent.start': 'text-term-fg2',
  'subagent.stop': 'text-term-fg2',
  stop: 'text-term-green',
  notification: 'text-term-fg2',
  'session.start': 'text-term-fg2',
  'session.end': 'text-term-fg2',
  glossary: 'text-term-fg2',
  kb: 'text-term-fg2',
  notify: 'text-term-fg2',
}

// Time, repo, kind, what happened, session; below 768 px the repo and the session are left out.
const LINE = 'grid grid-cols-[4rem_5.25rem_minmax(0,1fr)] gap-x-3 md:grid-cols-[76px_120px_92px_minmax(0,1fr)_84px]'

/**
 * The filter chips, in the order of `KIND_COLOR`. A kind that the type gains cannot be left out of the filter: `KIND_COLOR` does not
 * compile until it has a colour for the kind, and the chip follows from the colour.
 */
const KINDS = Object.keys(KIND_COLOR) as ActivityKind[]

/**
 * The ledger row an event came from, as it was written: what it was, and its payload as JSON. Read once, when its event is first opened.
 * `at` is the time of the event, which is the time of the row: the ledger looks for the row in the files of the days around it.
 */
function LedgerPayload({ ledgerId, at }: { ledgerId: string; at: number }) {
  const row = useQuery({
    queryKey: ['ledger-row', ledgerId],
    queryFn: () => fetchLedgerRow(ledgerId, at),
    staleTime: Infinity, // a row is never changed once it is written, so what was read does not go stale
  })

  if (row.isPending) return <p className="text-sm text-term-dim">Loading ledger row…</p>
  if (row.isError) return <Alert>Could not load the ledger row: {row.error.message}</Alert>
  if (row.data === null) return <p className="text-sm text-term-dim">The ledger has no row with this id.</p>
  return (
    <div className="space-y-1">
      <p className="text-xs text-term-dim">{row.data.event}</p>
      {/* Focusable, so that a keyboard can scroll it. */}
      <pre tabIndex={0} className="max-h-96 overflow-auto whitespace-pre-wrap break-words border border-term-line bg-term-panel px-3 py-2 text-xs text-term-fg2">
        {JSON.stringify(row.data.payload, null, 2)}
      </pre>
    </div>
  )
}

/**
 * One event as a log line; a click on it, or on its button, opens the ledger row behind it under it. Memoised, with its open state
 * its own, so that opening one line or a new event above renders no other line.
 */
const ActivityRow = memo(function ActivityRow({ event }: { event: ActivityEvent }) {
  const [expanded, setExpanded] = useState(false)
  const detailId = useId()
  // The button names the event by what it says; its time, repo and kind describe it, for a screen reader that tabs from button to button.
  const cellId = useId()
  const describedBy = `${cellId}-time ${cellId}-repo ${cellId}-kind`
  const repoName = event.repo === '' ? 'no repo' : repoLabel(event.repo)
  const toggle = () => setExpanded((open) => !open)
  // A click on the button toggles by itself, and one on the session link goes to the session; any other click on the line opens it.
  const toggleFromRow = (click: MouseEvent<HTMLDivElement>) => {
    if (!(click.target instanceof Element && click.target.closest('a, button') !== null)) toggle()
  }
  return (
    <>
      <div role="row" onClick={toggleFromRow} className={cn(LINE, 'cursor-pointer px-1 py-0.5 text-sm transition-colors duration-120 ease-out hover:bg-term-panel')}>
        <div role="cell" className="min-w-0 truncate text-term-dim">
          <time id={`${cellId}-time`} dateTime={new Date(event.at).toISOString()} title={new Date(event.at).toLocaleString()} className="tabular-nums">
            {formatClock(event.at)}
          </time>
        </div>
        <div role="cell" id={`${cellId}-repo`} className="hidden min-w-0 truncate text-term-fg2 md:block" title={repoName}>
          {repoName}
        </div>
        <div role="cell" id={`${cellId}-kind`} className={cn('min-w-0 truncate', KIND_COLOR[event.kind])}>
          {event.kind}
        </div>
        <div role="cell" className="min-w-0">
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? detailId : undefined}
            aria-describedby={describedBy}
            onClick={toggle}
            className="flex w-full min-w-0 items-center gap-1 text-left text-term-fg"
          >
            <ChevronRight aria-hidden="true" className={cn('size-3 shrink-0 text-term-dim', expanded && 'rotate-90')} />
            <span className="min-w-0 truncate" title={event.summary}>
              {event.summary}
            </span>
          </button>
        </div>
        <div role="cell" className="hidden min-w-0 truncate md:block">
          {event.sessionId === '' ? null : (
            <Link to={`/terminals/${encodeURIComponent(event.sessionId)}`} title={event.sessionId} className="text-term-dim no-underline hover:text-term-fg2">
              {event.sessionId.slice(0, 8)}
            </Link>
          )}
        </div>
      </div>
      {expanded ? (
        <div role="row">
          <div role="cell" className="border-l border-term-line-hi py-1 pr-1 pl-3">
            <div id={detailId} role="region" aria-label={`Ledger row of ${event.summary}`}>
              {event.ledgerId === null ? <p className="text-sm text-term-dim">no ledger row</p> : <LedgerPayload ledgerId={event.ledgerId} at={event.at} />}
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
})

/** The rule above the events of one day, with its date: not an event, and not a line that opens. */
function DayDivider({ day }: { day: string }) {
  return (
    <div role="row">
      <div role="cell" className="px-1 pt-3 pb-1">
        <div role="separator" aria-label={day} className="text-xs tabular-nums text-term-dim">
          ── {day} ──
        </div>
      </div>
    </div>
  )
}

type Entry = { key: string; day: string } | { key: string; event: ActivityEvent }

/**
 * The events as the feed shows them: a divider with the date above the first event, and above each event whose date (in the local
 * zone) is not that of the one before it. A divider is keyed by the event under it, and is not part of what the rows are keyed by.
 */
function withDays(events: readonly ActivityEvent[]): Entry[] {
  const entries: Entry[] = []
  let currentDay: string | undefined
  for (const event of events) {
    const day = formatDay(event.at)
    if (day !== currentDay) {
      entries.push({ key: `day:${eventKey(event)}`, day })
      currentDay = day
    }
    entries.push({ key: eventKey(event), event })
  }
  return entries
}

/**
 * The activity feed: what the sessions have been doing, newest first, live, one log line each; with a repo to choose and a chip per
 * kind to filter by, in a bar that stays at the top of the window while the feed scrolls.
 */
export function Activity() {
  const [repo, setRepo] = useState<string | null>(null)
  const [kinds, setKinds] = useState<ReadonlySet<ActivityKind>>(() => new Set(KINDS))
  const { events, repos, loading, error } = useActivity({ repo, kinds })

  let body: ReactNode
  if (events === undefined) {
    body = error === null ? <p className="text-sm text-term-dim">loading…</p> : null // the first read failed; the alert says why
  } else if (events.length === 0) {
    const narrowed = repo !== null || kinds.size < KINDS.length
    body = <p className="text-sm text-term-dim">{loading ? 'loading…' : narrowed ? 'no events match these filters' : 'no events yet'}</p>
  } else {
    body = (
      <div role="table" aria-label="Activity" aria-busy={loading} className="min-w-0">
        <div role="rowgroup">
          {withDays(events).map((entry) =>
            'day' in entry ? <DayDivider key={entry.key} day={entry.day} /> : <ActivityRow key={entry.key} event={entry.event} />,
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="min-w-0 space-y-4">
      <h1 className="sr-only">Activity</h1>
      <Prompt command="activity" />

      <div className="sticky top-0 z-20 -mx-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-term-line bg-term-bg px-4 py-2.5 sm:-mx-6 sm:px-6">
        <FilterChips label="Filter by kind" on={kinds} onChange={(on) => setKinds(new Set(on))}>
          {KINDS.map((kind) => (
            <FilterChip key={kind} value={kind} label={kind} />
          ))}
        </FilterChips>

        <label className="flex items-center gap-2 text-xs text-term-dim">
          repo
          <select
            value={repo ?? ''}
            onChange={(change) => setRepo(change.target.value === '' ? null : change.target.value)}
            className="h-7 max-w-64 border border-term-line bg-term-bg px-2 text-xs text-term-fg transition-colors duration-120 ease-out hover:border-term-line-hi"
          >
            <option value="">all</option>
            {repos.map((name) => (
              <option key={name} value={name}>
                {repoLabel(name)}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error === null ? null : (
        <Alert>
          Could not load activity: {error.message}
          {events === undefined ? '' : ' (showing the last list)'}
        </Alert>
      )}

      {body}
    </div>
  )
}
