import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SessionSummary, TicketList, TicketRow } from '@taskmaster/shared'
import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { fetchTickets, refreshTickets } from '../api/client'
import { Alert } from '../components/Alert'
import { Bracket } from '../components/term/Bracket'
import { KeyHints } from '../components/term/KeyHints'
import { Prompt } from '../components/term/Prompt'
import { Spinner } from '../components/term/Spinner'
import { Button } from '../components/ui/button'
import { useDialogOpen } from '../hooks/useDialogOpen'
import { useKeys } from '../hooks/useKeys'
import { useListSelection } from '../hooks/useListSelection'
import { useNow } from '../hooks/useNow'
import { useSessions } from '../hooks/useSessions'
import { relativeTime } from '../lib/format'
import { readSaved } from '../lib/storage'
import { startLabels, type StartLabel } from '../lib/tickets'
import { cn } from '../lib/utils'

type Scope = 'mine' | 'all'

const SCOPE_KEY = 'taskmaster.tickets.scope'
const REFETCH_MS = 60_000
const CLOCK_MS = 5_000
const LOGIN = 'acli jira auth login --web --site your-team.atlassian.net'
const HINTS = [
  { key: '↑ ↓ j k', label: 'move' },
  { key: 'enter', label: 'open' },
  { key: 'r', label: 'refresh' },
  { key: 'a', label: 'mine / all of AS' },
]

function readScope(): Scope {
  try {
    return readSaved(SCOPE_KEY) === 'all' ? 'all' : 'mine'
  } catch {
    return 'mine'
  }
}

function liveByTicket(sessions: readonly SessionSummary[] | undefined): Map<string, string[]> {
  const live = new Map<string, string[]>()
  for (const item of sessions ?? []) {
    if (item.ticket === null || !item.alive || item.state === 'done') continue
    live.set(item.ticket, [...(live.get(item.ticket) ?? []), item.sessionId])
  }
  return live
}

function TicketLine({ row, live, selected, onStart }: { row: TicketRow; live: string[]; selected: boolean; onStart: (label: StartLabel) => void }) {
  const labels = startLabels(row, live.length)
  const statuses = row.subtasks.map((subtask) => subtask.status).join(', ')
  return (
    <li
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'flex min-w-0 max-w-full flex-wrap items-baseline gap-x-3 gap-y-1 border border-term-line px-2 py-1.5 text-xs hover:border-term-line-hi',
        selected && 'outline-2 outline-offset-2 outline-term-blue',
      )}
    >
      <Link to={`/tickets/${encodeURIComponent(row.key)}`} className="shrink-0 font-bold text-term-blue hover:underline">
        {row.key}
      </Link>
      <span className="shrink-0 text-term-dim">{row.type}</span>
      <span className="min-w-0 flex-1 basis-60 break-words text-term-fg">{row.summary}</span>
      <span className="shrink-0 text-term-fg2">{row.status}</span>
      {row.epic === null ? null : <span className="min-w-0 break-words text-term-dim">{row.epic.key} {row.epic.summary}</span>}
      {row.subtasks.length === 0 ? null : (
        <span className="min-w-0 break-words text-term-dim">
          {row.subtasks.length} {row.subtasks.length === 1 ? 'subtask' : 'subtasks'}: {statuses}
        </span>
      )}
      {row.mine ? null : <span className="min-w-0 break-words text-term-dim">{row.assignee ?? 'unassigned'}</span>}
      {live.length === 0 ? null : <span className="shrink-0 font-bold text-term-green">{live.length} live</span>}
      {live.length > 0 && row.mine ? (
        <Link to={`/terminals/${live[0]}`} className="shrink-0 text-term-fg2 hover:text-term-fg">
          open session
        </Link>
      ) : null}
      {labels.map((label) => (
        <Button key={label} size="sm" variant="outline" onClick={() => onStart(label)}>
          {label}
        </Button>
      ))}
    </li>
  )
}

