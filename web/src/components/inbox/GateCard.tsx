import type { AutopilotAnswer, AutopilotCardKind, AutopilotRun } from '@taskmaster/shared'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { relativeTime } from '../../lib/format'
import { cn } from '../../lib/utils'
import { Alert } from '../Alert'
import { Button } from '../ui/button'
import { Textarea } from '../ui/textarea'
import { Markdown } from './Markdown'
import { HIGHLIGHT } from './parts'

const NAME: Record<AutopilotCardKind, string> = {
  held: 'Held before push',
  yourCall: 'Your call',
  needsYou: 'Needs you',
  finished: 'Finished',
}

export interface GateCardProps {
  run: AutopilotRun
  now: number
  onAnswer: (answer: AutopilotAnswer) => Promise<unknown>
  highlighted?: boolean
  selected?: boolean
}

/** An autopilot gate: what the run needs from Meet, with the answers it takes. It has no expiry; it stays until answered. */
export function GateCard({ run, now, onAnswer, highlighted = false, selected = false }: GateCardProps) {
  const card = run.card
  const navigate = useNavigate()
  const ref = useRef<HTMLElement>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [reply, setReply] = useState('')
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView?.({ block: 'center' })
  }, [highlighted])
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selected])
  if (card === null) return null

  const send = async (answer: AutopilotAnswer): Promise<boolean> => {
    setBusy(true)
    setProblem(null)
    try {
      await onAnswer(answer)
      return true
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      setBusy(false)
    }
  }
  const press = (label: string, answer: AutopilotAnswer, variant: 'default' | 'outline' | 'ghost' = 'outline') => (
    <Button size="sm" variant={variant} disabled={busy} onClick={() => void send(answer)}>{label}</Button>
  )
  const terminal = (
    <Button size="sm" variant="outline" asChild>
      <Link to={`/dispatch/${encodeURIComponent(card.dispatchId)}`}>Open the terminal</Link>
    </Button>
  )
  const toggle = (id: string) => setTicked((before) => {
    const next = new Set(before)
    if (!next.delete(id)) next.add(id)
    return next
  })

  let body: ReactNode = null
  let actions: ReactNode = null
  if (card.kind === 'held') {
    body = card.text === null ? null : <Markdown text={card.text} />
    actions = (
      <>
        {press('Release', { action: 'release' }, 'default')}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setNote(note ?? '')}>Send back</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void send({ action: 'takeOver' }).then((ok) => ok && void navigate(`/dispatch/${encodeURIComponent(run.buildDispatchId)}`))}>
          Take over
        </Button>
      </>
    )
  } else if (card.kind === 'yourCall') {
    const criteria = card.criteria
    const picked = [...(criteria ?? []).filter((line, at) => !line.met && ticked.has(`c${at}`)).map((line) => line.text), ...card.findings.filter((_, at) => ticked.has(`f${at}`))]
    const pick = (id: string, text: string, tag?: string) => (
      <label key={id} className="flex items-start gap-2 text-sm text-term-fg2">
        <input type="checkbox" className="mt-1" checked={ticked.has(id)} onChange={() => toggle(id)} />
        <span className="min-w-0 break-words">{tag === undefined ? null : <span className="mr-1.5 text-2xs font-bold text-term-red">{tag}</span>}{text}</span>
      </label>
    )
    body = (
      <>
        <div className="space-y-1">
          <h3 className="text-xs font-bold text-term-dim">Success criteria</h3>
          {criteria === null ? (
            <p className="text-sm text-term-amber">{card.reason ?? 'The criteria check did not finish.'}</p>
          ) : (
            criteria.map((line, at) =>
              line.met ? (
                <p key={at} className="text-sm break-words text-term-fg2"><span className="mr-1.5 text-2xs font-bold text-term-green">met</span>{line.text}</p>
              ) : (
                pick(`c${at}`, line.text, 'not met')
              ),
            )
          )}
        </div>
        <div className="space-y-1">
          <h3 className="text-xs font-bold text-term-dim">Code review findings</h3>
          {card.findings.length === 0 ? <p className="text-sm text-term-fg2">No findings</p> : card.findings.map((text, at) => pick(`f${at}`, text))}
        </div>
      </>
    )
    actions = (
      <>
        {criteria === null ? press('Run the check again', { action: 'rerunCriteria' }, 'default') : null}
        <Button size="sm" variant="default" disabled={busy || picked.length === 0} onClick={() => void send({ action: 'fix', picked })}>Fix the ticked</Button>
        {press('Fix none', { action: 'fixNone' })}
        {terminal}
      </>
    )
  } else if (card.kind === 'needsYou') {
    body = (
      <>
        {card.reason === null ? null : <p className="text-sm text-term-amber">{card.reason}</p>}
        {card.text === null ? null : <Markdown text={card.text} />}
        <div className="flex items-start gap-2">
          <Textarea aria-label="Reply" placeholder="Reply to the session" value={reply} onChange={(event) => setReply(event.target.value)} className="min-h-8" />
          <Button size="sm" variant="default" disabled={busy || reply.trim() === ''} onClick={() => void send({ action: 'reply', text: reply.trim() }).then((ok) => ok && setReply(''))}>Send</Button>
        </div>
      </>
    )
    actions = (
      <>
        {terminal}
        {press('Take off autopilot', { action: 'takeOff' }, 'ghost')}
      </>
    )
  } else {
    body = card.text === null ? null : <Markdown text={card.text} />
    actions = press('Done', { action: 'dismiss' }, 'default')
  }

  const finished = card.kind === 'finished'
  return (
    <article
      ref={ref}
      data-item={`gate:${run.key}`}
      tabIndex={-1}
      data-highlighted={highlighted}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'flex flex-col gap-2 border px-3.5 py-3',
        finished ? 'border-term-line [--fade-to:var(--line)]' : 'border-term-amber [--fade-to:var(--amber)]',
        highlighted && HIGHLIGHT,
        selected && 'outline-2 outline-offset-2 outline-term-blue',
      )}
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h2 className="text-sm font-bold break-words text-term-fg">
          <Link to={`/tickets/${encodeURIComponent(run.key)}`} className="mr-2 text-term-blue hover:underline">{run.key}</Link>
          {run.summary}
        </h2>
        <span className={cn('text-2xs font-bold', finished ? 'text-term-green' : 'text-term-amber')}>{NAME[card.kind]}</span>
        <time className="ml-auto text-xs tabular-nums text-term-dim" dateTime={new Date(card.at).toISOString()}>
          {relativeTime(card.at, now)}
        </time>
      </div>
      {problem === null ? null : <Alert>{problem}</Alert>}
      {body}
      {note === null ? null : (
        <div className="flex items-start gap-2">
          <Textarea aria-label="Note" placeholder="What to change" value={note} onChange={(event) => setNote(event.target.value)} className="min-h-8" />
          <Button size="sm" variant="default" disabled={busy || note.trim() === ''} onClick={() => void send({ action: 'sendBack', note: note.trim() })}>Send</Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">{actions}</div>
    </article>
  )
}
