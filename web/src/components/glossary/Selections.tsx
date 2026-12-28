import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { GlossaryEntry, GlossarySelection } from '@taskmaster/shared'
import { useState } from 'react'
import { fetchSelections, postMissed } from '../../api/client'
import { GLOSSARY_KEY } from '../../hooks/useGlossary'
import { useSessions } from '../../hooks/useSessions'
import { formatClock } from '../../lib/format'
import { Alert } from '../Alert'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Input } from '../ui/input'

const LIMIT = 100
const selectionsKey = [...GLOSSARY_KEY, 'selections'] as const

function nearMisses(selection: GlossarySelection): [string, number][] {
  return Object.entries(selection.scores)
    .filter(([slug, p]) => !selection.picked.includes(slug) && p >= selection.nearMiss && p < selection.threshold)
    .sort((a, b) => b[1] - a[1])
}

function TermPicker({ selection, entries, onPick }: { selection: GlossarySelection; entries: GlossaryEntry[]; onPick: (slug: string) => void }) {
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const options = entries.filter(
    (entry) =>
      entry.status === 'active' &&
      !selection.picked.includes(entry.slug) &&
      !selection.missed.includes(entry.slug) &&
      (needle === '' || entry.slug.includes(needle) || entry.term.toLowerCase().includes(needle)),
  )
  return (
    <div className="flex flex-col gap-2 rounded-md border bg-card p-2">
      <Input aria-label="Search terms" placeholder="Search terms" value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="flex max-h-40 flex-wrap gap-1 overflow-y-auto">
        {options.length === 0 ? <p className="text-xs text-muted-foreground">No term matches.</p> : null}
        {options.map((entry) => (
          <Button key={entry.slug} type="button" variant="outline" size="xs" className="font-mono" onClick={() => onPick(entry.slug)}>
            {entry.slug}
          </Button>
        ))}
      </div>
    </div>
  )
}

function Row({ selection, entries, sessionName }: { selection: GlossarySelection; entries: GlossaryEntry[]; sessionName: string }) {
  const queryClient = useQueryClient()
  const [picking, setPicking] = useState(false)
  const missed = useMutation({
    mutationFn: (slug: string) => postMissed(selection.id, slug),
    onSuccess: () => {
      setPicking(false)
      return queryClient.invalidateQueries({ queryKey: selectionsKey })
    },
  })
  const near = nearMisses(selection)

  return (
    <li className="flex flex-col gap-1.5 rounded-md border bg-card px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-mono text-xs tabular-nums text-muted-foreground">{formatClock(selection.at)}</span>
        <span className="font-medium">{sessionName}</span>
        <span className="font-mono text-2xs text-muted-foreground">{selection.repo ?? 'outside'}</span>
        <Badge variant="outline">{selection.source}</Badge>
        {selection.delivered === false ? <span className="text-2xs text-state-waiting">not delivered</span> : null}
        <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground">{selection.ms} ms</span>
        {selection.inputTokens === null ? null : (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">{selection.inputTokens.toLocaleString('en-US')} tokens</span>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {selection.picked.length === 0 ? <span className="text-xs text-muted-foreground">nothing picked</span> : null}
        {selection.picked.map((slug) => (
          <Badge key={slug} variant="secondary" className="font-mono">
            {slug}
          </Badge>
        ))}
      </div>
      {near.length === 0 ? null : (
        <ul aria-label="Near misses" className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
          {near.map(([slug, p]) => (
            <li key={slug} className="flex gap-1">
              <span className="font-mono">{slug}</span>
              <span className="font-mono tabular-nums">{p.toFixed(2)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        {selection.missed.length === 0 ? null : (
          <ul aria-label="Missed" className="flex flex-wrap gap-1.5">
            {selection.missed.map((slug) => (
              <li key={slug}>
                <Badge variant="destructive" className="font-mono">
                  {slug}
                </Badge>
              </li>
            ))}
          </ul>
        )}
        <Button type="button" variant="ghost" size="xs" onClick={() => setPicking((open) => !open)}>
          Should have had…
        </Button>
      </div>
      {missed.isError ? <Alert>Could not save: {missed.error.message}</Alert> : null}
      {picking ? <TermPicker selection={selection} entries={entries} onPick={(slug) => missed.mutate(slug)} /> : null}
    </li>
  )
}

/** Recent per-prompt picks, with the terms that nearly made it; Meet marks a term a prompt should have had. */
export function Selections({ entries }: { entries: GlossaryEntry[] }) {
  const selections = useQuery({ queryKey: selectionsKey, queryFn: () => fetchSelections(LIMIT) })
  const sessions = useSessions(true)
  const names = new Map((sessions.data ?? []).map((session) => [session.sessionId, session.name]))

  if (selections.isError) return <Alert>Could not load the selections: {selections.error.message}</Alert>
  if (selections.data === undefined) return <p className="text-sm text-muted-foreground">Loading selections…</p>
  if (selections.data.length === 0) return <p className="py-3 text-sm text-muted-foreground">No prompt has been given terms yet.</p>
  return (
    <ul aria-label="Selections" className="flex flex-col gap-2">
      {selections.data.map((selection) => (
        <Row key={selection.id} selection={selection} entries={entries} sessionName={names.get(selection.sessionId) ?? selection.sessionId.slice(0, 8)} />
      ))}
    </ul>
  )
}
