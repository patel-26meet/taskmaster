import type { FinishedOutcome, InboxItem } from '@taskmaster/shared'
import { useState } from 'react'
import { Link } from 'react-router'
import { formatDuration } from '../../lib/format'
import { cn } from '../../lib/utils'
import { Alert } from '../Alert'
import { Button } from '../ui/button'
import { CardShell, useAction } from './parts'

const OUTCOME: Record<FinishedOutcome, { label: string; tone: string }> = {
  done: { label: 'Done', tone: 'text-term-green' },
  failures: { label: 'Failures', tone: 'text-term-amber' },
  badly: { label: 'Went badly', tone: 'text-term-red' },
}

const SHOWN_LINES = 4

export interface SeenCardProps {
  item: InboxItem
  now: number
  highlighted: boolean
  selected?: boolean
  onSeen: (id: string) => Promise<unknown>
  onGone: () => void
}

/** A session that finished its turn: how it went, what it changed, and a way to open it or dismiss it. */
export function FinishedCard({ item, now, highlighted, selected, onSeen, onGone }: SeenCardProps) {
  const act = useAction(onGone)
  const [all, setAll] = useState(false)
  const { turn, outcome } = item
  const lines = (turn?.lastMessage ?? '').split('\n')
  const long = lines.length > SHOWN_LINES
  const files = turn?.filesEdited ?? []
  const run = turn?.endedAt == null ? null : turn.endedAt - turn.startedAt
  const chip = outcome === null ? null : OUTCOME[outcome]
  return (
    <CardShell
      item={item}
      now={now}
      highlighted={highlighted}
      selected={selected}
      gone={act.gone}
      actions={
        <>
          {item.sessionId === null ? null : (
            <Button size="sm" variant="outline" asChild>
              <Link to={`/terminals/${encodeURIComponent(item.sessionId)}`} data-key="o">[o] open session</Link>
            </Button>
          )}
          <Button size="sm" variant="ghost" data-key="s" disabled={act.busy} onClick={() => void act.run(() => onSeen(item.id))}>
            [s] mark seen
          </Button>
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-term-dim">
        {chip === null ? null : <span className={cn('text-2xs font-bold', chip.tone)}>{chip.label}</span>}
        {item.branch === null ? null : <span>{item.branch}</span>}
        {run === null ? null : <span className="tabular-nums">{formatDuration(run)}</span>}
        {item.model === null ? null : <span>{item.model}</span>}
      </div>
      {act.problem === null ? null : <Alert>{act.problem}</Alert>}
      {turn?.lastMessage == null ? null : (
        <p className="text-sm whitespace-pre-wrap break-words text-term-fg2">
          {(all ? lines : lines.slice(0, SHOWN_LINES)).join('\n')}
          {long && !all ? (
            <>
              {' '}
              <button type="button" className="text-xs text-term-dim underline" onClick={() => setAll(true)}>
                more
              </button>
            </>
          ) : null}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-term-dim">
        {files.length === 0 ? null : <span title={files.join('\n')}>{`${files.length} ${files.length === 1 ? 'file' : 'files'} edited`}</span>}
        {(turn?.commits ?? []).map((commit) => (
          <span key={`${commit.sha}${commit.message}`}>
            <span>{commit.sha?.slice(0, 7) ?? 'commit'}</span> {commit.message}
          </span>
        ))}
        {turn?.pushed ? <span>pushed</span> : null}
      </div>
    </CardShell>
  )
}
