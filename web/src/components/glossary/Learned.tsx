import { useQuery } from '@tanstack/react-query'
import type { GlossaryProposal, Observation } from '@taskmaster/shared'
import { useState } from 'react'
import { Link } from 'react-router'
import { fetchGlossary } from '../../api/client'
import { GLOSSARY_KEY } from '../../hooks/useGlossary'
import { useLearnState } from '../../hooks/useLearn'
import { formatDay } from '../../lib/format'
import { Alert } from '../Alert'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog'
import { Textarea } from '../ui/textarea'

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** "learned from 4 corrections · 3 sessions · 2 repos · 2026-11-02 to 2026-11-20". */
export function learnedHeader(observations: Observation[]): string {
  const sessions = new Set(observations.flatMap((observation) => (observation.sessionId === null ? [] : [observation.sessionId])))
  const repos = new Set(observations.flatMap((observation) => (observation.repo === null ? [] : [observation.repo])))
  const times = observations.map((observation) => observation.at)
  const first = formatDay(Math.min(...times))
  const last = formatDay(Math.max(...times))
  return `learned from ${plural(observations.length, 'correction')} · ${plural(sessions.size, 'session')} · ${plural(repos.size, 'repo')} · ${first === last ? first : `${first} to ${last}`}`
}

/** The header line and the quotes of a lesson; a memory quote names its file, any other links to its session. */
export function LearnedEvidence({ lessonId }: { lessonId: string }) {
  const lesson = useLearnState().state?.lessons.find((candidate) => candidate.id === lessonId)
  if (lesson === undefined || lesson.observations.length === 0) return null
  return (
    <div className="mt-2 text-xs">
      <p className="text-term-amber">{learnedHeader(lesson.observations)}</p>
      <ul aria-label="Quotes" className="mt-1 flex flex-col gap-1.5">
        {lesson.observations.toSorted((a, b) => a.at - b.at).map((observation, index) => (
          <li key={`${observation.ref}-${index}`} className="border-l-2 pl-2">
            <blockquote className="text-sm text-secondary-foreground">{observation.quote}</blockquote>
            <p className="flex flex-wrap gap-x-2 text-2xs text-muted-foreground">
              <time dateTime={new Date(observation.at).toISOString()}>{formatDay(observation.at)}</time>
              {observation.repo === null ? null : <span className="font-mono">{observation.repo}</span>}
              <span>{observation.source}</span>
              {observation.source === 'memory' ? (
                <span className="font-mono">{observation.ref.split('/').at(-1)}</span>
              ) : observation.sessionId === null ? null : (
                <Link to={`/terminals/${encodeURIComponent(observation.sessionId)}`} className="text-term-blue hover:underline">
                  session
                </Link>
              )}
            </p>
          </li>
        ))}
      </ul>
    </div>
  )
}

interface MergeProps {
  proposal: GlossaryProposal
  onClose: () => void
  onMerge: (slug: string, meaning: string) => Promise<unknown>
}

/** Pick one of the active rules, optionally reword its meaning, and the lesson is merged into it. */
export function MergeDialog({ proposal, onClose, onMerge }: MergeProps) {
  const glossary = useQuery({ queryKey: [...GLOSSARY_KEY, 'entries'], queryFn: fetchGlossary })
  const rules = (glossary.data?.entries ?? []).filter((entry) => entry.kind === 'rule' && entry.status === 'active')
  const [slug, setSlug] = useState('')
  const [meaning, setMeaning] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const chosen = rules.find((rule) => rule.slug === slug)

  async function merge() {
    setBusy(true)
    setProblem(null)
    try {
      await onMerge(slug, meaning.trim())
      onClose()
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Merge {proposal.term} into a rule</DialogTitle>
          <DialogDescription>The correction is counted on that rule. You can reword its meaning; leave it empty to keep it.</DialogDescription>
        </DialogHeader>
        {problem === null ? null : <Alert>{problem}</Alert>}
        <label className="flex flex-col gap-1 text-xs font-medium text-secondary-foreground">
          Rule
          <select
            value={slug}
            onChange={(event) => setSlug(event.target.value)}
            className="h-7 border border-term-line bg-term-panel px-2 font-mono text-xs font-normal text-term-fg focus-visible:border-term-line-hi"
          >
            <option value="">pick a rule</option>
            {rules.map((rule) => (
              <option key={rule.slug} value={rule.slug}>
                {rule.slug}
              </option>
            ))}
          </select>
        </label>
        {chosen === undefined ? null : <p className="text-xs text-muted-foreground">Now: {chosen.meaning}</p>}
        <Textarea aria-label="Merged meaning" placeholder="New meaning (optional)" value={meaning} onChange={(event) => setMeaning(event.target.value)} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={busy || slug === ''} onClick={() => void merge()}>
            Merge
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
