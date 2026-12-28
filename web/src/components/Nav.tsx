import { Activity, BookOpen, DoorOpen, Inbox, LayoutGrid, Lightbulb, PanelLeftClose, PanelLeftOpen, Rocket, Terminal, Ticket, type LucideIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { NavLink } from 'react-router'
import { onStatus, type StreamStatus } from '../api/client'
import { useAway } from '../hooks/useAway'
import { useGlossary } from '../hooks/useGlossary'
import { useInbox } from '../hooks/useInbox'
import { useSessions } from '../hooks/useSessions'
import { cn } from '../lib/utils'
import { readSaved } from '../lib/storage'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

const COLLAPSED_KEY = 'taskmaster.nav.collapsed'
const NARROW = '(max-width: 767px)'

const PAGES: { to: string; label: string; Icon: LucideIcon; end: boolean }[] = [
  { to: '/', label: 'Board', Icon: LayoutGrid, end: true },
  { to: '/terminals', label: 'Terminals', Icon: Terminal, end: false },
  { to: '/inbox', label: 'Inbox', Icon: Inbox, end: false },
  { to: '/tickets', label: 'Tickets', Icon: Ticket, end: false },
  { to: '/dispatch', label: 'Dispatch', Icon: Rocket, end: false },
  { to: '/activity', label: 'Activity', Icon: Activity, end: false },
  { to: '/glossary', label: 'Glossary', Icon: BookOpen, end: false },
  { to: '/knowledge', label: 'Knowledge', Icon: Lightbulb, end: false },
]

function readCollapsed(): boolean {
  try {
    return readSaved(COLLAPSED_KEY) === 'true'
  } catch {
    return false
  }
}

function useNarrow(): boolean {
  const query = typeof matchMedia === 'function' ? matchMedia(NARROW) : undefined
  const [narrow, setNarrow] = useState(query?.matches ?? false)
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const list = matchMedia(NARROW)
    const update = () => setNarrow(list.matches)
    update()
    list.addEventListener('change', update)
    return () => list.removeEventListener('change', update)
  }, [])
  return narrow
}

export function useStreamStatus(): StreamStatus {
  const [status, setStatus] = useState<StreamStatus>('down')
  useEffect(() => onStatus(setStatus), [])
  return status
}

/** The Away switch: amber and marked "on" while Meet is away from the desk. Under a folded navbar it is the icon with a tooltip. */
function AwaySwitch({ collapsed, on, disabled, failed, onFlip }: { collapsed: boolean; on: boolean; disabled: boolean; failed: boolean; onFlip: () => void }) {
  const hint = failed ? 'Away: could not be changed' : on ? 'Away is on: no desk banner for decisions' : 'Away is off'
  const button = (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={collapsed ? `Away ${on ? 'on' : 'off'}` : undefined}
      title={collapsed ? undefined : hint}
      disabled={disabled}
      onClick={onFlip}
      className={cn(
        'mb-1 flex h-[34px] shrink-0 items-center gap-2.5 transition-colors duration-[120ms] active:translate-y-px disabled:opacity-60',
        collapsed ? 'w-9 justify-center' : 'w-full px-2.5',
        on ? 'bg-term-amber font-semibold text-term-bg' : 'text-term-dim hover:bg-term-panel hover:text-term-fg',
      )}
    >
      <DoorOpen aria-hidden className="size-[18px] shrink-0" strokeWidth={1.8} />
      {collapsed ? null : <span>Away</span>}
      {collapsed ? null : <span className={cn('ml-auto text-[11.5px] tabular-nums', failed ? 'text-term-red' : null)}>{failed ? 'failed' : on ? 'on' : 'off'}</span>}
    </button>
  )
  if (!collapsed) return button
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="right">{hint}</TooltipContent>
    </Tooltip>
  )
}

