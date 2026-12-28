import type { KbKind, KbNote } from '@taskmaster/shared'
import { useId, useState } from 'react'
import type { KbPatch } from '../../api/client'
import { Alert } from '../Alert'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Textarea } from '../ui/textarea'

const KINDS: KbKind[] = ['gotcha', 'fact', 'decision', 'temp']
const list = (text: string): string[] => text.split(',').map((item) => item.trim()).filter((item) => item !== '')
const blankToNull = (text: string): string | null => (text.trim() === '' ? null : text)

interface NoteEditorProps {
  note: KbNote
  onSave: (patch: KbPatch) => Promise<unknown>
  onCancel: () => void
}

/** The fields of a note that can change, in a form; a save the server turns down shows its message and keeps what was typed. */
export function NoteEditor({ note, onSave, onCancel }: NoteEditorProps) {
  const id = useId()
  const [title, setTitle] = useState(note.title)
  const [kind, setKind] = useState<KbKind>(note.kind)
  const [body, setBody] = useState(note.body)
  const [why, setWhy] = useState(note.why ?? '')
  const [verify, setVerify] = useState(note.verify ?? '')
  const [tags, setTags] = useState(note.tags.join(', '))
  const [repos, setRepos] = useState(note.when.repos.join(', '))
  const [moment, setMoment] = useState(note.when.moment ?? '')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const submit = async () => {
    setError(null)
    setSaving(true)
    try {
      await onSave({ title, kind, body, why: blankToNull(why), verify: blankToNull(verify), tags: list(tags), when: { repos: list(repos), moment: blankToNull(moment) } })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      setSaving(false)
    }
  }

  const field = (name: string, label: string, control: React.ReactNode) => (
    <div className="flex flex-col gap-1">
      <label htmlFor={`${id}-${name}`} className="text-xs font-medium text-secondary-foreground">{label}</label>
      {control}
    </div>
  )

  return (
    <form
      className="flex flex-col gap-3 overflow-y-auto px-6 pb-6"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      {field('title', 'Title', <Input id={`${id}-title`} value={title} onChange={(event) => setTitle(event.target.value)} />)}
      {field(
        'kind',
        'Kind',
        <select
          id={`${id}-kind`}
          value={kind}
          onChange={(event) => setKind(event.target.value as KbKind)}
          className="h-7 rounded-md border border-input bg-input/20 px-2 text-xs"
        >
          {KINDS.map((option) => (
            <option key={option} value={option}>{option}</option>
          ))}
        </select>,
      )}
      {field('body', 'Body', <Textarea id={`${id}-body`} value={body} onChange={(event) => setBody(event.target.value)} />)}
      {field('why', 'Why', <Textarea id={`${id}-why`} value={why} onChange={(event) => setWhy(event.target.value)} />)}
      {field('verify', 'Verify', <Input id={`${id}-verify`} value={verify} onChange={(event) => setVerify(event.target.value)} />)}
      {field('tags', 'Tags (comma separated)', <Input id={`${id}-tags`} value={tags} onChange={(event) => setTags(event.target.value)} />)}
      {field('repos', 'When: repos (comma separated)', <Input id={`${id}-repos`} value={repos} onChange={(event) => setRepos(event.target.value)} />)}
      {field('moment', 'When: moment', <Input id={`${id}-moment`} value={moment} onChange={(event) => setMoment(event.target.value)} />)}
      {error === null ? null : <Alert>{error}</Alert>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving}>Save</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}
