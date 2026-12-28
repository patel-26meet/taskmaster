import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { SessionState, SessionSummary, TerminalRow, WaitingFor } from '@taskmaster/shared'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { closeTerminal, fetchTerminals, openTerminal } from '../api/client'
import { SubagentPanel } from '../components/SubagentPanel'
import { FileReader } from '../components/term/FileReader'
import { FilesPanel, useTerminalFiles } from '../components/term/FilesPanel'
import { Prompt } from '../components/term/Prompt'
import { Spinner } from '../components/term/Spinner'
import { SplitGrid } from '../components/term/SplitGrid'
import { XTerm } from '../components/term/XTerm'
import { useNow } from '../hooks/useNow'
import { useSessions } from '../hooks/useSessions'
import { type Grid, type GridRow, MAX_TILES, hideTile, parseGrid, placeAt, reconcile, setCount, showTile, swapInOrder, tilesOf } from '../lib/gridOrder'
import { readSaved } from '../lib/storage'
import { cn } from '../lib/utils'

const VIEW_KEY = 'taskmaster.terminals.view'
const ENDED_KEY = 'taskmaster.terminals.ended'
const GRID_KEY = 'taskmaster.terminals.grid'
const REFETCH_MS = 10_000
const FULL = 'The grid is full at six. Hide one first, or pick this session from a tile title.'
const CLOCK_MS = 5_000

type View = 'list' | 'grid'

function readView(): View {
  try {
    return readSaved(VIEW_KEY) === 'grid' ? 'grid' : 'list'
  } catch {
    return 'list'
  }
}

function writeView(view: View): void {
  try {
    localStorage.setItem(VIEW_KEY, view)
  } catch {
    // the choice just is not remembered
  }
}

function readEnded(): boolean {
  try {
    return readSaved(ENDED_KEY) === 'true'
  } catch {
    return false
  }
}

function writeEnded(shown: boolean): void {
  try {
    localStorage.setItem(ENDED_KEY, String(shown))
  } catch {
    // the choice just is not remembered
  }
}

function readGrid(): Grid {
  try {
    return parseGrid(JSON.parse(readSaved(GRID_KEY) ?? '[]'))
  } catch {
    return parseGrid(null)
  }
}

function writeGrid(grid: Grid): void {
  try {
    localStorage.setItem(GRID_KEY, JSON.stringify(grid))
  } catch {
    // the grid just is not remembered
  }
}

type Row = TerminalRow & { waiting: WaitingFor | null; activity: SessionState | null }

function overlay(rows: TerminalRow[], sessions: SessionSummary[] | undefined): Row[] {
  const byId = new Map((sessions ?? []).map((s) => [s.sessionId, s]))
  return rows.map((row) => {
    const live = row.sessionId === null ? undefined : byId.get(row.sessionId)
    const activity = row.state !== 'live' || live === undefined ? null : live.state
    return { ...row, activity, waiting: live === undefined ? row.waitingFor : live.state === 'waiting' ? live.waitingFor : null }
  })
}

// Every word of the query must appear in the row's title, repo, ticket, branch, model or ids.
function matches(row: Row, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const text = [row.title, row.repo, row.ticket, row.branch, row.model, row.sessionId, row.id].filter((part) => part != null).join(' ').toLowerCase()
  return words.every((word) => text.includes(word))
}

function Waiting({ row }: { row: Row }) {
  return row.waiting === null ? null : <span className="text-term-amber">{row.waiting}</span>
}

/** The mark before a title: a spinner while the turn runs, amber while it waits for Meet, a hollow dot when it is quiet. */
function Mark({ row }: { row: Row }) {
  if (row.activity === 'working') return <Spinner />
  if (row.activity === 'waiting' || row.waiting !== null) return <span className="text-term-amber" title="waiting">●</span>
  if (row.activity === null) return <span className="text-term-dim/50" title={row.state}>·</span>
  return <span className="text-term-dim" title="quiet">○</span>
}

