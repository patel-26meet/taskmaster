import type { GlossaryEntry, GlossaryKind, GlossaryProposal } from '@taskmaster/shared'
import { Plus, X } from 'lucide-react'
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { cn } from '../../lib/utils'
import { type EntryDraft, EMPTY_DRAFT, draftOf, draftProblem, entryOf, mergeOver, renderEntryLine, slugOf } from '../../lib/glossary'
import { Alert } from '../Alert'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Textarea } from '../ui/textarea'

const KINDS: GlossaryKind[] = ['term', 'rule']
const WIDE_SCOPES = ['*', 'workspace']

function Field({ label, htmlFor, hint, tone = 'text-term-dim', children }: { label: string; htmlFor?: string; hint?: string; tone?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={htmlFor} className={cn('text-2xs font-normal', tone)}>
        <span className="uppercase tracking-wider">{label}</span>
        {hint === undefined ? null : <span className="ml-1.5 text-term-dim normal-case tracking-normal">· {hint}</span>}
      </label>
      {children}
    </div>
  )
}

/** A table of two text columns that grows by a row at a time (names: repo and name; examples: say and infer). */
function PairRows<K extends string>({
  label, columns, rows, onChange,
}: {
  label: string
  columns: [K, K]
  rows: Record<K, string>[]
  onChange: (rows: Record<K, string>[]) => void
}) {
  const [first, second] = columns
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1 text-2xs font-normal uppercase tracking-wider text-term-dim">{label}</legend>
      {rows.map((row, index) => (
        <div key={index} className="grid grid-cols-[1fr_1fr_auto] items-center gap-1.5">
          {columns.map((column) => (
            <Input
              key={column}
              aria-label={`${label} ${column} ${index + 1}`}
              placeholder={column}
              value={row[column]}
              onChange={(event) => onChange(rows.map((other, at) => (at === index ? { ...other, [column]: event.target.value } : other)))}
            />
          ))}
          <Button type="button" size="icon" variant="ghost" aria-label={`Remove ${label.toLowerCase()} row ${index + 1}`} onClick={() => onChange(rows.filter((_, at) => at !== index))}>
            <X aria-hidden="true" />
          </Button>
        </div>
      ))}
      <Button type="button" size="sm" variant="ghost" className="self-start" onClick={() => onChange([...rows, { [first]: '', [second]: '' } as Record<K, string>])}>
        <Plus aria-hidden="true" />
        Add row
      </Button>
    </fieldset>
  )
}

function ScopeChips({ scope, onChange }: { scope: string[]; onChange: (scope: string[]) => void }) {
  const [typed, setTyped] = useState('')
  const toggle = (item: string) => onChange(scope.includes(item) ? scope.filter((other) => other !== item) : [...scope, item])
  const add = () => {
    const path = typed.trim()
    if (path !== '' && !scope.includes(path)) onChange([...scope, path])
    setTyped('')
  }
  const paths = scope.filter((item) => !WIDE_SCOPES.includes(item))
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1 text-2xs font-normal uppercase tracking-wider text-term-dim">
        <span className="uppercase tracking-wider">scope</span>
        <span className="ml-1.5 normal-case tracking-normal">· empty means workspace for a term, * for a rule</span>
      </legend>
      <div className="flex flex-wrap items-center gap-1.5">
        {WIDE_SCOPES.map((item) => (
          <Button key={item} type="button" size="sm" variant={scope.includes(item) ? 'default' : 'outline'} aria-pressed={scope.includes(item)} className="font-mono" onClick={() => toggle(item)}>
            {item}
          </Button>
        ))}
        {paths.map((path) => (
          <Badge key={path} variant="secondary" className="h-6 gap-1 font-mono">
            {path}
            <button type="button" aria-label={`Remove scope ${path}`} className="hover:text-foreground" onClick={() => toggle(path)}>
              <X aria-hidden="true" />
            </button>
          </Badge>
        ))}
      </div>
      <div className="flex gap-1.5">
        <Input
          aria-label="Add a repo path to the scope"
          placeholder="Backend/pipelines"
          className="font-mono"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              add()
            }
          }}
        />
        <Button type="button" size="sm" variant="secondary" onClick={add}>
          Add path
        </Button>
      </div>
    </fieldset>
  )
}

interface EntryEditorProps {
  /** An entry to edit, a proposal to edit and approve, or null for a new entry. */
  source: GlossaryEntry | GlossaryProposal | null
  /** The entries there are: a proposal for one of their slugs is edited from that entry. */
  entries: GlossaryEntry[]
  onSave: (entry: GlossaryEntry) => Promise<unknown>
  onRetire: (slug: string) => Promise<unknown>
  onApprove: (file: string, edits: Partial<GlossaryEntry>) => Promise<unknown>
  /** A number above 0 that changes each time a keyboard open should move focus into the Term field. */
  focusToken?: number
  /** Called once the Term field has taken the focus, so the request is not repeated by a later mount. */
  onFocused?: () => void
}

function isProposal(source: GlossaryEntry | GlossaryProposal): source is GlossaryProposal {
  return 'file' in source
}

/**
 * The form of one entry, under the line it would put into a session's context (drawn from the form's values as they are typed, with its
 * length). Nothing is sent that the server would turn down for a missing term or meaning; what it still turns down is shown as it said it.
 */
