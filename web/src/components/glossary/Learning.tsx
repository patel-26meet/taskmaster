import type { LearnRun, Lesson } from '@taskmaster/shared'
import { LoaderCircle } from 'lucide-react'
import { useState } from 'react'
import { useLearnLive, useLearnState, useLessonActions } from '../../hooks/useLearn'
import { formatClock, formatDay, formatTokens } from '../../lib/format'
import { Alert } from '../Alert'
import { Button } from '../ui/button'

const cost = (usd: number) => (usd > 0 && usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`)

function LastRun({ run }: { run: LearnRun | null }) {
  if (run === null) return <p className="text-sm text-term-dim">No run yet. The first run reads the whole ledger; start it with Run now.</p>
  return (
    <p className="text-xs tabular-nums">
      <span className="text-muted-foreground">last run </span>
      {formatDay(run.at)} {formatClock(run.at)}
      {run.ok ? <span className="text-term-green"> ok</span> : <span className="text-destructive"> failed: {run.reason ?? 'no reason given'}</span>}
      <span className="text-muted-foreground">
        {' '}
        · {run.candidates} candidates · {run.observed} observed · {run.proposed} proposed · {formatTokens(run.inputTokens)} in, {formatTokens(run.outputTokens)} out · {cost(run.costUsd)}
      </span>
    </p>
  )
}

// A lesson waits when it was seen in two places, or stated as a standing rule, and is not proposed yet.
function isWaiting(lesson: Lesson): boolean {
  const origins = new Set(lesson.observations.map((observation) => observation.sessionId ?? observation.ref))
  return lesson.status === 'watching' && lesson.slug === null && (origins.size >= 2 || lesson.observations.some((observation) => observation.standing))
}

const GROUPS: { title: string; pick: (lesson: Lesson) => boolean; canReject: boolean; canRestore?: boolean }[] = [
  { title: 'open as a proposal', pick: (lesson) => lesson.status === 'proposed', canReject: false },
  { title: 'waiting to be proposed', pick: isWaiting, canReject: true },
  { title: 'watching', pick: (lesson) => lesson.status === 'watching' && !isWaiting(lesson), canReject: true },
  { title: 'became a rule', pick: (lesson) => lesson.status === 'approved', canReject: false },
  { title: 'covered by a rule', pick: (lesson) => lesson.status === 'covered', canReject: false },
  { title: 'not a rule', pick: (lesson) => lesson.status === 'rejected', canReject: false, canRestore: true },
]

/** What the learner has done and keeps: its last run, a button to run it, and every lesson by status. */
export function Learning() {
  useLearnLive()
  const { state, error, isLoading } = useLearnState()
  const actions = useLessonActions()
  const [problem, setProblem] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)

  async function attempt(action: () => Promise<unknown>) {
    setProblem(null)
    try {
      await action()
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure))
    }
  }

  async function runNow() {
    setStarting(true)
    await attempt(actions.run)
    setStarting(false)
  }

  if (error !== null && state === undefined) return <Alert>Could not load the learner: {error.message}</Alert>
  if (state === undefined) return <p className="py-3 text-sm text-term-dim">{isLoading ? 'loading…' : ''}</p>
  const busy = state.running || starting

  return (
    <div className="flex flex-col gap-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <LastRun run={state.lastRun} />
        <Button size="sm" variant="secondary" disabled={busy || !state.enabled} onClick={() => void runNow()}>
          {busy ? <LoaderCircle aria-hidden className="animate-spin" /> : null}
          {busy ? 'Running…' : 'Run now'}
        </Button>
      </div>
      {state.enabled ? null : <p className="text-xs text-muted-foreground">The learner is off.</p>}
      {problem === null ? null : <Alert>{problem}</Alert>}
      {state.lessons.length === 0 ? <p className="text-sm text-term-dim">No lessons yet.</p> : null}
      {GROUPS.map((group) => {
        const lessons = state.lessons.filter(group.pick).toSorted((a, b) => b.observations.length - a.observations.length || b.updatedAt - a.updatedAt)
        if (lessons.length === 0) return null
        return (
          <section key={group.title} aria-label={group.title}>
            <h3 className="text-xs font-semibold text-muted-foreground">
              {group.title} <span className="font-mono tabular-nums">{lessons.length}</span>
            </h3>
            <ul className="mt-1 divide-y divide-term-line border-y border-term-line">
              {lessons.map((lesson) => (
                <li key={lesson.id} className="flex items-baseline gap-3 py-1 text-xs">
                  <span className="min-w-0 flex-1 break-words">{lesson.text}</span>
                  {lesson.slug === null ? null : <span className="font-mono text-2xs text-muted-foreground">{lesson.slug}</span>}
                  <span className="whitespace-nowrap tabular-nums text-muted-foreground">
                    {lesson.observations.length} {lesson.observations.length === 1 ? 'time' : 'times'}
                  </span>
                  {group.canReject ? (
                    <Button size="xs" variant="ghost" onClick={() => void attempt(() => actions.notARule(lesson.id))}>
                      not a rule
                    </Button>
                  ) : null}
                  {group.canRestore === true ? (
                    <Button size="xs" variant="ghost" onClick={() => void attempt(() => actions.restore(lesson.id))}>
                      undo
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        )
      })}
    </div>
  )
}
