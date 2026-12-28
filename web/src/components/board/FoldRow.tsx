import { ChevronRight } from 'lucide-react'
import { Link } from 'react-router'
import { relativeTime } from '../../lib/format'
import { repoLabel } from '../../lib/group'
import type { LaneItem } from '../../lib/lanes'
import { Bracket } from '../term/Bracket'
import { TicketTag } from '../tickets/TicketTag'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'

/** `[N idle]` or `[N ended]`, closed until opened; inside, one compact line per session. */
export function FoldRow({ label, items, now }: { label: string; items: readonly LaneItem[]; now: number }) {
  if (items.length === 0) return null
  return (
    <Collapsible>
      <CollapsibleTrigger className="group/fold flex items-center gap-1.5 text-sm transition-colors duration-120 ease-out hover:text-term-fg active:translate-y-px">
        <ChevronRight aria-hidden="true" className="size-3 text-term-dim group-data-[state=open]/fold:rotate-90" />
        <Bracket count={items.length} label={label} tone="dim" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="mt-1 grid min-w-0 gap-0.5 text-xs">
          {items.map(({ key, session, at }) => (
            <li key={key}>
              <Link to={`/terminals/${session?.sessionId ?? ''}`} className="flex min-w-0 gap-3 text-term-fg2 transition-colors duration-120 ease-out hover:text-term-fg">
                <span className="min-w-0 truncate">{session?.name}</span>
                <TicketTag ticket={session?.ticket} />
                <span className="ml-auto flex min-w-0 max-w-[60%] gap-1 text-term-dim">
                  {session ? <span className="min-w-0 truncate">{repoLabel(session.repo)}</span> : null}
                  <span className="shrink-0">{session ? '· ' : ''}{relativeTime(at, now)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}
