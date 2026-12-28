import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import type { LedgerRow, SessionSummary, TicketView } from '@taskmaster/shared'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import { fetchSessionLedger, fetchTicket, fetchTickets } from '../api/client'
import { Alert } from '../components/Alert'
import { Adf } from '../components/tickets/Adf'
import { AutopilotPanel } from '../components/tickets/AutopilotPanel'
import { StartForm } from '../components/dispatch/StartForm'
import { Prompt } from '../components/term/Prompt'
import { Spinner } from '../components/term/Spinner'
import { Button } from '../components/ui/button'
import { useDispatches } from '../hooks/useDispatch'
import { useSessions } from '../hooks/useSessions'
import { relativeTime } from '../lib/format'
import { terminalHref } from '../lib/terminal'
import { useNow } from '../hooks/useNow'
import { noStartReason, presetFor, startLabels, type StartLabel, type StartPreset } from '../lib/tickets'

const LOGIN = 'acli jira auth login --web --site your-team.atlassian.net'
const PLAN_IN_DEV = "Plan starts a session with the as-planning skill: it writes a spec on the ticket's branch and leaves the ticket In Development."
const whatOf = (label: StartLabel, status: string): string => (label === 'Plan' && status === 'In Development' ? PLAN_IN_DEV : WHAT[label])
const hasSpecEvent = (view: TicketView): boolean => view.links.events.some((item) => item.kind === 'spec')
const WHAT: Record<StartLabel, string> = {
  Plan: 'Plan starts a session with the as-planning skill: it reads the ticket, writes a spec and moves it to Analysed.',
  Build: 'Build starts a session with the as-implementing skill on the same branch.',
  'Resume build': 'Resume build starts a session with the as-implementing skill on the same branch.',
  Review: 'Review starts a session with the as-reviewing skill on the same branch.',
}

const isLive = (item: SessionSummary | undefined): boolean => item !== undefined && item.alive && item.state !== 'done'

const LEDGER_PER_SESSION = 40
const LEDGER_SHOWN = 25

/** The one short thing a ledger row says, from the payload fields rows commonly carry. */
function rowText(row: LedgerRow): string {
  for (const name of ['value', 'text', 'preview', 'tool_name']) {
    const found = row.payload[name]
    if (typeof found === 'string' && found !== '') return found
  }
  return ''
}

const REFETCH_MS = 60_000
const AUTOPILOT_TYPES = ['Story', 'Task', 'Bug']
const AUTOPILOT_STATUSES = ['Analysed', 'In Development']

