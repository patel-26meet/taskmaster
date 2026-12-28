import { useQuery } from '@tanstack/react-query'
import type { GlossaryProposal } from '@taskmaster/shared'
import { useState } from 'react'
import { fetchProposalCosts } from '../../api/client'
import { useLessonActions } from '../../hooks/useLearn'
import { GLOSSARY_KEY } from '../../hooks/useGlossary'
import { formatClock, formatDay } from '../../lib/format'
import { renderEntryLine } from '../../lib/glossary'
import { Alert } from '../Alert'
import { LearnedEvidence, MergeDialog } from './Learned'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog'
import { Textarea } from '../ui/textarea'

interface ProposalsProps {
  proposals: GlossaryProposal[]
  existing: string[]
  onApprove: (file: string) => Promise<unknown>
  onEdit: (proposal: GlossaryProposal) => void
  onReject: (file: string, reason: string) => Promise<unknown>
}

const n = (value: number) => value.toLocaleString('en-US')

/** What a proposal does to the block each session starts with, per repo of its scope; nothing is shown when the server cannot say. */
function Cost({ file }: { file: string }) {
  const costs = useQuery({ queryKey: [...GLOSSARY_KEY, 'proposal-costs'], queryFn: fetchProposalCosts })
  const rows = costs.data?.[file]
  if (rows === undefined || rows.length === 0) return null
  return (
    <div className="mt-2 text-xs">
      <p className="text-muted-foreground">What it costs in the block each session starts with (cap {n(rows[0]?.cap ?? 0)}):</p>
      <ul aria-label="Block cost" className="mt-1 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 tabular-nums">
        {rows.map((row) => (
          <li key={row.repo} className="contents">
            <span className="break-words font-mono">{row.repo === '' ? 'outside the workspace' : row.repo === '.' ? 'workspace root' : row.repo}</span>
            <span>
              {n(row.before)} → {n(row.after)}{' '}
              {row.pushedOut.length > 0 ? (
                <span className="text-state-waiting">pushes out {row.pushedOut.map((slug) => `"${slug}"`).join(', ')}</span>
              ) : !row.fits ? (
                <span className="text-destructive">over the cap</span>
              ) : !row.inBlock ? (
                <span className="text-muted-foreground">not in the start block</span>
              ) : (
                <span className="text-term-green">
                  fits{row.alreadyCut > 0 ? ` · ${row.alreadyCut} ${row.alreadyCut === 1 ? 'term' : 'terms'} already cut` : ''}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The proposals, oldest first: who proposed each, the evidence, and the line it would add. */
export function Proposals({ proposals, existing, onApprove, onEdit, onReject }: ProposalsProps) {
  const [rejecting, setRejecting] = useState<GlossaryProposal | null>(null)
  const [reason, setReason] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [merging, setMerging] = useState<GlossaryProposal | null>(null)
  const lessons = useLessonActions()
  const queue = proposals.toSorted((a, b) => a.proposedAt - b.proposedAt)

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true)
    setProblem(null)
    try {
      await action()
      return true
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      setBusy(false)
    }
  }

  function cancelReject() {
    setRejecting(null)
    setReason('')
    setProblem(null)
  }

  async function confirmReject() {
    if (rejecting === null) return
    if (await run(() => onReject(rejecting.file, reason.trim()))) {
      cancelReject()
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {problem === null || rejecting !== null ? null : <Alert>{problem}</Alert>}
      {queue.length === 0 ? <p className="py-3 text-sm text-muted-foreground">No proposals waiting.</p> : null}
      <ul className="flex flex-col gap-3">
        {queue.map((proposal) => (
          <li key={proposal.file} className="rounded-md border bg-card p-3">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <h3 className="text-sm font-semibold">{proposal.term}</h3>
              <span className="font-mono text-2xs text-muted-foreground">{proposal.slug}</span>
              {existing.includes(proposal.slug) ? <span className="text-xs text-state-waiting">updates {proposal.slug}</span> : null}
              <span className="text-xs text-muted-foreground">
                {proposal.lesson === undefined ? <>from <span className="font-mono">{proposal.proposedBy.repo ?? 'outside the workspace'}</span></> : null}
                {proposal.proposedBy.agentType === null ? null : (
                  <>
                    {' '}
                    by <span className="font-mono">{proposal.proposedBy.agentType}</span>
                  </>
                )}
              </span>
              <time className="ml-auto text-xs tabular-nums text-muted-foreground" dateTime={new Date(proposal.proposedAt).toISOString()}>
                {formatDay(proposal.proposedAt)} {formatClock(proposal.proposedAt)}
              </time>
            </div>
            {proposal.evidence === null ? null : <blockquote className="mt-2 border-l-2 pl-3 text-sm text-secondary-foreground">{proposal.evidence}</blockquote>}
            <pre className="mt-2 rounded-sm bg-background px-2 py-1.5 font-mono text-xs/relaxed break-words whitespace-pre-wrap">
              {renderEntryLine({ ...proposal, status: 'active' }, null)}
            </pre>
            {proposal.lesson === undefined ? null : <LearnedEvidence lessonId={proposal.lesson} />}
            <Cost file={proposal.file} />
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" disabled={busy} onClick={() => void run(() => onApprove(proposal.file))}>
                Approve
              </Button>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => onEdit(proposal)}>
                Edit then approve
              </Button>
              {proposal.lesson === undefined ? (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRejecting(proposal)}>
                  Reject
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => setMerging(proposal)}>
                    Merge into…
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => lessons.notARule(proposal.lesson ?? ''))}>
                    Not a rule
                  </Button>
                </>
              )}
            </div>
            {proposal.lesson === undefined ? null : <p className="mt-1.5 text-2xs text-muted-foreground">Not a rule: this correction will not be proposed again.</p>}
          </li>
        ))}
      </ul>
      {merging === null ? null : (
        <MergeDialog proposal={merging} onClose={() => setMerging(null)} onMerge={(slug, meaning) => lessons.merge(merging.lesson ?? '', slug, meaning)} />
      )}
      <Dialog open={rejecting !== null} onOpenChange={(open) => !open && cancelReject()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reject {rejecting?.term}</DialogTitle>
            <DialogDescription>The reason is optional; it goes into the ledger with the rejection.</DialogDescription>
          </DialogHeader>
          {problem === null ? null : <Alert>{problem}</Alert>}
          <Textarea aria-label="Reason" value={reason} onChange={(event) => setReason(event.target.value)} />
          <DialogFooter>
            <Button variant="ghost" onClick={cancelReject}>
              Cancel
            </Button>
            <Button variant="destructive" disabled={busy} onClick={() => void confirmReject()}>
              Reject proposal
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