export function EntryEditor({ source, entries, onSave, onRetire, onApprove, focusToken = 0, onFocused }: EntryEditorProps) {
  const id = useId()
  const termRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (focusToken === 0) return
    termRef.current?.focus()
    onFocused?.()
  }, [focusToken, onFocused])
  const proposal = source !== null && isProposal(source) ? source : null
  const existing = source !== null && !isProposal(source) ? source : null
  const collided = proposal === null ? undefined : entries.find((candidate) => candidate.slug === proposal.slug)
  const [draft, setDraft] = useState<EntryDraft>(source === null ? EMPTY_DRAFT : draftOf(proposal !== null && collided !== undefined ? mergeOver(proposal, collided) : source))
  const [slugTouched, setSlugTouched] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const set = <K extends keyof EntryDraft>(key: K, value: EntryDraft[K]) => setDraft((current) => ({ ...current, [key]: value }))

  const preview = entryOf(draft, existing ?? undefined)
  const line = renderEntryLine(preview, null)
  const slugEditable = source === null

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setProblem(null)
    try {
      await action()
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  function submit(event?: FormEvent) {
    event?.preventDefault()
    const wrong = draftProblem(draft, slugEditable)
    if (wrong !== null) {
      setProblem(wrong)
      return
    }
    const entry = entryOf(draft, existing ?? undefined)
    if (proposal === null) {
      void run(() => onSave(entry))
    } else {
      const { slug: _slug, status: _status, createdAt: _created, updatedAt: _updated, updatedBy: _by, ...edits } = entry
      void run(() => onApprove(proposal.file, edits))
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key !== 'Enter') return
    // Enter in a single-line input would submit the form; only the Save button and Ctrl or Cmd + Enter save.
    if (event.target instanceof HTMLInputElement) event.preventDefault()
    if (event.metaKey || event.ctrlKey) submit()
  }

  return (
    <form onSubmit={submit} onKeyDown={onKeyDown} aria-label="Entry editor" className="flex min-w-0 flex-col gap-3 border border-term-line p-3">
      <div className="border border-term-line bg-term-panel px-3 py-2">
        <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
          <span>Injected line</span>
          <span className="font-mono tabular-nums">{line.length} chars</span>
        </div>
        <pre aria-label="Injected line" className="font-mono text-xs/relaxed break-words whitespace-pre-wrap text-foreground">{line}</pre>
      </div>

      {problem === null ? null : <Alert>{problem}</Alert>}

      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto]">
        <Field label="term" htmlFor={`${id}-term`}>
          <Input
            ref={termRef}
            id={`${id}-term`}
            value={draft.term}
            onChange={(event) => {
              set('term', event.target.value)
              if (slugEditable && !slugTouched) set('slug', slugOf(event.target.value))
            }}
          />
        </Field>
        <Field label="slug" htmlFor={`${id}-slug`}>
          <Input
            id={`${id}-slug`}
            className="font-mono"
            value={draft.slug}
            readOnly={!slugEditable}
            onChange={(event) => {
              setSlugTouched(true)
              set('slug', event.target.value)
            }}
          />
        </Field>
        <Field label="kind">
          <div role="group" aria-label="Kind" className="flex gap-1.5">
            {KINDS.map((kind) => (
              <Button key={kind} type="button" size="default" variant={draft.kind === kind ? 'default' : 'outline'} aria-pressed={draft.kind === kind} onClick={() => set('kind', kind)}>
                {kind}
              </Button>
            ))}
          </div>
        </Field>
      </div>

      <Field label="aka" htmlFor={`${id}-aliases`} hint="comma separated">
        <Input id={`${id}-aliases`} value={draft.aliases} onChange={(event) => set('aliases', event.target.value)} />
      </Field>
      <PairRows label="names" columns={['repo', 'name']} rows={draft.names} onChange={(names) => set('names', names)} />
      <Field label="means" htmlFor={`${id}-meaning`}>
        <Textarea id={`${id}-meaning`} value={draft.meaning} onChange={(event) => set('meaning', event.target.value)} />
      </Field>
      <Field label="not" tone="text-term-amber" htmlFor={`${id}-not`} hint="what it is not">
        <Input id={`${id}-not`} className="text-term-amber" value={draft.not} onChange={(event) => set('not', event.target.value)} />
      </Field>
      <PairRows label="example" columns={['say', 'infer']} rows={draft.examples} onChange={(examples) => set('examples', examples)} />
      <Field label="detail" htmlFor={`${id}-detail`} hint="read on demand, not injected">
        <Textarea id={`${id}-detail`} value={draft.detail} onChange={(event) => set('detail', event.target.value)} />
      </Field>
      <ScopeChips scope={draft.scope} onChange={(scope) => set('scope', scope)} />
      <div className="grid gap-3 sm:grid-cols-[6rem_1fr_1fr]">
        <Field label="priority" htmlFor={`${id}-priority`}>
          <Input id={`${id}-priority`} type="number" className="font-mono" value={draft.priority} onChange={(event) => set('priority', event.target.value)} />
        </Field>
        <Field label="related" htmlFor={`${id}-related`} hint="slugs, comma separated">
          <Input id={`${id}-related`} className="font-mono" value={draft.related} onChange={(event) => set('related', event.target.value)} />
        </Field>
        <Field label="sources" htmlFor={`${id}-sources`} hint="comma separated">
          <Input id={`${id}-sources`} value={draft.sources} onChange={(event) => set('sources', event.target.value)} />
        </Field>
      </div>

      <div className={cn('flex flex-wrap items-center gap-2 border-t border-term-line pt-3')}>
        <Button type="submit" disabled={busy}>
          {proposal === null ? 'Save' : 'Approve with edits'}
        </Button>
        {existing === null ? null : (
          <Button type="button" variant="destructive" disabled={busy || existing.status === 'retired'} onClick={() => void run(() => onRetire(existing.slug))}>
            Retire
          </Button>
        )}
        <span className="ml-auto text-xs text-muted-foreground">Ctrl or Cmd + Enter saves</span>
      </div>
    </form>
  )
}