/** My AS tickets (or all of AS) newest assigned first, from the server's cache of Jira, with the Start buttons each status allows. */
export function Tickets() {
  const [scope, setScope] = useState<Scope>(readScope)
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const dialogOpen = useDialogOpen()
  const now = useNow(CLOCK_MS)
  const sessions = useSessions(true)
  const key = ['tickets', scope] as const
  const query = useQuery({ queryKey: key, queryFn: () => fetchTickets(scope), refetchInterval: REFETCH_MS })
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<{ message: string; at: number | null } | null>(null)

  const data = query.data
  const rows = data?.rows ?? []
  const walk = useMemo(() => (data?.rows ?? []).map((row) => row.key), [data])
  const selection = useListSelection(walk, (key: string) => key)
  const live = useMemo(() => liveByTicket(sessions.data), [sessions.data])

  const open = (ticket: string) => void navigate(`/tickets/${encodeURIComponent(ticket)}`)
  const refresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    setRefreshError(null)
    try {
      queryClient.setQueryData<TicketList>(key, await refreshTickets(scope))
    } catch (error) {
      setRefreshError({ message: error instanceof Error ? error.message : String(error), at: data?.fetchedAt ?? null })
    } finally {
      setRefreshing(false)
    }
  }
  const flip = () => {
    const next: Scope = scope === 'mine' ? 'all' : 'mine'
    setScope(next)
    setRefreshError(null)
    try {
      localStorage.setItem(SCOPE_KEY, next)
    } catch {
      // the choice lasts until the page is closed
    }
  }

  useKeys(
    {
      j: selection.next,
      k: selection.prev,
      ArrowDown: selection.next,
      ArrowUp: selection.prev,
      r: () => void refresh(),
      a: flip,
      Enter: () => {
        if (selection.selected === null) return false
        open(selection.selected)
      },
    },
    !dialogOpen,
  )

  // a refresh error belongs to the list it failed over; a newer list clears it
  const failure = (refreshError !== null && refreshError.at === (data?.fetchedAt ?? null) ? refreshError.message : null) ?? data?.error ?? (query.error === null ? null : query.error.message)
  const neverLoaded = data === undefined || data.fetchedAt === null
  const fetchedAt = data?.fetchedAt ?? null

  return (
    <div className="min-w-0 space-y-4">
      <h1 className="sr-only">Tickets</h1>
      <Prompt command="tickets" />
      <div className="sticky top-0 z-10 -mx-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 bg-term-bg px-1 py-1.5">
        <div role="group" aria-label="Scope" className="flex text-xs">
          {(['mine', 'all'] as const).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={scope === value}
              onClick={() => (scope === value ? undefined : flip())}
              className={cn('border border-term-line-hi px-2 py-0.5', scope === value ? 'bg-term-green font-bold text-term-bg' : 'text-term-dim hover:text-term-fg')}
            >
              {value === 'mine' ? 'mine' : 'all of AS'}
            </button>
          ))}
        </div>
        {fetchedAt === null ? null : (
          <p className="text-xs text-term-dim">
            list from {relativeTime(fetchedAt, now)}
            {refreshing ? ' · refreshing…' : ''}
          </p>
        )}
      </div>
      {failure === null ? null : (
        <Alert>
          {neverLoaded ? `Could not read AS tickets from Jira: ${failure}. If acli is logged out, run: ${LOGIN}` : `Jira did not answer: ${failure}`}
        </Alert>
      )}

      {query.isPending ? (
        <p className="text-sm text-term-dim">
          <Spinner label="loading" /> asking Jira for the list; the first read can take up to 40 s
        </p>
      ) : data !== undefined && walk.length === 0 && failure === null ? (
        <p className="text-sm text-term-dim">
          <Bracket count={0} label="tickets" tone="dim" /> {scope === 'mine' ? 'no AS tickets are assigned to you; try all of AS' : 'no AS tickets'}
        </p>
      ) : (
        <>
          {walk.length === 0 ? null : <KeyHints keys={HINTS} />}
          <ul className="grid min-w-0 grid-cols-1 gap-1.5">
            {rows.map((row) => (
              <TicketLine key={row.key} row={row} live={live.get(row.key) ?? []} selected={selection.selected === row.key} onStart={(label) => void navigate(`/tickets/${encodeURIComponent(row.key)}`, { state: { start: label } })} />
            ))}
          </ul>
        </>
      )}
    </div>
  )
}
