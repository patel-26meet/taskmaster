import type { KbFlag, KbNote, KbScore } from '@taskmaster/shared'
import { useState } from 'react'
import { formatDay, relativeTime } from '../../lib/format'
import { Alert } from '../Alert'
import { Button } from '../ui/button'
import { FLAG_HINT, FLAG_TEXT, flagsOf, KIND_TEXT, scoreLine } from './NoteFeed'

interface NoteViewProps {
  note: KbNote
  score: KbScore | undefined
  now: number
  onConfirm: (id: string) => Promise<unknown>
  onRetire: (id: string) => Promise<unknown>
  onPromote: (id: string) => Promise<unknown>
  onEdit: () => void
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words whitespace-pre-wrap">{children}</dd>
    </div>
  )
}

/** Every field of a note, its confirmations and history, and what can be done with it; what the server says of a refused action is shown. */
export function NoteView({ note, score, now, onConfirm, onRetire, onPromote, onEdit }: NoteViewProps) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const active = note.status === 'active'

  const run = async (action: (id: string) => Promise<unknown>) => {
    setError(null)
    setBusy(true)
    try {
      await action(note.id)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-4 overflow-y-auto px-6 pb-6">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`text-xs font-bold ${KIND_TEXT[note.kind]}`}>{note.kind}</span>
        <span className="text-xs text-term-dim">{note.status}</span>
        {flagsOf(note, score).map((flag) => (
          <span key={flag} title={FLAG_HINT[flag as KbFlag]} className={`text-xs ${FLAG_TEXT[flag as KbFlag] ?? 'text-term-amber'}`}>{flag}</span>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={!active || busy} onClick={() => void run(onConfirm)}>Confirm</Button>
        <Button size="sm" variant="secondary" disabled={!active || busy} onClick={() => void run(onRetire)}>Retire</Button>
        <Button size="sm" variant="secondary" disabled={!active || busy} onClick={() => void run(onPromote)}>Promote to glossary</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onEdit}>Edit</Button>
      </div>
      {error === null ? null : <Alert>{error}</Alert>}
      <dl className="flex flex-col gap-3 text-sm">
        <Field label="Body">{note.body}</Field>
        <Field label="Why">{note.why === null || note.why.trim() === '' ? <span className="text-muted-foreground">none</span> : note.why}</Field>
        <Field label="Verify">{note.verify ?? <span className="text-muted-foreground">none</span>}</Field>
        <Field label="Tags">{note.tags.join(', ')}</Field>
        <Field label="Repos">{note.when.repos.join(', ')}</Field>
        <Field label="Moment">{note.when.moment ?? <span className="text-muted-foreground">none</span>}</Field>
        <Field label="Created by">
          {[note.createdBy.repo, note.createdBy.agentType, note.createdBy.model, note.createdBy.sessionId].filter((part) => part !== null).join(' · ') || 'unknown'}
        </Field>
        <Field label="Created">{formatDay(note.createdAt)}</Field>
        <Field label="Used">
          {score === undefined ? <span className="text-muted-foreground">not counted yet</span> : (
            <>
              {scoreLine(score)} · last opened {score.lastOpenedAt === null ? 'never' : relativeTime(score.lastOpenedAt, now)}
              {score.flags.map((flag) => (
                <span key={flag} className="block text-xs text-muted-foreground">{flag}: {FLAG_HINT[flag]}</span>
              ))}
            </>
          )}
        </Field>
        <Field label="Last confirmed">{relativeTime(note.lastConfirmedAt, now)} ({note.confirmations.length} confirmations)</Field>
        <Field label="ID"><span className="font-mono text-xs">{note.id}</span></Field>
      </dl>
      <section aria-label="History">
        <h3 className="mb-1 text-xs font-semibold">History</h3>
        <ul className="flex flex-col gap-1 text-xs text-muted-foreground">
          {note.history.map((entry) => (
            <li key={`${entry.at}\0${entry.by}\0${entry.change}`}>
              <span className="font-mono tabular-nums">{formatDay(entry.at)}</span> · {entry.by} · {entry.change}
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
