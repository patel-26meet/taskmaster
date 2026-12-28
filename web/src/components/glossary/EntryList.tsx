import type { GlossaryEntry, GlossaryKind } from '@taskmaster/shared'
import { Plus } from 'lucide-react'
import { useId, useMemo, useRef, useState } from 'react'
import { useDialogOpen } from '../../hooks/useDialogOpen'
import { useKeys } from '../../hooks/useKeys'
import { useListSelection } from '../../hooks/useListSelection'
import { cn } from '../../lib/utils'
import { FilterChip, FilterChips } from '../FilterChip'
import { Button } from '../ui/button'

const KINDS: GlossaryKind[] = ['term', 'rule']

function matches(entry: GlossaryEntry, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  return [entry.slug, entry.term, ...entry.aliases, ...entry.names.map((name) => name.name)].some((text) => text.toLowerCase().includes(needle))
}

interface EntryListProps {
  entries: GlossaryEntry[]
  invalid: { file: string; error: string }[]
  selectedSlug: string | null
  /** `byKeyboard` is true for enter or e, which moves focus into the editor. */
  onSelect: (slug: string, byKeyboard?: boolean) => void
  onNew: () => void
}

/** The entries under a search box and kind chips; retired ones are behind a toggle, files that did not parse are listed at the end. */
export function EntryList({ entries, invalid, selectedSlug, onSelect, onNew }: EntryListProps) {
  const searchId = useId()
  const [query, setQuery] = useState('')
  const [kinds, setKinds] = useState<Set<GlossaryKind>>(new Set(KINDS))
  const [showRetired, setShowRetired] = useState(false)
  const retired = entries.filter((entry) => entry.status === 'retired').length
  const shown = useMemo(
    () => entries.filter((entry) => (showRetired || entry.status === 'active') && kinds.has(entry.kind) && matches(entry, query)),
    [entries, kinds, query, showRetired],
  )
  const searchRef = useRef<HTMLInputElement>(null)
  const selection = useListSelection(shown, (entry) => entry.slug)
  const dialogOpen = useDialogOpen()
  // The opened entry becomes the selection, so a click or a save moves the keyboard's place with it.
  const [seen, setSeen] = useState(selectedSlug)
  if (seen !== selectedSlug) {
    setSeen(selectedSlug)
    selection.select(selectedSlug)
  }
  const current = selection.selected ?? selectedSlug
  const rows = useRef(new Map<string, HTMLButtonElement>())
  // Focus follows the green row, so enter on a focused row opens the row that is green.
  const move = (step: 1 | -1): void | false => {
    if (shown.length === 0) return false
    const at = shown.findIndex((entry) => entry.slug === selection.selected)
    const slug = shown[at < 0 ? 0 : Math.min(Math.max(at + step, 0), shown.length - 1)].slug
    if (slug === selection.selected) return false
    selection.select(slug)
    const row = rows.current.get(slug)
    row?.focus()
    row?.scrollIntoView?.({ block: 'nearest' })
  }

  const bindings: Record<string, () => void | false> = {
    '/': () => searchRef.current?.focus(),
    j: () => move(1),
    k: () => move(-1),
    ArrowDown: () => move(1),
    ArrowUp: () => move(-1),
    Escape: () => {
      if (document.activeElement === searchRef.current) searchRef.current?.blur()
    },
  }
  if (selection.selected !== null) {
    const open = () => onSelect(selection.selected as string, true)
    bindings.Enter = open
    bindings.e = open
  }
  useKeys(bindings, !dialogOpen)

  return (
    <section aria-label="Entries" className="flex min-h-0 min-w-0 flex-col gap-2">
      <header className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-term-fg">Entries</h2>
        <Button size="sm" variant="secondary" onClick={onNew}>
          <Plus aria-hidden="true" />
          New entry
        </Button>
      </header>
      <label htmlFor={searchId} className="sr-only">
        Search entries
      </label>
      <div className="flex items-center gap-2 border border-term-line px-2 focus-within:border-term-line-hi">
        <span aria-hidden="true" className="text-term-green">
          /
        </span>
        <input
          ref={searchRef}
          id={searchId}
          type="search"
          placeholder="Search slug, term, alias, name"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-7 min-w-0 flex-1 bg-transparent text-xs text-term-fg placeholder:text-term-dim"
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FilterChips label="Filter by kind" on={kinds} onChange={(on) => setKinds(new Set(on))}>
          {KINDS.map((kind) => (
            <FilterChip
              key={kind}
              value={kind}
              label={kind}
              count={entries.filter((entry) => entry.kind === kind && (showRetired || entry.status === 'active')).length}
            />
          ))}
        </FilterChips>
        <Button size="sm" variant="ghost" aria-pressed={showRetired} onClick={() => setShowRetired(!showRetired)}>
          {showRetired ? 'Hide' : 'Show'} retired ({retired})
        </Button>
      </div>
      {shown.length === 0 ? (
        <p className="py-3 text-sm text-term-dim">{entries.length === 0 ? 'no entries yet' : 'no entry matches'}</p>
      ) : (
        <ul className="flex flex-col gap-px">
          {shown.map((entry) => {
            const on = entry.slug === current
            return (
              <li key={entry.slug}>
                <button
                  type="button"
                  ref={(node) => {
                    if (node === null) rows.current.delete(entry.slug)
                    else rows.current.set(entry.slug, node)
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter' || event.metaKey || event.ctrlKey || event.altKey) return
                    event.preventDefault()
                    selection.select(entry.slug)
                    onSelect(entry.slug, true)
                  }}
                  aria-current={on ? 'true' : undefined}
                  onClick={() => {
                    selection.select(entry.slug)
                    onSelect(entry.slug)
                  }}
                  className={cn(
                    'flex w-full min-w-0 items-baseline gap-2 px-1.5 py-1 text-left text-xs transition-colors duration-120 ease-out',
                    on ? 'bg-term-green text-term-bg' : 'hover:bg-term-panel',
                    !on && entry.status === 'retired' && 'text-term-dim',
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{entry.term}</span>
                  <span className={cn('shrink-0 font-mono text-2xs', !on && 'text-term-dim')}>{entry.slug}</span>
                  {entry.status === 'retired' ? <span className={cn('shrink-0', !on && 'text-term-dim')}>retired</span> : null}
                  <span className={cn('shrink-0', !on && 'text-term-dim')}>{entry.kind}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {invalid.length === 0 ? null : (
        <div className="mt-2 border-t border-term-line pt-2">
          <h3 className="mb-1 text-xs font-bold text-destructive">Invalid files</h3>
          <ul className="flex flex-col gap-1.5">
            {invalid.map((file) => (
              <li key={`${file.file}\0${file.error}`} className="text-xs text-destructive">
                <span className="font-mono">{file.file}</span>: {file.error}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