/** The left column of every page: the pages with their counts, the state of the live stream, and the fold toggle. */
export function Nav() {
  const [chosen, setChosen] = useState(readCollapsed)
  const narrow = useNarrow()
  const collapsed = narrow || chosen
  const waiting = useInbox().items.length
  const pending = useGlossary().proposals.length
  const sessions = useSessions(false).data?.length ?? 0
  const status = useStreamStatus()
  const away = useAway()
  const counts: Record<string, { n: number; label: string }> = {
    '/inbox': { n: waiting, label: `${waiting} items waiting` },
    '/glossary': { n: pending, label: `${pending} pending proposals` },
  }

  const toggle = () => {
    const next = !chosen
    setChosen(next)
    try {
      localStorage.setItem(COLLAPSED_KEY, String(next))
    } catch {
      // the choice lasts until the page is closed
    }
  }

  return (
    <aside
      className={cn(
        'sticky top-0 flex h-dvh shrink-0 flex-col gap-1 overflow-hidden border-r border-term-line bg-term-bg py-2.5 transition-[width] duration-200 ease-[var(--ease-out)] motion-reduce:transition-none',
        collapsed ? 'w-[52px] items-center' : 'w-[200px] px-2',
      )}
    >
      <div className={cn('mb-2.5 flex items-center gap-2', collapsed ? 'justify-center' : 'px-1')}>
        <span aria-hidden className="grid size-7 shrink-0 place-items-center border border-term-green font-bold text-term-green">
          t
        </span>
        {collapsed ? null : <span className="font-semibold text-term-fg">taskmaster</span>}
      </div>
      <nav aria-label="Pages" className={cn('flex flex-col gap-1', collapsed ? 'items-center' : 'w-full')}>
        {PAGES.map(({ to, label, Icon, end }) => {
          const count = counts[to]
          const badge =
            count !== undefined && count.n > 0 ? (
              <span
                aria-label={count.label}
                className={cn(
                  'bg-term-amber px-[3px] text-[11.5px] leading-[14px] font-bold text-term-bg tabular-nums',
                  collapsed ? 'absolute top-0 right-0' : 'ml-auto',
                )}
              >
                {count.n}
              </span>
            ) : null
          const link = (
            <NavLink
              to={to}
              end={end}
              aria-label={collapsed ? label : undefined}
              className={({ isActive }) =>
                cn(
                  'relative flex h-[34px] items-center gap-2.5 transition-colors duration-[120ms] active:translate-y-px',
                  collapsed ? 'w-9 justify-center' : 'w-full px-2.5',
                  isActive ? 'bg-term-green text-term-bg' : 'text-term-dim hover:bg-term-panel hover:text-term-fg',
                )
              }
            >
              <Icon aria-hidden className="size-[18px] shrink-0" strokeWidth={1.8} />
              {collapsed ? null : <span>{label}</span>}
              {badge}
            </NavLink>
          )
          return collapsed ? (
            <Tooltip key={to}>
              <TooltipTrigger asChild>{link}</TooltipTrigger>
              <TooltipContent side="right">{label}</TooltipContent>
            </Tooltip>
          ) : (
            <div key={to}>{link}</div>
          )
        })}
      </nav>
      <div className="flex-1" />
      <AwaySwitch collapsed={collapsed} on={away.on} disabled={!away.ready || away.busy} failed={away.failed} onFlip={() => away.set(!away.on)} />
      <div className={cn('flex items-center gap-2 text-term-dim', collapsed ? 'flex-col' : 'px-2.5')}>
        <span
          data-testid="live-square"
          data-status={status}
          role="img"
          aria-label={status === 'live' ? 'live' : 'down'}
          title={`${status} · ${sessions} sessions`}
          className={cn('size-[7px] shrink-0', status === 'live' ? 'bg-term-green' : 'bg-term-dim')}
        />
        {collapsed ? null : <span className="truncate tabular-nums text-term-dim">{`${status} · ${sessions}`}</span>}
      </div>
      {narrow ? null : (
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
          onClick={toggle}
          className={cn(
            'flex h-[34px] items-center text-term-dim transition-colors duration-[120ms] hover:text-term-fg active:translate-y-px',
            collapsed ? 'w-9 justify-center' : 'gap-2.5 px-2.5',
          )}
        >
          {collapsed ? <PanelLeftOpen aria-hidden className="size-[18px]" strokeWidth={1.8} /> : <PanelLeftClose aria-hidden className="size-[18px]" strokeWidth={1.8} />}
          {collapsed ? null : <span>Collapse</span>}
        </button>
      )}
    </aside>
  )
}
