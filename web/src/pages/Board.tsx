import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { Alert } from '../components/Alert'
import { FoldRow } from '../components/board/FoldRow'
import { Lane } from '../components/board/Lane'
import { hrefOf, killNote, LaneItem } from '../components/board/LaneItem'
import { WorkingStrip } from '../components/board/WorkingStrip'
import { KeyHints } from '../components/term/KeyHints'
import { Prompt } from '../components/term/Prompt'
import { useInbox } from '../hooks/useInbox'
import { useDialogOpen } from '../hooks/useDialogOpen'
import { useKeys } from '../hooks/useKeys'
import { useListSelection } from '../hooks/useListSelection'
import { useNow } from '../hooks/useNow'
import { isOutsideWorkspace, useSessions } from '../hooks/useSessions'
import { type LaneItem as Placed, placeSessions } from '../lib/lanes'

// Relative times are read from this clock.
const CLOCK_MS = 5_000
const FINISHED_CAP = 8
const QUIET_CAP = 5
const HINTS = [
  { key: '↑ ↓ j k', label: 'move' },
  { key: 'enter', label: 'open' },
]

/** The board: triage lanes (needs you, finished, gone quiet), the working strip, and the idle and ended rows folded away. */
export function Board() {
  const [all, setAll] = useState(false)
  const [finishedOpen, setFinishedOpen] = useState(false)
  const [quietOpen, setQuietOpen] = useState(false)
  const sessions = useSessions(true)
  const inbox = useInbox()
  const now = useNow(CLOCK_MS)
  const navigate = useNavigate()
  const dialogOpen = useDialogOpen()

  const inboxFailed = inbox.error !== null
  const items = inboxFailed || inbox.isLoading ? null : inbox.items
  // One list for every place, so a session is never in two caches; the toggle only filters, and never Needs you.
  const lanes = useMemo(() => placeSessions(sessions.data ?? [], items, now), [sessions.data, items, now])
  const places = useMemo(() => {
    if (all) return lanes
    const inside = (list: Placed[]) => list.filter((entry) => entry.session === null || !isOutsideWorkspace(entry.session))
    return { ...lanes, working: inside(lanes.working), finished: inside(lanes.finished), quiet: inside(lanes.quiet), idle: inside(lanes.idle), ended: inside(lanes.ended) }
  }, [lanes, all])
  const needs = lanes.needs

  const finished = finishedOpen ? places.finished : places.finished.slice(0, FINISHED_CAP)
  const quiet = quietOpen ? places.quiet : places.quiet.slice(0, QUIET_CAP)
  const walk = useMemo(() => [...needs, ...finished, ...quiet, ...places.working], [needs, finished, quiet, places.working])
  const selection = useListSelection(walk, (entry: Placed) => entry.key)

  useKeys(
    {
      j: selection.next,
      k: selection.prev,
      ArrowDown: selection.next,
      ArrowUp: selection.prev,
      Enter: () => {
        const entry = walk.find((candidate) => candidate.key === selection.selected)
        if (entry) void navigate(hrefOf(entry))
      },
    },
    !dialogOpen,
  )

  const loading = sessions.isPending
  const nothing = sessions.data !== undefined && places.working.length + places.finished.length + places.quiet.length + places.idle.length + places.ended.length === 0 && needs.length === 0

  return (
    <div className="min-w-0 space-y-4">
      <h1 className="sr-only">Board</h1>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Prompt command="board" />
        <label className="flex items-center gap-2 text-xs text-term-dim">
          <input type="checkbox" checked={all} onChange={(event) => setAll(event.target.checked)} className="size-3.5 accent-term-green" />
          show outside workspace
        </label>
      </div>

      {sessions.error === null ? null : (
        <Alert>
          could not load sessions: {sessions.error.message}
          {sessions.data === undefined ? '' : ' (showing the last list)'}
        </Alert>
      )}
      {inboxFailed ? <Alert>Could not load the inbox; needs you shows waiting sessions only</Alert> : null}

      {loading ? (
        <p className="text-sm text-term-dim">loading sessions…</p>
      ) : sessions.data === undefined ? null : nothing ? (
        <div className="space-y-1">
          <p className="text-sm text-term-dim">no sessions in the workspace</p>
          {all ? null : <p className="text-xs text-term-dim">try show outside workspace, top right</p>}
        </div>
      ) : (
        <>
          <KeyHints keys={HINTS} />
          <div className="grid grid-cols-1 items-start gap-3 min-[900px]:grid-cols-[repeat(3,minmax(0,1fr))]">
            <Lane count={needs.length} label="needs you" tone="amber" empty="nothing waiting on you" more={0} onMore={() => undefined} note={killNote(needs)}>
              {needs.map((entry) => (
                <LaneItem key={entry.key} entry={entry} now={now} selected={selection.selected === entry.key} />
              ))}
            </Lane>
            <Lane
              count={places.finished.length}
              label="finished"
              tone="green"
              empty="nothing new"
              more={places.finished.length - finished.length}
              onMore={() => setFinishedOpen(true)}
              note={killNote(finished)}
            >
              {finished.map((entry) => (
                <LaneItem key={entry.key} entry={entry} now={now} selected={selection.selected === entry.key} />
              ))}
            </Lane>
            <Lane
              count={places.quiet.length}
              label="gone quiet · 3 weekdays+"
              tone="dim"
              empty="nothing quiet"
              more={places.quiet.length - quiet.length}
              onMore={() => setQuietOpen(true)}
              note={killNote(quiet)}
            >
              {quiet.map((entry) => (
                <LaneItem key={entry.key} entry={entry} now={now} selected={selection.selected === entry.key} />
              ))}
            </Lane>
          </div>
          <WorkingStrip items={places.working} selected={selection.selected} />
          <div className="space-y-1.5">
            <FoldRow label="idle" items={places.idle} now={now} />
            <FoldRow label="ended" items={places.ended} now={now} />
          </div>
        </>
      )}
    </div>
  )
}
