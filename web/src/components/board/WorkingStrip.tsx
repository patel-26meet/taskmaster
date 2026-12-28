import { Link } from 'react-router'
import type { LaneItem } from '../../lib/lanes'
import { cn } from '../../lib/utils'
import { Bracket } from '../term/Bracket'
import { Spinner } from '../term/Spinner'
import { TicketTag } from '../tickets/TicketTag'

/** One line per working session: spinner, name, activity. */
export function WorkingStrip({ items, selected }: { items: readonly LaneItem[]; selected: string | null }) {
  if (items.length === 0) return null
  return (
    <section aria-label="working" className="grid min-w-0 gap-1.5 border-t border-term-line pt-2.5">
      <h2 className="text-sm">
        <Bracket count={items.length} label="working" tone="blue" />
      </h2>
      <ul className="grid min-w-0 gap-x-4 gap-y-1 text-xs text-term-fg2 min-[900px]:grid-cols-[repeat(3,minmax(0,1fr))]">
        {items.map(({ key, session }) => (
          <li key={key} aria-current={selected === key ? 'true' : undefined} className={cn('min-w-0', selected === key && 'outline-2 outline-offset-2 outline-term-blue')}>
            <Link to={`/terminals/${session?.sessionId ?? ''}`} className="flex min-w-0 gap-1.5 transition-colors duration-120 ease-out hover:text-term-fg">
              <Spinner />
              <span className="min-w-0 max-w-[50%] shrink-0 truncate text-term-fg">{session?.name}</span>
              <TicketTag ticket={session?.ticket} />
              <span className="min-w-0 truncate">{session?.activity}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}
