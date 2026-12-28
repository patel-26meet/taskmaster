import type { DecisionAnswer, InboxItem } from '@taskmaster/shared'
import { useState } from 'react'
import { isObject } from '../../api/client'
import { formatDuration } from '../../lib/format'
import { cn } from '../../lib/utils'
import { Alert } from '../Alert'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Textarea } from '../ui/textarea'
import { Markdown } from './Markdown'
import { CardShell, useAction } from './parts'

export interface DecisionCardProps {
  item: InboxItem
  now: number
  highlighted: boolean
  selected?: boolean
  onAnswer: (id: string, answer: DecisionAnswer) => Promise<unknown>
  onRelease: (id: string) => Promise<unknown>
  onGone: () => void
}

const PREVIEW_LINES = 12

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function cut(value: string, prefix: string): string[] {
  const lines = value.split('\n')
  const shown = lines.slice(0, PREVIEW_LINES).map((line) => `${prefix}${line}`)
  return lines.length > PREVIEW_LINES ? [...shown, `${prefix}…`] : shown
}

/** What the tool is asked to do: a Bash command in mono, a file path with a diff-sized preview for Edit and Write, else the input. */
function ToolInput({ tool, input }: { tool: string; input: unknown }) {
  const fields = isObject(input) ? input : {}
  const path = text(fields.file_path)
  let preview: { line: string; sign: string }[] = []
  if (tool === 'Edit') {
    preview = [...cut(text(fields.old_string), '').map((line) => ({ line, sign: '- ' })), ...cut(text(fields.new_string), '').map((line) => ({ line, sign: '+ ' }))]
  } else if (tool === 'Write') {
    preview = cut(text(fields.content), '').map((line) => ({ line, sign: '+ ' }))
  }
  if (tool === 'Bash' && typeof fields.command === 'string') {
    return <pre className="overflow-x-auto border border-term-line bg-term-panel px-2.5 py-2 text-[12.5px] text-term-fg whitespace-pre-wrap break-words">{fields.command}</pre>
  }
  if (path !== '') {
    return (
      <div className="space-y-1.5">
        <p className="text-xs break-all text-term-fg2">{path}</p>
        <div className="overflow-x-auto border border-term-line bg-term-panel px-2.5 py-2 text-[12.5px] text-term-fg">
          {preview.map(({ line, sign }, index) => (
            <div key={index} className={cn('whitespace-pre', sign === '- ' ? 'text-term-dim' : 'text-term-green')}>{`${sign}${line}`}</div>
          ))}
        </div>
      </div>
    )
  }
  return <pre className="max-h-48 overflow-auto border border-term-line bg-term-panel px-2.5 py-2 text-[12.5px] text-term-fg whitespace-pre-wrap break-words">{JSON.stringify(input, null, 2)}</pre>
}

interface QuestionSpec {
  question: string
  header: string
  multiSelect: boolean
  options: { label: string; description: string }[]
}

function readQuestions(input: unknown): QuestionSpec[] {
  const list = isObject(input) && Array.isArray(input.questions) ? input.questions : []
  return list.filter(isObject).map((entry) => ({
    question: text(entry.question),
    header: text(entry.header),
    multiSelect: entry.multiSelect === true,
    options: (Array.isArray(entry.options) ? entry.options : []).filter(isObject).map((option) => ({ label: text(option.label), description: text(option.description) })),
  }))
}

