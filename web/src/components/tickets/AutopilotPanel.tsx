import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { AutopilotAnswer, AutopilotCheck, AutopilotStage } from '@taskmaster/shared'
import { useState } from 'react'
import { Link } from 'react-router'
import { answerAutopilot, fetchAutopilot, startAutopilot } from '../../api/client'
import { useNow } from '../../hooks/useNow'
import { Alert } from '../Alert'
import { GateCard } from '../inbox/GateCard'
import { Button } from '../ui/button'

const REFETCH_MS = 5_000

const STAGE: Record<AutopilotStage, string> = {
  building: 'Building',
  held: 'Held before push',
  reviewing: 'Checking the criteria',
  yourCall: 'Your call',
  fixing: 'Fixing',
  needsYou: 'Needs you',
  finished: 'Finished',
  off: 'Off',
}

interface Props {
  ticketKey: string
  /** Whether the ticket may start a run; a ticket with a run shows the panel either way. */
  eligible: boolean
}

/** The autopilot controls of one ticket: start it with the Autopilot button, or follow the run and answer its open card. */
export function AutopilotPanel({ ticketKey, eligible }: Props) {
  const queryClient = useQueryClient()
  const now = useNow(5_000)
  const [picked, setHold] = useState<boolean | null>(null)
  const [checks, setChecks] = useState<AutopilotCheck[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const [seenDefault, setSeenDefault] = useState<boolean | null>(null)
  const hold = picked ?? seenDefault ?? false
  const query = useQuery({
    queryKey: ['autopilot', ticketKey, hold],
    queryFn: () => fetchAutopilot(ticketKey, hold),
    placeholderData: keepPreviousData,
    retry: false,
    refetchInterval: (state) => (state.state.data?.run != null && state.state.data.run.stage !== 'off' ? REFETCH_MS : false),
  })
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['autopilot', ticketKey] })
  const starting = useMutation({
    mutationFn: () => startAutopilot(ticketKey, hold),
    onMutate: () => {
      setChecks([])
      setProblem(null)
    },
    onSuccess: refresh,
    onError: (error: Error & { checks?: AutopilotCheck[] }) => {
      setChecks((error.checks ?? []).filter((check) => !check.ok))
      setProblem(error.checks === undefined || error.checks.length === 0 ? error.message : null)
    },
  })

  const view = query.data
  if (view === undefined) return null
  if (seenDefault === null) setSeenDefault(view.holdDefault)
  const run = view.run !== null && view.run.stage !== 'off' ? view.run : null
  if (run === null && !eligible) return null
  const answer = async (body: AutopilotAnswer) => {
    await answerAutopilot(ticketKey, body)
    await refresh()
  }

  if (run !== null) {
    return (
      <section aria-label="Autopilot" className="space-y-2">
        <h2 className="text-xs font-bold text-term-dim">Autopilot</h2>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
          <span className="font-bold text-term-fg">{STAGE[run.stage]}</span>
          <span className="text-term-dim">{run.hold ? (run.released ? 'hold before push, released' : 'holds before push') : 'no hold before push'}</span>
          <Link to={`/dispatch/${encodeURIComponent(run.buildDispatchId)}`} className="text-term-blue hover:underline">build session</Link>
          {run.reviewDispatchId === null ? null : <Link to={`/dispatch/${encodeURIComponent(run.reviewDispatchId)}`} className="text-term-blue hover:underline">review session</Link>}
        </div>
        <details className="text-xs">
          <summary className="cursor-pointer text-term-dim">what the session was told</summary>
          <p className="mt-1 break-words whitespace-pre-wrap text-term-fg2">{run.brief}</p>
        </details>
        {run.card === null ? null : <GateCard key={`${run.key}-${String(run.card.at)}`} run={run} now={now} onAnswer={answer} />}
      </section>
    )
  }

  return (
    <section aria-label="Autopilot" className="space-y-2">
      <h2 className="text-xs font-bold text-term-dim">Autopilot</h2>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs text-term-fg2">
          <button
            type="button"
            role="switch"
            aria-checked={hold}
            aria-label="Hold before push"
            className="border border-term-line px-1.5 py-0.5 text-2xs aria-checked:border-term-green aria-checked:text-term-green"
            onClick={() => setHold(!hold)}
          >
            {hold ? 'on' : 'off'}
          </button>
          hold before push
        </label>
        <Button variant="outline" disabled={starting.isPending} onClick={() => starting.mutate()}>Autopilot</Button>
      </div>
      {problem === null ? null : <Alert>{problem}</Alert>}
      {checks.length === 0 ? null : (
        <ul className="grid gap-0.5 text-xs text-term-amber">
          {checks.map((check) => <li key={check.name}>{`${check.name}: ${check.detail}`}</li>)}
        </ul>
      )}
      <details className="text-xs">
        <summary className="cursor-pointer text-term-dim">what the session is told</summary>
        <p className="mt-1 break-words whitespace-pre-wrap text-term-fg2">{view.brief}</p>
      </details>
    </section>
  )
}