function RowButton({ row, selected, onOpen }: { row: Row; selected: boolean; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-current={selected ? 'true' : undefined}
      className={cn('flex w-full min-w-0 flex-col gap-0.5 border-l-2 px-2 py-1 text-left text-sm', selected ? 'border-term-green bg-term-line/40' : 'border-transparent hover:bg-term-line/20')}
    >
      <span className="flex min-w-0 gap-2">
        <span aria-hidden="true" data-testid={`mark-${row.id}`} data-activity={row.activity ?? row.state} className="w-3 shrink-0 text-center"><Mark row={row} /></span>
        <span className={cn('truncate font-bold', row.activity === 'working' ? 'text-term-blue' : row.activity === null ? 'text-term-fg2' : undefined)}>{row.title}</span>
      </span>
      <span className="flex flex-wrap gap-x-2 pl-5 text-xs text-term-dim">
        {row.activity === 'working' ? <span className="text-term-blue">working</span> : null}
        <span>{row.repo}</span>
        <span>{row.ticket ?? row.branch}</span>
        <span>{row.model}</span>
        <Waiting row={row} />
      </span>
    </button>
  )
}

function CloseRow({ row, selected }: { row: Row; selected: boolean }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [asking, setAsking] = useState(false)
  const close = useMutation({
    mutationFn: () => closeTerminal(row.id),
    onSuccess: async () => {
      setAsking(false)
      await queryClient.invalidateQueries({ queryKey: ['terminals'] })
      if (selected) void navigate('/terminals')
    },
    onError: () => setAsking(false),
  })
  const buttonClass = 'border border-term-line px-1.5 text-xs text-term-dim disabled:opacity-50'
  return (
    <span className="flex shrink-0 items-center gap-1 px-1 text-xs">
      {close.isError ? <span className="text-term-amber">{close.error.message}</span> : null}
      {asking ? (
        <>
          <span className="text-term-amber">stop and close?</span>
          <button type="button" disabled={close.isPending} onClick={() => close.mutate()} className={buttonClass}>yes</button>
          <button type="button" onClick={() => setAsking(false)} className={buttonClass}>no</button>
        </>
      ) : (
        <button type="button" aria-label={`close ${row.title}`} disabled={close.isPending} onClick={() => (row.state === 'live' ? setAsking(true) : close.mutate())} className={buttonClass}>×</button>
      )}
    </span>
  )
}

// Picking an ended session resumes it at once; the ref keeps StrictMode's second effect from resuming twice.
function Reopen({ sessionId }: { sessionId: string }) {
  const navigate = useNavigate()
  const open = useMutation({ mutationFn: () => openTerminal(sessionId), onSuccess: ({ dispatchId }) => void navigate(`/terminals/${dispatchId}`, { replace: true }) })
  const { mutate } = open
  const started = useRef(false)
  useEffect(() => {
    if (started.current) return
    started.current = true
    mutate()
  }, [mutate])
  if (!open.isError) return <p className="p-3 text-sm text-term-dim">opening…</p>
  return (
    <div className="space-y-2 p-3">
      <p className="text-sm text-term-amber">{open.error.message}</p>
      <button type="button" onClick={() => mutate()} className="border border-term-line px-2 py-1 text-xs text-term-green">try again</button>
    </div>
  )
}

function Body({ row }: { row: Row }) {
  if (row.state === 'vscode') return <p className="p-3 text-sm text-term-dim">{row.note ?? 'running in another terminal; it opens here once it ends there'}</p>
  if (row.sessionId === null) return <p className="p-3 text-sm text-term-dim">{row.engine === 'cursor' ? 'reply in the dispatch chat to continue in Cursor' : 'no session to open yet'}</p>
  return <Reopen sessionId={row.sessionId} />
}

