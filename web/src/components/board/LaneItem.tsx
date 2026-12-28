import type { InboxItem, SessionSummary } from '@taskmaster/shared'
import { Check, Copy, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { relativeTime } from '../../lib/format'
import { repoLabel } from '../../lib/group'
import { terminalHref } from '../../lib/terminal'
import type { LaneItem as Placed } from '../../lib/lanes'
import { cn } from '../../lib/utils'
import { TicketTag } from '../tickets/TicketTag'

const FLASH_MS = 1500
const COPY_LABEL = { idle: 'copy', copied: 'copied', failed: 'copy failed' } as const
const COPY_ICON = { idle: Copy, copied: Check, failed: X } as const

/** The line to run for a session that has sat idle too long: stop it by its agents id when it is a background session, else kill its process. */
function staleCommand(session: SessionSummary): { command: string; kills: boolean } | null {
  if (session.kind === 'background') return { command: `claude stop ${session.agentsId ?? session.job?.id ?? session.sessionId}`, kills: false }
  if (session.pid === null) return null
  return { command: `kill ${session.pid}`, kills: true }
}

const isStale = ({ place, session }: Placed) => session !== null && (place === 'quiet' || session.staleAged)

/** The one dim line a lane shows when any of its cards offers a `kill <pid>`, or null when none does. */
export function killNote(entries: readonly Placed[]): string | null {
  const any = entries.some((entry) => isStale(entry) && entry.session !== null && staleCommand(entry.session)?.kills === true)
  return any ? "kill <pid> ends that terminal's Claude session" : null
}

function CopyLine({ command }: { command: string }) {
  const [flash, setFlash] = useState<keyof typeof COPY_LABEL>('idle')
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(resetTimer.current), [])

  async function copy() {
    let outcome: 'copied' | 'failed'
    try {
      await navigator.clipboard.writeText(command)
      outcome = 'copied'
    } catch {
      outcome = 'failed'
    }
    setFlash(outcome)
    clearTimeout(resetTimer.current)
    resetTimer.current = setTimeout(() => setFlash('idle'), FLASH_MS)
  }

  const Icon = COPY_ICON[flash]
  return (
    <button
      type="button"
      onClick={() => void copy()}
      className="flex w-full min-w-0 items-center justify-between gap-2 border border-term-line px-2 py-1 text-left transition-colors duration-120 ease-out hover:border-term-line-hi active:translate-y-px"
    >
      <code className="min-w-0 break-all text-xs text-term-fg">{command}</code>
      <span className={cn('flex shrink-0 items-center gap-1 text-2xs', flash === 'failed' ? 'text-term-red' : 'text-term-dim')}>
        <Icon aria-hidden="true" className="size-3" />
        <span aria-live="polite">{COPY_LABEL[flash]}</span>
      </span>
    </button>
  )
}

function StaleAction({ session }: { session: SessionSummary }) {
  const action = staleCommand(session)
  if (action === null) return null
  return <CopyLine command={action.command} />
}

const FIELDS = ['command', 'file_path', 'path', 'pattern', 'url', 'description'] as const

function inputSummary(input: unknown): string {
  if (typeof input !== 'object' || input === null) return ''
  const fields = input as Record<string, unknown>
  for (const field of FIELDS) {
    const value = fields[field]
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

function needsLine(item: InboxItem | null, session: SessionSummary | null): string {
  if (item?.decision) {
    const { decision } = item
    if (decision.kind === 'permission') return `needs permission: ${decision.toolName} ${inputSummary(decision.input)}`.trim()
    if (decision.kind === 'plan') return 'asking you: approve the plan'
    const questions = typeof decision.input === 'object' && decision.input !== null ? (decision.input as { questions?: { question?: unknown }[] }).questions : undefined
    const first = questions?.[0]?.question
    return `asking you: ${typeof first === 'string' ? first : 'a question'}`
  }
  if (item?.ask) return `asking you: ${item.ask}`
  if (session === null) return ''
  const line = session.askLine ?? session.activity
  return session.waitingFor === 'reply' ? `asking you: ${line}` : line
}

function lastLines(message: string | null): string | null {
  if (message === null) return null
  const lines = message.split('\n').filter((line) => line.trim() !== '')
  return lines.length === 0 ? null : lines.slice(0, 2).join('\n')
}

function lineOf({ place, item, session }: Placed): string {
  if (place === 'needs') return needsLine(item, session)
  if (place === 'finished') return lastLines(item?.turn?.lastMessage ?? null) ?? session?.activity ?? ''
  return session?.activity ?? ''
}

export function hrefOf({ item, session }: Placed): string {
  if (session === null && item !== null) return `/inbox?item=${encodeURIComponent(item.id)}`
  return `/terminals/${session?.sessionId ?? ''}`
}

/** One item of a lane: the whole block is the link; the copy line of a quiet session sits under it, outside the link. */
export function LaneItem({ entry, now, selected }: { entry: Placed; now: number; selected: boolean }) {
  const { place, session, item } = entry
  const name = session?.name ?? item?.name ?? 'unknown session'
  const repo = session?.repo ?? item?.repo ?? null
  const subagents = session?.subagents.length ?? 0
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selected])
  const stale = isStale(entry)
  const terminal = terminalHref(session)

  return (
    <div
      ref={ref}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'grid min-w-0 gap-1 border p-2 transition-[border-color,background-color] duration-120 ease-out hover:border-term-line-hi hover:bg-term-panel',
        place === 'needs' && 'border-term-amber',
        place === 'finished' && 'border-term-line',
        place === 'quiet' && 'border-dashed border-term-line',
        selected && 'outline-2 outline-offset-2 outline-term-blue',
      )}
    >
      <Link to={hrefOf(entry)} className="grid min-w-0 gap-0.5 active:translate-y-px">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="min-w-0 truncate font-semibold text-term-fg">
            {place === 'finished' ? (
              <span aria-hidden="true" className="text-term-green">
                ●{' '}
              </span>
            ) : null}
            {name}
          </span>
          <TicketTag ticket={session?.ticket} />
        </span>
        <span
          className={cn(
            'line-clamp-2 min-w-0 whitespace-pre-line break-words text-xs',
            place === 'needs' ? 'text-term-amber' : place === 'quiet' ? 'text-term-dim' : 'text-term-fg2',
          )}
        >
          {lineOf(entry)}
        </span>
        <span className="min-w-0 truncate text-2xs text-term-dim">
          {[repo === null ? null : repoLabel(repo), relativeTime(entry.at, now), subagents > 0 ? `${subagents} ${subagents === 1 ? 'subagent' : 'subagents'}` : null]
            .filter((part) => part !== null)
            .join(' · ')}
        </span>
      </Link>
      {terminal === null ? null : <Link to={terminal} className="text-xs text-term-blue hover:underline">open terminal</Link>}
      {stale && session !== null ? <StaleAction session={session} /> : null}
    </div>
  )
}
