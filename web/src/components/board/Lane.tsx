import { type ReactNode, useId } from 'react'
import { Bracket } from '../term/Bracket'

/** One lane of the board: a section named by its bracket head; the items come as children, `+ N more` expands them in place. */
export function Lane({ count, label, tone, empty, more, onMore, note = null, children }: {
  count: number
  label: string
  tone: 'amber' | 'green' | 'dim'
  empty: string
  more: number
  onMore: () => void
  note?: string | null
  children: ReactNode
}) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className="grid min-w-0 content-start gap-2">
      <h2 id={headingId} aria-label={`${count} ${label}`} className="min-w-0 truncate text-sm">
        <Bracket count={count} label={label} tone={tone} />
      </h2>
      {note === null ? null : <p className="text-2xs text-term-dim">{note}</p>}
      {count === 0 ? <p className="text-xs text-term-dim">{empty}</p> : children}
      {more > 0 ? (
        <button type="button" onClick={onMore} className="justify-self-start text-xs text-term-dim transition-colors duration-120 ease-out hover:text-term-fg active:translate-y-px">
          + {more} more
        </button>
      ) : null}
    </section>
  )
}