const isHttps = (value: string): boolean => {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

interface Asked { preset: StartPreset; live: string[] }

/** One AS ticket: what Jira says, the sessions on it, its spec and PRs, and the one Start its status allows. Route `/tickets/:key`. */
export function Ticket() {
  const { key } = useParams()
  if (key === undefined) throw new Error('The ticket page needs the :key of its route')
  return <TicketPage key={key} ticketKey={key} />
}

function TicketPage({ ticketKey }: { ticketKey: string }) {
  const queryClient = useQueryClient()
  const sessions = useSessions(true)
  const dispatches = useDispatches()
  const queryKey = ['ticket', ticketKey] as const
  const read = () => fetchTicket(ticketKey)
  const query = useQuery({ queryKey, queryFn: read, refetchInterval: REFETCH_MS })
  const location = useLocation()
  const navigate = useNavigate()
  const autoStarted = useRef(false)
  const [form, setForm] = useState<StartPreset | null>(null)
  const [asked, setAsked] = useState<Asked | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)
  const now = useNow(5_000)
  const isEpic = query.data?.type === 'Epic'
  const children = useQuery({ queryKey: ['tickets', 'all'], queryFn: () => fetchTickets('all'), enabled: isEpic })
  const sessionIds = query.data?.links.sessions ?? []
  const ledgers = useQueries({ queries: sessionIds.map((id) => ({ queryKey: ['ledger', 'session', id], queryFn: () => fetchSessionLedger(id, LEDGER_PER_SESSION), refetchInterval: REFETCH_MS })) })
  const ledgerRows = ledgers.flatMap((item) => item.data ?? []).sort((a, b) => b.at - a.at).slice(0, LEDGER_SHOWN)

  const ticket = query.data
  const byId = useMemo(() => new Map((sessions.data ?? []).map((item) => [item.sessionId, item])), [sessions.data])
  const liveOf = (view: TicketView) => view.links.sessions.filter((id) => isLive(byId.get(id)))

  // Pressing Start re-reads the ticket: the status on screen may be minutes old, and the skill it names must fit the current one.
  const start = async (pressed?: StartLabel) => {
    if (checking) return
    setChecking(true)
    setNote(null)
    setStartError(null)
    try {
      const fresh = await queryClient.fetchQuery({ queryKey, queryFn: read, staleTime: 0 })
      if (fresh.error !== null) throw new Error(fresh.error)
      const live = liveOf(fresh)
      const offered = startLabels(fresh, live.length, hasSpecEvent(fresh))
      const label = pressed === undefined ? offered[0] : offered.find((item) => item === pressed)
      if (label === undefined) {
        setNote(`${fresh.key} is now ${fresh.status}${live.length > 0 ? ' with a live session' : ''}; ${live.length > 0 ? 'open it instead' : offered.length > 0 ? `${pressed ?? 'that start'} is no longer offered` : 'there is nothing to start from here'}.`)
        return
      }
      const preset = presetFor(fresh, label, fresh.links.lastRepos, fresh.links.branch)
      if (live.length > 0) setAsked({ preset, live })
      else setForm(preset)
    } catch (error) {
      setStartError(`Could not re-read ${ticketKey} from Jira, so nothing was started: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setChecking(false)
    }
  }

  // Start on the Tickets page lands here with { start: <label> } (true = the first): run the normal start() once everything it reads has loaded.
  const ready = query.data !== undefined && sessions.data !== undefined
  const wanted = (location.state as { start?: boolean | StartLabel } | null)?.start
  useEffect(() => {
    if (wanted === undefined || wanted === false || wanted === null || !ready || autoStarted.current) return
    autoStarted.current = true
    void navigate(location.pathname, { replace: true, state: null })
    void start(typeof wanted === 'string' ? wanted : undefined)
  })

  if (query.isPending) {
    return (
      <div className="min-w-0 space-y-3">
        <Prompt command={`tickets ${ticketKey}`} />
        <p className="text-sm text-term-dim"><Spinner label="loading" /> reading {ticketKey} from Jira (can take ~15 s)…</p>
      </div>
    )
  }
  if (ticket === undefined) {
    return (
      <div className="min-w-0 space-y-3">
        <Prompt command={`tickets ${ticketKey}`} />
        <Alert>{`Could not read ${ticketKey} from Jira: ${query.error?.message ?? 'no answer'}. If acli is logged out, run: ${LOGIN}`}</Alert>
        <Link to="/tickets" className="text-xs text-term-fg2 hover:text-term-fg">← back to tickets</Link>
      </div>
    )
  }

  const liveIds = liveOf(ticket)
  const labels = ticket.error === null ? startLabels(ticket, liveIds.length, hasSpecEvent(ticket)) : []
  const spec = ticket.links.events.filter((item) => item.kind === 'spec').sort((a, b) => b.at - a.at)[0]?.value
  const prs = [...new Set(ticket.links.events.filter((item) => item.kind === 'pr').map((item) => item.value))]
  const chats = (dispatches ?? []).filter((item) => ticket.links.dispatches.includes(item.id))
  const failed = ticket.error !== null
  const reason = failed ? null : noStartReason(ticket, liveIds.length)
  const kids = (children.data?.rows ?? []).filter((row) => row.epic?.key === ticket.key)
  const nothing = ticket.links.sessions.length === 0 && ticket.links.dispatches.length === 0

  return (
    <div className="min-w-0 space-y-4">
      <Prompt command={`tickets ${ticket.key}`} />
      <header role="banner" className="grid min-w-0 gap-1.5 border border-term-line px-3 py-2.5">
        <h1 className="min-w-0 break-words text-sm font-semibold text-term-fg">
          <a href={ticket.url} target="_blank" rel="noreferrer" className="mr-2 font-bold text-term-blue hover:underline">{ticket.key}</a>
          {ticket.summary}
        </h1>
        <div className="flex flex-wrap items-baseline gap-x-3 text-xs">
          {failed ? null : <span className="text-term-dim">{ticket.type}</span>}
          {failed ? null : <span className="text-term-fg2">{ticket.status}</span>}
          {failed ? null : <span className="text-term-dim">{ticket.assignee ?? 'unassigned'}</span>}
          {ticket.epic === null ? null : <Link to={`/tickets/${ticket.epic.key}`} className="text-term-blue hover:underline">{ticket.epic.key} {ticket.epic.summary}</Link>}
          {ticket.parent === null ? null : <Link to={`/tickets/${ticket.parent.key}`} className="text-term-blue hover:underline">parent {ticket.parent.key}</Link>}
        </div>
      </header>

      {ticket.error === null ? null : <Alert>{`Could not read ${ticket.key} from Jira: ${ticket.error}. If acli is logged out, run: ${LOGIN}`}</Alert>}
      {labels.length === 0 && liveIds.length > 0 && ticket.mine ? (
        <Link to={`/terminals/${liveIds[0]}`} className="inline-block text-xs text-term-fg2 hover:text-term-fg">open session</Link>
      ) : null}
      {form !== null || asked !== null || labels.length === 0 ? null : (
        <div className="flex flex-wrap gap-2">
          {labels.map((label) => (
            <Button key={label} variant="outline" disabled={checking} onClick={() => void start(label)}>{label}</Button>
          ))}
        </div>
      )}
      {labels.length > 0 || reason === null || note !== null ? null : <p className="text-xs text-term-dim">{reason}</p>}
      {checking ? <p role="status" className="text-xs text-term-dim"><Spinner label="checking" /> checking {ticket.key}'s current status in Jira…</p> : null}
      {note === null ? null : <p role="status" className="text-xs text-term-amber">{note}</p>}
      {startError === null ? null : <Alert>{startError}</Alert>}

      {asked === null ? null : (
        <div role="alertdialog" aria-label="session already live" className="grid gap-2 border border-term-amber px-3 py-2 text-xs">
          <p className="text-term-fg">{asked.live.length === 1 ? 'A session is already live on this ticket.' : `${asked.live.length} sessions are already live on this ticket.`}</p>
          <div className="flex flex-wrap items-center gap-3">
            <Link to={`/terminals/${asked.live[0]}`} className="text-term-blue hover:underline">open session</Link>
            <Button size="sm" variant="outline" onClick={() => { setForm(asked.preset); setAsked(null) }}>start anyway</Button>
            <Button size="sm" variant="ghost" onClick={() => setAsked(null)}>cancel</Button>
          </div>
        </div>
      )}
      {form === null ? null : <StartForm preset={form} onClose={() => setForm(null)} />}
      {failed ? null : <AutopilotPanel ticketKey={ticket.key} eligible={ticket.mine && AUTOPILOT_TYPES.includes(ticket.type) && AUTOPILOT_STATUSES.includes(ticket.status)} />}

      {ticket.descriptionDoc !== null && ticket.descriptionDoc !== undefined ? <Adf doc={ticket.descriptionDoc} /> : ticket.description === '' ? null : <p className="min-w-0 text-sm break-words whitespace-pre-wrap text-term-fg2">{ticket.description}</p>}

      {!isEpic ? null : (
        <section aria-label="Child tickets" className="space-y-1">
          <h2 className="text-xs font-bold text-term-dim">Child tickets</h2>
          {children.isPending ? <p className="text-xs text-term-dim"><Spinner label="loading" /> reading the list of AS from Jira (can take ~40 s)…</p> : kids.length === 0 ? <p className="text-xs text-term-dim">none in the list</p> : (
            <ul className="grid gap-1 text-xs">
              {kids.map((row) => (
                <li key={row.key} className="flex flex-wrap items-baseline gap-x-3">
                  <Link to={`/tickets/${row.key}`} className="font-bold text-term-blue hover:underline">{row.key}</Link>
                  <span className="min-w-0 break-words text-term-fg">{row.summary}</span>
                  <span className="text-term-fg2">{row.status}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {failed ? null : <section aria-label="Subtasks" className="space-y-1">
        <h2 className="text-xs font-bold text-term-dim">Subtasks</h2>
        {ticket.subtasks.length === 0 ? <p className="text-xs text-term-dim">none</p> : (
          <ul className="grid gap-1 text-xs">
            {ticket.subtasks.map((subtask) => (
              <li key={subtask.key} className="flex flex-wrap items-baseline gap-x-3">
                <Link to={`/tickets/${subtask.key}`} className="font-bold text-term-blue hover:underline">{subtask.key}</Link>
                <span className="min-w-0 break-words text-term-fg">{subtask.summary}</span>
                <span className="text-term-fg2">{subtask.status}</span>
              </li>
            ))}
          </ul>
        )}
      </section>}

      <section aria-label="Work" className="space-y-1.5">
        <h2 className="text-xs font-bold text-term-dim">Sessions</h2>
        {nothing ? (
          <p className="text-xs text-term-dim">
            no sessions yet{labels.map((label) => `. ${whatOf(label, ticket.status)}`).join('')}
          </p>
        ) : (
          <ul className="grid gap-1 text-xs">
            {ticket.links.sessions.map((id) => {
              const item = byId.get(id)
              const chat = chats.find((entry) => entry.runs.some((run) => run.sessionId === id))
              const terminal = terminalHref(item, chat?.id)
              return (
                <li key={id} className="flex flex-wrap items-baseline gap-x-3">
                  <Link to={`/terminals/${id}`} className="text-term-blue hover:underline">{item?.name ?? id.slice(0, 8)}</Link>
                  <span className={isLive(item) ? 'font-bold text-term-green' : 'text-term-dim'}>{item === undefined ? 'not in the list' : isLive(item) ? 'live' : item.state}</span>
                  {chat === undefined ? null : <Link to={`/dispatch/${chat.id}`} className="text-term-dim hover:underline">{chat.title ?? chat.brief}</Link>}
                  {terminal === null ? null : <Link to={terminal} className="text-term-blue hover:underline">open terminal</Link>}
                </li>
              )
            })}
            {chats.filter((item) => !item.runs.some((run) => run.sessionId !== null && ticket.links.sessions.includes(run.sessionId))).map((item) => (
              <li key={item.id} className="flex flex-wrap items-baseline gap-x-3">
                <Link to={`/dispatch/${item.id}`} className="text-term-blue hover:underline">{item.title ?? item.brief}</Link>
                <span className="text-term-dim">chat, {item.status}</span>
              </li>
            ))}
          </ul>
        )}
        {spec === undefined ? null : <p className="text-xs text-term-dim">spec: <code className="break-all text-term-fg2">{spec}</code></p>}
        {prs.map((pr) => (
          <p key={pr} className="text-xs text-term-dim">
            PR: {isHttps(pr) ? <a href={pr} target="_blank" rel="noreferrer" className="break-all text-term-blue hover:underline">{pr}</a> : <span className="break-all text-term-fg2">{pr}</span>}
          </p>
        ))}
      </section>

      <section aria-label="Ledger" className="space-y-1">
        <h2 className="text-xs font-bold text-term-dim">Ledger</h2>
        {ledgerRows.length === 0 ? <p className="text-xs text-term-dim">no ledger rows yet; they appear once a session works on this ticket</p> : (
          <ul className="grid gap-0.5 text-xs">
            {ledgerRows.map((row) => (
              <li key={row.id} className="flex min-w-0 flex-wrap items-baseline gap-x-3">
                <span className="shrink-0 text-term-dim">{relativeTime(row.at, now)}</span>
                <span className={row.event.startsWith('ticket.') ? 'shrink-0 font-bold text-term-fg' : 'shrink-0 text-term-fg2'}>{row.event}</span>
                <span className="min-w-0 truncate text-term-dim">{rowText(row)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

    </div>
  )
}
