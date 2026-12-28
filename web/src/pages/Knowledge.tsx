import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { KbKind, KbNote } from '@taskmaster/shared'
import { useId, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { fetchMemory } from '../api/client'
import { Alert } from '../components/Alert'
import { FilterChip, FilterChips } from '../components/FilterChip'
import { MemoryFileView, MemoryPanel } from '../components/kb/MemoryPanel'
import { NoteFeed, type NoteSort, sortNotes } from '../components/kb/NoteFeed'
import { NoteEditor } from '../components/kb/NoteEditor'
import { NoteView } from '../components/kb/NoteView'
import { Prompt } from '../components/term/Prompt'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../components/ui/sheet'
import { GLOSSARY_KEY } from '../hooks/useGlossary'
import { useKb, useKbSearch } from '../hooks/useKb'
import { useNow } from '../hooks/useNow'

const KINDS: KbKind[] = ['gotcha', 'fact', 'decision', 'temp']
const STATUSES: KbNote['status'][] = ['active', 'retired', 'promoted']

type Open = { kind: 'note'; id: string } | { kind: 'memory'; path: string; name: string }

/** A note matches a repo when it names it, or says it is for every repo. */
const inRepo = (note: KbNote, repo: string) => repo === '' || note.when.repos.some((item) => item === '*' || item === repo)

/** The knowledge base: a feed of notes (search, filters, flags), a note in a Sheet, and the memory folders beside it, read-only. */
export function Knowledge() {
  const kb = useKb()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const now = useNow(30_000)
  const searchId = useId()
  const repoId = useId()
  const [query, setQuery] = useState('')
  const [repo, setRepo] = useState('')
  const [kinds, setKinds] = useState<Set<KbKind>>(new Set(KINDS))
  const [statuses, setStatuses] = useState<Set<KbNote['status']>>(new Set(['active']))
  const [sort, setSort] = useState<NoteSort>('confirmed')
  const [open, setOpen] = useState<Open | null>(null)
  const [editing, setEditing] = useState(false)
  const [memoryShown, setMemoryShown] = useState(true)
  const memory = useQuery({ queryKey: ['memory', 'list'], queryFn: fetchMemory })
  const hits = useKbSearch(query, repo === '' ? undefined : repo)

  const repos = useMemo(() => [...new Set(kb.notes.flatMap((note) => note.when.repos))].filter((item) => item !== '*').toSorted(), [kb.notes])
  const searching = query.trim() !== ''
  const rows = useMemo(() => {
    const shown = (note: KbNote) => kinds.has(note.kind) && statuses.has(note.status) && inRepo(note, repo)
    if (searching) {
      // a hit carries its note as it was when searched; the list has the newer one
      return (hits.data ?? []).map((hit) => ({ note: kb.notes.find((note) => note.id === hit.note.id) ?? hit.note, score: hit.score })).filter(({ note }) => shown(note))
    }
    return sortNotes(kb.notes.filter(shown), sort).map((note) => ({ note }))
  }, [hits.data, kb.notes, kinds, repo, searching, sort, statuses])

  const note = open?.kind === 'note' ? kb.notes.find((candidate) => candidate.id === open.id) : undefined
  const close = () => {
    setOpen(null)
    setEditing(false)
  }
  const promote = async (id: string) => {
    await kb.promote(id)
    await queryClient.invalidateQueries({ queryKey: GLOSSARY_KEY })
    void navigate('/glossary?tab=proposals')
  }

  return (
    <div className="min-w-0 space-y-4">
      <h1 className="sr-only">Knowledge</h1>
      <Prompt command="knowledge" />
      {kb.error === null ? null : <Alert>Could not load the knowledge base: {kb.error.message}</Alert>}
      {memory.isError ? <Alert>Could not list the memory folders: {memory.error.message}</Alert> : null}
      {hits.isError ? <Alert>Could not search: {hits.error.message}</Alert> : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label htmlFor={searchId} className="sr-only">Search notes</label>
        <Input id={searchId} type="search" className="w-64" placeholder="Search notes" value={query} onChange={(event) => setQuery(event.target.value)} />
        <label htmlFor={repoId} className="sr-only">Repo</label>
        <select
          id={repoId}
          value={repo}
          onChange={(event) => setRepo(event.target.value)}
          className="h-7 rounded-md border border-input bg-input/20 px-2 font-mono text-xs"
        >
          <option value="">all repos</option>
          {repos.map((item) => (
            <option key={item} value={item}>{item}</option>
          ))}
        </select>
        <FilterChips label="Filter by kind" on={kinds} onChange={(on) => setKinds(new Set(on))}>
          {KINDS.map((kind) => (
            <FilterChip key={kind} value={kind} label={kind} />
          ))}
        </FilterChips>
        <FilterChips label="Filter by status" on={statuses} onChange={(on) => setStatuses(new Set(on))}>
          {STATUSES.map((status) => (
            <FilterChip key={status} value={status} label={status} />
          ))}
        </FilterChips>
        <Button size="sm" variant="ghost" disabled={searching} onClick={() => setSort(sort === 'confirmed' ? 'newest' : 'confirmed')}>
          Sort: {sort === 'confirmed' ? 'last confirmed, oldest first' : 'newest'}
        </Button>
        <Button size="sm" variant="ghost" aria-pressed={memoryShown} className="ml-auto" onClick={() => setMemoryShown(!memoryShown)}>
          {memoryShown ? 'Hide' : 'Show'} memory folders
        </Button>
      </div>
      <div className={memoryShown ? 'grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]' : ''}>
        <div className="min-w-0">
          {kb.isLoading ? (
            <p className="py-3 text-sm text-term-dim">loading…</p>
          ) : (
            <NoteFeed
              rows={rows}
              empty={kb.notes.length === 0}
              scores={kb.scores}
              now={now}
              selectedId={open?.kind === 'note' ? open.id : null}
              onOpen={(id) => {
                setEditing(false)
                setOpen({ kind: 'note', id })
              }}
            />
          )}
          {kb.invalid.length === 0 ? null : (
            <div className="mt-4 border-t border-term-line pt-2">
              <h2 className="mb-1 text-xs font-semibold text-term-red">Invalid files</h2>
              <ul className="flex flex-col gap-1.5">
                {kb.invalid.map((file) => (
                  <li key={`${file.file}\0${file.error}`} className="break-words text-xs text-term-red">
                    <span className="font-mono">{file.file}</span>: {file.error}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        {memoryShown ? (
          <aside className="min-w-0">
            <MemoryPanel
              files={memory.data ?? []}
              selectedPath={open?.kind === 'memory' ? open.path : null}
              onOpen={(file) => {
                setEditing(false)
                setOpen({ kind: 'memory', path: file.path, name: file.name })
              }}
            />
          </aside>
        ) : null}
      </div>
      <Sheet open={open !== null} onOpenChange={(next) => (next ? undefined : close())}>
        <SheetContent className="sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>{open?.kind === 'memory' ? open.name : (note?.title ?? 'Note')}</SheetTitle>
            <SheetDescription>{open?.kind === 'memory' ? 'Memory file, read-only' : 'Knowledge note'}</SheetDescription>
          </SheetHeader>
          {open?.kind === 'memory' ? <MemoryFileView path={open.path} /> : null}
          {open?.kind === 'note' && note === undefined ? <p className="px-6 text-sm text-muted-foreground">This note is gone.</p> : null}
          {note === undefined ? null : editing ? (
            <NoteEditor
              key={note.id}
              note={note}
              onSave={async (patch) => {
                await kb.update(note.id, patch)
                setEditing(false)
              }}
              onCancel={() => setEditing(false)}
            />
          ) : (
            <NoteView note={note} score={kb.scores.get(note.id)} now={now} onConfirm={kb.confirm} onRetire={kb.retire} onPromote={promote} onEdit={() => setEditing(true)} />
          )}
        </SheetContent>
      </Sheet>
    </div>
  )
}
