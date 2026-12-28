import { useState } from 'react'
import { useNavigate } from 'react-router'
import { StartForm } from '../components/dispatch/StartForm'
import { StateWord, enginesOf, titleOf } from '../components/dispatch/parts'
import { Bracket } from '../components/term/Bracket'
import { KeyHints } from '../components/term/KeyHints'
import { Prompt } from '../components/term/Prompt'
import { useDispatches } from '../hooks/useDispatch'
import { useKeys } from '../hooks/useKeys'
import { useListSelection } from '../hooks/useListSelection'
import { useSessions } from '../hooks/useSessions'
import { useNow } from '../hooks/useNow'
import { relativeTime } from '../lib/format'
import { cn } from '../lib/utils'

const CLOCK_MS = 1_000

/** Everything started from here, newest first, and the Start form. Route `/dispatch`. */
export function Dispatch() {
  const dispatches = useDispatches()
  const now = useNow(CLOCK_MS)
  const navigate = useNavigate()
  const sessions = useSessions(true).data
  const [starting, setStarting] = useState(false)
  const list = dispatches ?? []
  const selection = useListSelection(list, (item) => item.id)
  const running = list.filter((item) => item.status === 'running' || item.status === 'starting').length

  useKeys({
    n: () => {
      if (starting) document.querySelector<HTMLElement>('[data-start-title]')?.focus()
      else setStarting(true)
    },
    j: selection.next,
    ArrowDown: selection.next,
    k: selection.prev,
    ArrowUp: selection.prev,
    Enter: () => {
      if (selection.selected === null) return false
      void navigate(`/dispatch/${selection.selected}`)
    },
  })

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="sr-only">Dispatch</h1>
        <Prompt command="dispatch" />
        <button type="button" className="text-xs text-term-green active:translate-y-px" onClick={() => setStarting(true)}>[n] new</button>
      </div>
      {starting ? <StartForm onClose={() => setStarting(false)} /> : null}
      {dispatches === undefined ? <p className="text-sm text-term-dim">loading…</p> : null}
      {dispatches !== undefined && list.length === 0 ? <p className="text-sm text-term-dim">nothing started yet · [n] new</p> : null}
      {list.length > 0 ? (
        <section className="space-y-1">
          <Bracket count={running} label="running" tone={running > 0 ? 'blue' : 'dim'} />
          <ul>
            {list.map((item) => {
              const selected = selection.selected === item.id
              const title = titleOf(item, sessions)
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    ref={(node) => { if (selected) node?.scrollIntoView?.({ block: 'nearest' }) }}
                    className={cn(
                      'block w-full px-2 py-1 text-left text-xs transition-colors duration-[120ms] active:translate-y-px',
                      selected ? 'bg-term-green text-term-bg' : 'hover:bg-term-panel',
                    )}
                    onClick={() => void navigate(`/dispatch/${item.id}`)}
                  >
                    <span className="flex flex-wrap items-baseline gap-x-3">
                      <span className="w-16 shrink-0"><StateWord status={item.status} plain={selected} /></span>
                      <span className={cn('min-w-0 break-words', title.fromBrief ? cn('font-normal', !selected && 'text-term-dim') : 'font-bold')}>{title.text}</span>
                      <span className={selected ? '' : 'text-term-fg2'}>{item.repo}</span>
                      {item.extraRepos.length === 0 ? null : <span className={selected ? '' : 'text-term-dim'}>{`+${item.extraRepos.length} repos`}</span>}
                      <span className={selected ? '' : 'text-term-dim'}>{enginesOf(item)}</span>
                      <span className={cn('ml-auto tabular-nums', selected ? '' : 'text-term-dim')}>{relativeTime(item.updatedAt, now)}</span>
                    </span>
                    {item.drift.length === 0 ? null : <span className={cn('block pl-[4.75rem]', selected ? '' : 'text-term-red')}>branch drift</span>}
                    {item.status === 'failed' && item.error !== null ? <span className={cn('block pl-[4.75rem] break-words', selected ? '' : 'text-term-dim')}>{item.error}</span> : null}
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      ) : null}
      <KeyHints keys={[{ key: 'j/k', label: 'move' }, { key: 'enter', label: 'open' }, { key: 'n', label: 'new' }]} />
    </div>
  )
}
