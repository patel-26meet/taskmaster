import { Fragment } from 'react'
import type { KbFlag, KbKind, KbNote, KbScore } from '@taskmaster/shared'
import { relativeTime } from '../../lib/format'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table'

export type NoteSort = 'confirmed' | 'newest'

export const KIND_TEXT: Record<KbKind, string> = {
  gotcha: 'text-term-amber',
  fact: 'text-term-blue',
  decision: 'text-term-green',
  temp: 'text-term-dim',
}

export const FLAG_TEXT: Record<KbFlag, string> = {
  noise: 'text-term-amber',
  quiet: 'text-term-dim',
  used: 'text-term-green',
}

export const FLAG_HINT: Record<KbFlag, string> = {
  noise: 'shown often, almost never opened: narrow its tags',
  quiet: 'not shown or opened in 60 days: candidate to retire',
  used: 'opened at least once',
}

/** What a note shows at a glance: `no why` (no reason, or a blank one) and the flags of its scorecard. */
export function flagsOf(note: KbNote, score: KbScore | undefined): string[] {
  const flags: string[] = score?.flags ?? []
  return note.why === null || note.why.trim() === '' ? [...flags, 'no why'] : flags
}

/** "shown 22 · opened 9 · confirmed 2" (the counts are of sessions, and of confirms). */
export function scoreLine(score: KbScore | undefined): string {
  return score === undefined ? '' : `shown ${score.shown} · opened ${score.opened} · confirmed ${score.confirmed}`
}

export function sortNotes(notes: KbNote[], sort: NoteSort): KbNote[] {
  return notes.toSorted((a, b) => (sort === 'confirmed' ? a.lastConfirmedAt - b.lastConfirmedAt : b.createdAt - a.createdAt) || a.id.localeCompare(b.id))
}

interface NoteFeedProps {
  /** The rows in the order to show; a `score` makes the feed a list of search hits. */
  rows: { note: KbNote; score?: number }[]
  /** Whether the knowledge base has no note at all (nothing to filter), to tell that from a filter that matches none. */
  empty?: boolean
  scores: Map<string, KbScore>
  now: number
  selectedId: string | null
  onOpen: (id: string) => void
}

const byLine = (note: KbNote) => [note.createdBy.repo, note.createdBy.agentType, note.createdBy.model].filter((part) => part !== null).join(' · ')

/** The notes as a table, one row each; a click or Enter on a row opens it. */
export function NoteFeed({ rows, empty = false, scores, now, selectedId, onOpen }: NoteFeedProps) {
  const searching = rows.some((row) => row.score !== undefined)
  if (rows.length === 0) {
    if (!empty) return <p className="py-3 text-sm text-term-dim">no note matches</p>
    return (
      <div className="min-w-0 space-y-1 border border-dashed border-term-line-hi px-4 py-6 text-sm">
        <p className="text-term-fg2">No notes yet. Sessions add them when something fails for a non-obvious reason.</p>
        <p className="break-words text-term-dim">Add one: <code className="text-term-green">taskmaster kb add</code></p>
      </div>
    )
  }
  return (
    <Table className="table-fixed">
      <TableHeader>
        <TableRow>
          <TableHead className="w-[30%] whitespace-normal text-term-dim">Title</TableHead>
          {searching ? <TableHead className="whitespace-normal text-term-dim">Score</TableHead> : null}
          <TableHead className="w-20 whitespace-normal text-term-dim">Kind</TableHead>
          <TableHead className="whitespace-normal text-term-dim">Repos</TableHead>
          <TableHead className="whitespace-normal text-term-dim">Tags</TableHead>
          <TableHead className="whitespace-normal text-term-dim">Created by</TableHead>
          <TableHead className="w-72 whitespace-normal text-term-dim">Used</TableHead>
          <TableHead className="whitespace-normal text-term-dim">Last confirmed</TableHead>
          <TableHead className="whitespace-normal text-term-dim">Flags</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(({ note, score }) => (
          <TableRow
            key={note.id}
            tabIndex={0}
            data-state={note.id === selectedId ? 'selected' : undefined}
            onClick={() => onOpen(note.id)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onOpen(note.id)
            }}
            className="cursor-pointer border-term-line focus-visible:-outline-offset-2 hover:bg-term-panel data-[state=selected]:bg-term-panel"
          >
            <TableCell className="whitespace-normal break-words font-medium text-term-fg">
              {note.title}
              {note.status === 'active' ? null : <span className="ml-2 text-term-dim">{note.status}</span>}
            </TableCell>
            {searching ? <TableCell className="whitespace-normal font-mono tabular-nums text-term-fg2">{score?.toFixed(2)}</TableCell> : null}
            <TableCell className={`whitespace-normal font-bold ${KIND_TEXT[note.kind]}`}>{note.kind}</TableCell>
            <TableCell className="whitespace-normal break-words font-mono text-term-dim">{note.when.repos.map((repo, index) => (
                <Fragment key={repo}>
                  {index === 0 ? '' : ', '}
                  {repo.split('/').map((part, at) => (at === 0 ? part : <Fragment key={at}>/<wbr />{part}</Fragment>))}
                </Fragment>
              ))}</TableCell>
            <TableCell className="whitespace-normal break-words text-term-dim">{note.tags.join(', ')}</TableCell>
            <TableCell className="whitespace-normal break-words text-term-dim">{byLine(note)}</TableCell>
            <TableCell className="whitespace-nowrap tabular-nums text-term-dim">{scoreLine(scores.get(note.id))}</TableCell>
            <TableCell className="whitespace-normal tabular-nums text-term-dim">{relativeTime(note.lastConfirmedAt, now)}</TableCell>
            <TableCell className="whitespace-normal">
              <span className="flex flex-wrap gap-x-2">
                {flagsOf(note, scores.get(note.id)).map((flag) => (
                  <span key={flag} title={FLAG_HINT[flag as KbFlag]} className={FLAG_TEXT[flag as KbFlag] ?? 'text-term-amber'}>{flag}</span>
                ))}
              </span>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}
