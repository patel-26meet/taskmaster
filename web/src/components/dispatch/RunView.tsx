import { keepPreviousData, useQuery } from '@tanstack/react-query'
import type { DispatchRun } from '@taskmaster/shared'
import { useEffect, useEffectEvent } from 'react'
import { fetchDispatchRows } from '../../api/client'
import { useSession } from '../../hooks/useSession'
import { useTranscript } from '../../hooks/useTranscript'
import { TranscriptView } from '../TranscriptView'

const CURSOR_POLL_MS = 3_000
const BOX = 'min-h-0 overflow-hidden border border-term-line'
const FIXED = `h-96 ${BOX}`
// TranscriptView needs a definite height to scroll; a short Cursor run takes its content's.
const COMPACT_ROWS = 8

function ClaudeRun({ sessionId }: { sessionId: string }) {
  const { session, error, removed, reconnects } = useSession(sessionId)
  const hasTranscript = session !== undefined && session.transcriptPath !== null
  const transcript = useTranscript(sessionId, hasTranscript && !removed, session?.transcriptBytes)
  const readAgain = useEffectEvent(() => void transcript.refresh())
  useEffect(() => {
    if (reconnects > 0) readAgain()
  }, [reconnects])

  if (transcript.page === undefined) {
    const gone = session === undefined && error !== null
    const words = transcript.problem ?? (gone ? `transcript not available (session ${sessionId.slice(0, 8)})` : session !== undefined && !hasTranscript ? 'no messages yet' : 'loading…')
    return <p className="text-xs text-term-dim">{words}</p>
  }
  return (
    <div className={FIXED}>
      <TranscriptView
        rows={transcript.page.rows}
        hasEarlier={transcript.page.nextBefore !== null}
        onLoadEarlier={() => void transcript.loadEarlier()}
        loading={transcript.loadingEarlier}
      />
    </div>
  )
}

function CursorRun({ dispatchId, run }: { dispatchId: string; run: DispatchRun }) {
  const rows = useQuery({
    // endedAt in the key reads the log once more when the run ends, for the rows written after the last poll.
    queryKey: ['dispatch', dispatchId, 'rows', run.n, run.endedAt],
    queryFn: () => fetchDispatchRows(dispatchId, run.n),
    placeholderData: keepPreviousData,
    refetchInterval: run.endedAt === null ? CURSOR_POLL_MS : false,
  })
  if (rows.data === undefined) return <p className="text-xs text-term-dim">{rows.error === null ? 'loading…' : rows.error.message}</p>
  if (rows.data.length === 0) return <p className="text-xs text-term-dim">no messages yet</p>
  return (
    <div className={rows.data.length > COMPACT_ROWS ? FIXED : BOX}>
      <TranscriptView rows={rows.data} hasEarlier={false} onLoadEarlier={() => {}} />
    </div>
  )
}

/** One run of started work under its `[run n · engine · reason]` head: a Claude run is its session's transcript, a Cursor run its output log. */
export function RunView({ dispatchId, run, continued = false }: { dispatchId: string; run: DispatchRun; continued?: boolean }) {
  return (
    <section className="min-w-0 space-y-1.5">
      <h2 className="text-xs font-bold text-term-fg2">{`[run ${run.n} · ${run.engine}${run.reason === null || run.outcome === 'fellBack' ? '' : ` · ${run.reason}`}]`}</h2>
      {continued ? <p className="text-xs text-term-dim">continues above</p> : run.engine === 'cursor' ? <CursorRun dispatchId={dispatchId} run={run} /> : run.sessionId === null ? <p className="text-xs text-term-dim">starting…</p> : <ClaudeRun sessionId={run.sessionId} />}
    </section>
  )
}