function Questions({ questions, busy, active, onSend }: { questions: QuestionSpec[]; busy: boolean; active: boolean; onSend: (answers: Record<string, string>) => void }) {
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [other, setOther] = useState<Record<string, string>>({})
  const answerOf = (spec: QuestionSpec): string => {
    const free = (other[spec.question] ?? '').trim()
    const chosen = picked[spec.question] ?? []
    if (spec.multiSelect) return [...chosen, ...(free === '' ? [] : [free])].join(', ')
    return free === '' ? (chosen[0] ?? '') : free
  }
  const toggle = (spec: QuestionSpec, label: string) =>
    setPicked((current) => {
      const chosen = current[spec.question] ?? []
      if (!spec.multiSelect) return { ...current, [spec.question]: [label] }
      return { ...current, [spec.question]: chosen.includes(label) ? chosen.filter((entry) => entry !== label) : [...chosen, label] }
    })
  const ready = questions.length > 0 && questions.every((spec) => answerOf(spec) !== '')
  const send = () => onSend(Object.fromEntries(questions.map((spec) => [spec.question, answerOf(spec)])))
  const sendOnEnter = (event: React.KeyboardEvent) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || !ready || busy || !active) return
    event.preventDefault()
    send()
  }
  // Digit keys address this question: the first still empty, or a multi-select, which stays open for more picks.
  const keyed = questions.find((spec) => answerOf(spec) === '' || spec.multiSelect)
  return (
    <div className="space-y-3">
      {questions.map((spec) => (
        <fieldset key={spec.question} className="space-y-1.5">
          <legend className="text-sm">
            {spec.header === '' ? null : <span className="mr-2 text-2xs text-term-dim">{spec.header}</span>}
            {spec.question}
          </legend>
          <div className="flex flex-wrap gap-1.5">
            {spec.options.map((option, index) => {
              const on = (picked[spec.question] ?? []).includes(option.label)
              return (
                <Button key={option.label} type="button" size="sm" variant={on ? 'default' : 'outline'} aria-pressed={on} onKeyDown={sendOnEnter} data-key={spec === keyed && index < 9 ? String(index + 1) : undefined} onClick={() => toggle(spec, option.label)} className={cn(
                    'h-auto w-full max-w-full min-w-0 cursor-pointer flex-col items-start py-1 text-left whitespace-normal [overflow-wrap:anywhere] duration-120 ease-out',
                    !on && 'hover:border-term-fg2 hover:bg-term-panel hover:text-term-fg',
                  )}
                >
                  <span className="w-full">
                    {spec === keyed && index < 9 ? <span className="mr-1.5 font-normal opacity-60">[{index + 1}]</span> : null}
                    {option.label}
                  </span>
                  {option.description === '' ? null : <span className="w-full text-2xs font-normal opacity-70">{option.description}</span>}
                </Button>
              )
            })}
          </div>
          <Input aria-label="Other" placeholder="Other" value={other[spec.question] ?? ''} onChange={(event) => setOther({ ...other, [spec.question]: event.target.value })}
            onKeyDown={sendOnEnter}
          />
        </fieldset>
      ))}
      <Button size="sm" data-key="Enter" disabled={busy || !ready} onClick={send}>
        Send
      </Button>
    </div>
  )
}

/** A permission, a question or a plan a session is waiting on, with the time left to answer it. */
export function DecisionCard({ item, now, highlighted, selected, onAnswer, onRelease, onGone }: DecisionCardProps) {
  const { decision } = item
  const act = useAction(onGone)
  const [reason, setReason] = useState('')
  const [feedback, setFeedback] = useState('')
  if (decision === null) return null
  const send = (answer: DecisionAnswer) => void act.run(() => onAnswer(decision.id, answer))
  const left = decision.expiresAt - now
  const fields = isObject(decision.input) ? decision.input : {}

  let body
  if (item.kind === 'question') {
    body = <Questions questions={readQuestions(decision.input)} busy={act.busy} active={selected !== false} onSend={(answers) => send({ kind: 'question', answers })} />
  } else if (item.kind === 'plan') {
    body = (
      <div className="space-y-2">
        <Markdown text={text(fields.plan)} />
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" data-key="y" disabled={act.busy} onClick={() => send({ kind: 'plan', approve: true })}>
            [y] approve
          </Button>
          <span className="text-xs text-term-dim">continues with edits auto-accepted</span>
        </div>
        <div className="flex items-start gap-2">
          <Textarea aria-label="Feedback" data-reason placeholder="Feedback for the plan" value={feedback} onChange={(event) => setFeedback(event.target.value)} className="min-h-8" />
          <Button size="sm" variant="destructive" data-key="n" disabled={act.busy || feedback.trim() === ''} onClick={() => send({ kind: 'plan', approve: false, feedback: feedback.trim() })}>
            [n] reject
          </Button>
        </div>
      </div>
    )
  } else {
    body = (
      <div className="space-y-2">
        <ToolInput tool={decision.toolName} input={decision.input} />
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" data-key="y" disabled={act.busy} onClick={() => send({ kind: 'permission', behavior: 'allow' })}>
            [y] allow
          </Button>
          <Input aria-label="Reason" data-reason placeholder="Reason to deny" value={reason} onChange={(event) => setReason(event.target.value)} className="h-6 w-56" />
          <Button size="sm" variant="destructive" data-key="n" disabled={act.busy || reason.trim() === ''} onClick={() => send({ kind: 'permission', behavior: 'deny', message: reason.trim() })}>
            [n] deny
          </Button>
        </div>
      </div>
    )
  }

  return (
    <CardShell
      item={item}
      now={now}
      highlighted={highlighted}
      selected={selected}
      gone={act.gone}
      actions={
        <Button size="sm" variant="ghost" disabled={act.busy} onClick={() => void act.run(() => onRelease(decision.id))}>
          Answer in terminal
        </Button>
      }
    >
      <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-term-dim">
        <span className="border border-term-line-hi px-1.5 text-2xs text-term-fg2">{decision.toolName}</span>
        <span className="tabular-nums">{left > 0 ? `${formatDuration(left)} left` : 'expired'}</span>
      </div>
      {act.problem === null ? null : <Alert>{act.problem}</Alert>}
      {body}
    </CardShell>
  )
}
