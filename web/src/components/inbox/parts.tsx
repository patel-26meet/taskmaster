import type { InboxItem, SessionSummary } from '@taskmaster/shared'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { focusSession } from '../../api/client'
import { relativeTime } from '../../lib/format'
import { repoLabel } from '../../lib/group'
import { cn } from '../../lib/utils'
import { Alert } from '../Alert'
import { Button } from '../ui/button'

const GONE_MS = 2_000

/** Runs one write for a card: busy while it runs, its message when it fails; a 409 ("answered elsewhere") or a 404 ("already gone") lets the card leave. */
export function useAction(onGone: () => void) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [gone, setGone] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy(true)
    setProblem(null)
    try {
      await action()
    } catch (error) {
      const status = (error as { status?: number }).status
      if (status === 409 || status === 404) {
        setGone(status === 409 ? 'answered elsewhere' : 'already gone')
        timer.current = setTimeout(onGone, GONE_MS)
      } else {
        setProblem(error instanceof Error ? error.message : String(error))
      }
    } finally {
      setBusy(false)
    }
  }
  return { busy, problem, gone, run }
}

/** Brings the session's terminal forward; the `claude --resume` line is shown, with a copy, whenever the server gives one. */
export function TerminalButton({ sessionId }: { sessionId: string | null }) {
  const [fallback, setFallback] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  if (sessionId === null) return null
  const go = async () => {
    setProblem(null)
    try {
      setFallback((await focusSession(sessionId)).fallback)
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
    }
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(fallback ?? '')
      setCopied(true)
    } catch {
      setProblem('Could not copy')
    }
  }
  return (
    <>
      <Button size="sm" variant="outline" data-key="t" onClick={() => void go()}>
        [t] go to terminal
      </Button>
      {fallback === null ? null : (
        <span className="flex items-center gap-1.5">
          <code className="border border-term-line bg-term-panel px-1.5 py-0.5 text-2xs">{fallback}</code>
          <Button size="xs" variant="ghost" onClick={() => void copy()}>
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </span>
      )}
      {problem === null ? null : <span className="basis-full"><Alert>{problem}</Alert></span>}
    </>
  )
}

const DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9']

/** Whether an asks card has a reply box in place of Go to terminal: a dispatch's, or a background session's. */
export function asksReplies(item: InboxItem, sessions: SessionSummary[] | undefined): boolean {
  const kind = item.sessionId === null ? undefined : sessions?.find((candidate) => candidate.sessionId === item.sessionId)?.kind
  return item.dispatchId !== null || kind === 'background'
}

/**
 * The keys a card shows a button for; the page binds only these, so a key never fires for a button that is not there.
 * `sessions` is undefined while the list loads, when an asks card shows neither box nor terminal button.
 */
export function cardKeys(item: InboxItem, sessions: SessionSummary[] | undefined): string[] {
  const terminal = item.sessionId === null ? [] : ['t']
  switch (item.kind) {
    case 'permission':
    case 'plan':
      return ['y', 'n', ...terminal]
    case 'question':
      return [...DIGITS, 'Enter', ...terminal]
    case 'finished':
      return ['s', ...(item.sessionId === null ? [] : ['o']), ...terminal]
    case 'asks':
      return ['m', 's', ...(asksReplies(item, sessions) || (item.dispatchId === null && sessions === undefined) ? [] : terminal)]
    case 'proposal':
    case 'gate':
      return []
  }
}

/** `n` goes to the reason or feedback box instead of denying, since a reason is required. Returns false when a digit or Enter finds nothing to press. */
export function pressCardKey(id: string, key: string): void | false {
  const card = [...document.querySelectorAll<HTMLElement>('[data-item]')].find((node) => node.dataset.item === id)
  if (key === 'n') {
    const box = card?.querySelector<HTMLElement>('[data-reason]')
    if (box) return box.focus()
  }
  const button = card?.querySelector<HTMLButtonElement>(`[data-key="${key}"]`)
  if (!button) return false
  if ((key === 'Enter' || /^\d$/.test(key)) && button.disabled) return false
  button.click()
}

/** A highlighted card's border: --line-hi, fading back to the card's own colour; under reduced motion it keeps its own colour. */
export const HIGHLIGHT = 'motion-safe:border-term-line-hi motion-safe:animate-term-fade'

interface ShellProps {
  item: InboxItem
  now: number
  highlighted: boolean
  selected?: boolean
  gone?: string | null
  children: ReactNode
  /** Buttons that go beside "Go to terminal". */
  actions?: ReactNode
  /** False when a reply box stands in for "Go to terminal". */
  terminal?: boolean
}

/** The frame of a card: who it is from, how old it is, what it holds, and the buttons. */
export function CardShell({ item, now, highlighted, selected = false, gone = null, children, actions, terminal = true }: ShellProps) {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView?.({ block: 'center' })
  }, [highlighted])
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selected])
  const decision = item.kind !== 'finished'
  return (
    <article
      ref={ref}
      data-item={item.id}
      tabIndex={-1}
      data-highlighted={highlighted}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'flex flex-col gap-2 border px-3.5 py-3',
        decision ? 'border-term-amber [--fade-to:var(--amber)]' : 'border-term-line [--fade-to:var(--line)]',
        highlighted && HIGHLIGHT,
        selected && 'outline-2 outline-offset-2 outline-term-blue',
      )}
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h2 className={cn('text-sm font-bold break-words', decision ? 'text-term-amber' : 'text-term-fg')}>{item.name ?? item.sessionId}</h2>
        {item.repo === null ? null : <span className="text-2xs text-term-dim">{repoLabel(item.repo)}</span>}
        {item.agentType === null ? null : <span className="text-2xs text-term-amber">{item.agentType}</span>}
        <time className="ml-auto text-xs tabular-nums text-term-dim" dateTime={new Date(item.at).toISOString()}>
          {relativeTime(item.at, now)}
        </time>
      </div>
      {gone !== null ? <p role="status" className="text-sm text-term-amber">{gone}</p> : children}
      <div className="flex flex-wrap items-center gap-2">
        {gone !== null ? null : actions}
        {terminal ? <TerminalButton sessionId={item.sessionId} /> : null}
      </div>
    </article>
  )
}