export function Terminals() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [saved, setSaved] = useState<View>(readView)
  const view: View = id === undefined ? saved : 'list'
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [showEnded, setShowEnded] = useState(readEnded)
  const [stored, setGrid] = useState(readGrid)
  const [solo, setSolo] = useState<string | null>(null)
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [query, setQuery] = useState('')
  const [dropOver, setDropOver] = useState<string | null>(null)
  const dragging = useRef<string | null>(null)
  const [params, setParams] = useSearchParams()
  const openPath = params.get('file')
  const rows = useQuery({ queryKey: ['terminals'], queryFn: fetchTerminals, refetchInterval: REFETCH_MS }).data
  const sessions = useSessions(true).data
  const all = overlay(rows ?? [], sessions).sort((a, b) => b.updatedAt - a.updatedAt)
  const live = all.filter((row) => row.state === 'live')
  const liveIds = live.map((row) => row.id)
  const facts = rows === undefined ? undefined : JSON.stringify(rows.map((r): GridRow => ({ id: r.id, live: r.state === 'live', joins: r.dispatchId !== null })))
  const grid = useMemo(() => (facts === undefined ? stored : reconcile(stored, JSON.parse(facts) as GridRow[])), [stored, facts])
  const byId = new Map(live.map((row) => [row.id, row]))
  const { shown: onScreen, parked } = tilesOf(grid, liveIds)
  const tiles = (solo !== null && onScreen.includes(solo) ? [solo] : onScreen).map((tileId) => byId.get(tileId)!)
  const chips = [...live].sort((a, b) => (a.id < b.id ? -1 : 1))
  const waitingOff = live.filter((row) => row.waiting !== null && !onScreen.includes(row.id)).length
  const searching = query.trim() !== ''
  const shown = (showEnded || searching ? all : all.filter((row) => row.state !== 'ended')).filter((row) => matches(row, query))
  const rest = shown.filter((row) => row.state !== 'live')

  if (grid !== stored) setGrid(grid)
  useEffect(() => writeGrid(grid), [grid])

  useEffect(() => {
    if (menuFor === null) return
    const close = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || e.target.closest('[data-tile-menu]') === null) setMenuFor(null)
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [menuFor])

  function change(next: Grid, keepSolo = false) {
    setNote('')
    setMenuFor(null)
    if (!keepSolo) setSolo(null)
    setGrid(next)
  }

  function swapTiles(from: string | null, onto: string) {
    setDropOver(null)
    dragging.current = null
    if (from === null || from === onto) return
    change({ ...grid, on: swapInOrder(grid.on, from, onto), seen: grid.seen.includes(from) ? grid.seen : [...grid.seen, from] })
  }

  function toggleChip(rowId: string) {
    if (onScreen.includes(rowId)) return change(hideTile(grid, rowId))
    const next = showTile(grid, liveIds, rowId)
    if (next === null) return setNote(FULL)
    change(next)
  }

  function placeHere(rowId: string, at: string) {
    change(placeAt(grid, rowId, at), true)
    setSolo((now) => (now === at ? rowId : now))
  }

  function pick(next: View) {
    setSaved(next)
    writeView(next)
    if (next === 'grid' && id !== undefined) void navigate('/terminals')
  }

  function toggleEnded() {
    writeEnded(!showEnded)
    setShowEnded(!showEnded)
  }

  function openInList(rowId: string) {
    pick('list')
    void navigate(`/terminals/${rowId}`)
  }

  const selected = id === undefined ? undefined : all.find((row) => row.id === id || row.sessionId === id)
  const now = useNow(CLOCK_MS)
  const session = selected?.sessionId == null ? undefined : sessions?.find((s) => s.sessionId === selected.sessionId)
  const subagents = session?.subagents ?? []
  const files = useTerminalFiles(selected?.id).data ?? []
  const closeFile = useCallback(() => setParams({}, { replace: true }), [setParams])
  const pane =
    id === undefined ? <p className="p-3 text-sm text-term-dim">pick a session</p>
    : selected === undefined || selected.state === 'live' ? <XTerm key={id} id={id} focused />
    : <Body key={selected.id} row={selected} />

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="sr-only">Terminals</h1>
        <Prompt command="terminals" />
        <div className="flex flex-wrap items-center gap-1 text-xs">
          <input
            type="search"
            aria-label="search terminals"
            placeholder="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('')
            }}
            className="mr-2 w-44 border border-term-line bg-transparent px-2 py-0.5 text-term-fg2 placeholder:text-term-dim focus:border-term-green focus:outline-none"
          />
          {view === 'grid' && live.length > 0 ? (
            <span className="mr-2 flex items-center">
              <span className="mr-2 text-term-dim">tiles</span>
              {Array.from({ length: MAX_TILES }, (_, i) => i + 1).map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-label={`${n} ${n === 1 ? 'tile' : 'tiles'}`}
                  aria-pressed={grid.count === n}
                  onClick={() => change(setCount(grid, n))}
                  className={cn('-ml-px border px-2 py-0.5', grid.count === n ? 'relative border-term-green text-term-green' : 'border-term-line text-term-dim')}
                >
                  {n}
                </button>
              ))}
            </span>
          ) : null}
          <button
            type="button"
            aria-pressed={showEnded}
            onClick={toggleEnded}
            className={cn('border px-2 py-0.5', showEnded ? 'border-term-green text-term-green' : 'border-term-line text-term-dim')}
          >
            show ended
          </button>
          {(['list', 'grid'] as const).map((name) => (
            <button
              key={name}
              type="button"
              aria-pressed={view === name}
              onClick={() => pick(name)}
              className={cn('border px-2 py-0.5', view === name ? 'border-term-green text-term-green' : 'border-term-line text-term-dim')}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      {rows === undefined ? <p className="text-sm text-term-dim">loading…</p> : null}
      {rows !== undefined && all.length === 0 && id === undefined ? (
        <p className="text-sm text-term-dim">No sessions yet. Start one from <Link to="/dispatch" className="text-term-green underline">Dispatch</Link>.</p>
      ) : null}
      {(all.length > 0 || id !== undefined) && view === 'list' ? (
        <div className="grid min-w-0 gap-3 md:h-[calc(100dvh-7rem)] md:grid-cols-[20rem_1fr] md:grid-rows-[minmax(0,1fr)]">
          <ul className="min-w-0 space-y-px md:overflow-y-auto">
            {searching && shown.length === 0 ? <li className="px-2 py-1 text-sm text-term-dim">no session matches “{query.trim()}”</li> : null}
            {shown.map((row) => (
              <li key={row.id} className="flex items-start">
                <div className="min-w-0 flex-1"><RowButton row={row} selected={selected?.id === row.id} onOpen={() => void navigate(`/terminals/${row.id}`)} /></div>
                <CloseRow row={row} selected={selected?.id === row.id} />
              </li>
            ))}
          </ul>
          <div className="flex h-[70vh] min-h-0 min-w-0 gap-3 md:h-full">
            <div className="relative h-full min-w-0 flex-1 overflow-hidden border border-term-line">
              {pane}
              {selected === undefined || openPath === null ? null : (
                <FileReader key={openPath} id={selected.id} path={openPath} shown={files.find((f) => f.path === openPath)?.shown ?? openPath} onClose={closeFile} />
              )}
            </div>
            {selected === undefined || (files.length === 0 && subagents.length === 0) ? null : (
              <div className="hidden h-full w-[260px] shrink-0 flex-col gap-3 lg:flex">
                <FilesPanel key={selected.id} id={selected.id} now={now} openPath={openPath} onOpen={(path) => setParams({ file: path })} />
                {session === undefined || subagents.length === 0 ? null : (
                  <div className="min-h-0 flex-1">
                    <SubagentPanel key={session.sessionId} sessionId={session.sessionId} subagents={subagents} now={now} />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      ) : null}
      {all.length > 0 && view === 'grid' ? (
        <div className="space-y-3">
          <div className="flex h-[calc(100dvh-7rem)] min-h-[30rem] flex-col gap-3">
            {live.length === 0 ? <p className="text-sm text-term-dim">No session is live.</p> : (
              <div data-testid="tray" className="flex shrink-0 flex-wrap items-center gap-1.5 text-xs">
                <span className="mr-1 text-term-dim">
                  live {live.length}
                  {waitingOff > 0 ? <span className="text-term-amber"> · {waitingOff} waiting off screen</span> : null}
                </span>
                {chips.filter((row) => matches(row, query)).map((row) => {
                  const place = onScreen.includes(row.id) ? 'on' : parked.includes(row.id) ? 'parked' : 'off'
                  return (
                    <span
                      key={row.id}
                      draggable
                      onDragStart={(e) => {
                        dragging.current = row.id
                        e.dataTransfer?.setData('text/plain', row.id)
                      }}
                      onDragEnd={() => {
                        dragging.current = null
                        setDropOver(null)
                      }}
                      className="inline-flex max-w-64"
                    >
                      <button
                        type="button"
                        data-testid={`chip-${row.id}`}
                        data-place={place}
                        aria-pressed={place === 'on'}
                        title={`${row.title} · ${place === 'on' ? 'on screen: click to hide' : place === 'parked' ? 'parked by the tile count: click to show' : 'off the grid: click to show'}`}
                        onClick={() => toggleChip(row.id)}
                        className={cn(
                          'inline-flex min-w-0 items-baseline gap-1.5 border px-2 py-0.5',
                          place === 'parked' && 'border-dashed',
                          place === 'on' ? 'border-term-green bg-term-green/10 text-term-green'
                          : row.waiting !== null ? 'border-term-amber text-term-amber'
                          : place === 'parked' ? 'border-term-line-hi text-term-fg2' : 'border-term-line text-term-dim',
                        )}
                      >
                        <span aria-hidden="true" className="w-3 shrink-0 text-center"><Mark row={row} /></span>
                        <span className="truncate">{row.title}</span>
                      </button>
                    </span>
                  )
                })}
              </div>
            )}
            {note === '' ? null : <p role="status" className="shrink-0 text-xs text-term-amber">{note}</p>}
            {live.length > 0 && tiles.length === 0 ? <p className="text-sm text-term-dim">Nothing on the grid. Click a chip above to show its terminal.</p> : null}
            {tiles.length === 0 ? null : (
              <div className="min-h-0 flex-1">
                <SplitGrid cols={tiles.length === 1 ? 1 : tiles.length === 2 || tiles.length === 4 ? 2 : 3}>
                  {tiles.map((row) => (
                    <div
                      key={row.id}
                      data-testid={`tile-${row.id}`}
                      onClick={() => setFocusedId(row.id)}
                      onDoubleClick={() => openInList(row.id)}
                      onDragOver={(e) => {
                        if (dragging.current === null) return
                        e.preventDefault()
                        setDropOver(row.id)
                      }}
                      onDragLeave={() => setDropOver((now) => (now === row.id ? null : now))}
                      onDrop={(e) => {
                        e.preventDefault()
                        swapTiles(dragging.current, row.id)
                      }}
                      className={cn('relative flex min-h-0 min-w-0 flex-col overflow-hidden border', dropOver === row.id ? 'border-term-green' : row.waiting === null ? 'border-term-line' : 'border-term-amber')}
                    >
                      <div
                        data-testid={`drag-${row.id}`}
                        draggable
                        onDragStart={(e) => {
                          dragging.current = row.id
                          e.dataTransfer?.setData('text/plain', row.id)
                        }}
                        onDragEnd={() => {
                          dragging.current = null
                          setDropOver(null)
                        }}
                        className="flex min-w-0 cursor-grab items-baseline gap-2 border-b border-term-line-hi bg-term-line px-2 py-1 text-xs active:cursor-grabbing"
                      >
                        <span aria-hidden="true" data-testid={`mark-${row.id}`} data-activity={row.activity ?? row.state} className="w-3 shrink-0 text-center"><Mark row={row} /></span>
                        <button
                          type="button"
                          aria-label={`replace ${row.title}`}
                          aria-expanded={menuFor === row.id}
                          title={`${row.title} · show another session here`}
                          onClick={(e) => {
                            e.stopPropagation()
                            setMenuFor(menuFor === row.id ? null : row.id)
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                          className="flex min-w-0 items-baseline gap-1 font-bold text-term-green hover:underline"
                        >
                          <span className="truncate">{row.title}</span>
                          <span aria-hidden="true" className="shrink-0">▾</span>
                        </button>
                        <span className="min-w-0 shrink-[10] truncate text-term-dim">{row.repo}</span>
                        <span className="ml-auto shrink-0"><Waiting row={row} /></span>
                        <span
                          draggable={false}
                          className="flex shrink-0 cursor-default items-center gap-1"
                          onClick={(e) => e.stopPropagation()}
                          onDoubleClick={(e) => e.stopPropagation()}
                          onPointerDown={(e) => e.stopPropagation()}
                        >
                          <button type="button" aria-label={`${solo === row.id ? 'back from' : 'solo'} ${row.title}`} title="show only this tile, or go back" onClick={() => setSolo(solo === row.id ? null : row.id)} className={cn('border px-1.5', solo === row.id ? 'border-term-green text-term-green' : 'border-term-line-hi text-term-fg2')}>
                            {solo === row.id ? 'back' : 'solo'}
                          </button>
                          <button type="button" aria-label={`hide ${row.title}`} title="take off the grid; the session keeps running" onClick={() => change(hideTile(grid, row.id))} className="border border-term-line-hi px-1.5 text-term-fg2">hide</button>
                          <CloseRow row={row} selected={false} />
                        </span>
                      </div>
                      {menuFor !== row.id ? null : (
                        <div data-tile-menu role="menu" aria-label={`show here instead of ${row.title}`} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} className="absolute top-7 left-2 z-30 flex max-h-[calc(100%-2.5rem)] max-w-[calc(100%-1rem)] min-w-60 flex-col overflow-y-auto border border-term-line-hi bg-term-panel text-xs">
                          <span className="border-b border-term-line px-2 py-1 text-term-dim">show here instead</span>
                          {chips.filter((other) => other.id !== row.id).map((other) => (
                            <button key={other.id} type="button" role="menuitem" onClick={() => placeHere(other.id, row.id)} className="flex items-baseline gap-1.5 px-2 py-1 text-left text-term-fg2 hover:bg-term-line hover:text-term-green">
                              <span aria-hidden="true" className="w-3 shrink-0 text-center"><Mark row={other} /></span>
                              <span className="truncate">{other.title}</span>
                              <span className="ml-auto shrink-0 pl-2 text-term-dim">{onScreen.includes(other.id) ? 'swap' : parked.includes(other.id) ? 'parked' : ''}</span>
                            </button>
                          ))}
                          {chips.length === 1 ? <span className="px-2 py-1 text-term-dim">no other live session</span> : null}
                        </div>
                      )}
                      <div className="min-h-0 flex-1"><XTerm id={row.id} focused={focusedId === row.id} /></div>
                    </div>
                  ))}
                </SplitGrid>
              </div>
            )}
          </div>
          {rest.length > 0 ? (
            <ul className="max-h-64 space-y-px overflow-y-auto">
              {rest.map((row) => (
                <li key={row.id} data-testid={`row-${row.id}`} className="flex items-start">
                  <div className="min-w-0 flex-1"><RowButton row={row} selected={false} onOpen={() => openInList(row.id)} /></div>
                  <CloseRow row={row} selected={false} />
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
