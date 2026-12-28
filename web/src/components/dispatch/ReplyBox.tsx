import { useQueryClient } from '@tanstack/react-query'
import type { Dispatch, DispatchEngine } from '@taskmaster/shared'
import { useId, useRef, useState } from 'react'
import { DISPATCH_KEY, replyDispatch, stopDispatch } from '../../hooks/useDispatch'
import { Button } from '../ui/button'
import { Textarea } from '../ui/textarea'

const ENGINES: DispatchEngine[] = ['claude', 'cursor']
const SELECT = 'h-7 rounded-none border border-term-line bg-term-bg px-2 text-xs text-term-fg'

interface Props {
  dispatch: Dispatch
  source: 'reply' | 'inbox'
  /** Called after the server took the reply (202). */
  onSent?: () => void
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A reply to started work: the text stays in the box when the server refuses it; plain Enter is a newline. */
export function ReplyBox({ dispatch, source, onSent }: Props) {
  const id = useId()
  const queryClient = useQueryClient()
  const [text, setText] = useState('')
  const [chosen, setChosen] = useState<DispatchEngine | null>(null)
  const [posting, setPosting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const boxRef = useRef<HTMLTextAreaElement>(null)
  const engine = chosen ?? dispatch.runs.at(-1)?.engine ?? 'claude'
  const running = dispatch.status === 'running'
  const live = running || dispatch.status === 'starting' || dispatch.status === 'waiting'

  const refreshList = () => void queryClient.invalidateQueries({ queryKey: DISPATCH_KEY })

  const send = async (interrupt: boolean) => {
    if (inFlight.current || text.trim() === '') return
    inFlight.current = true
    const hadFocus = document.activeElement === boxRef.current
    setPosting(true)
    setError(null)
    try {
      await replyDispatch(dispatch.id, { text, engine, interrupt, source })
      setText('')
      refreshList()
      onSent?.()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      inFlight.current = false
      setPosting(false)
      if (hadFocus) setTimeout(() => boxRef.current?.focus(), 0)
    }
  }

  const stop = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setPosting(true)
    setError(null)
    try {
      await stopDispatch(dispatch.id)
      refreshList()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      inFlight.current = false
      setPosting(false)
    }
  }

  return (
    <div className="grid gap-2" data-reply-box>
      <Textarea
        ref={boxRef}
        aria-label="reply"
        data-reply-text
        rows={3}
        value={text}
        disabled={posting}
        placeholder="reply…"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void send(false)
          }
        }}
      />
      {error === null ? null : <p role="alert" className="text-xs break-words text-term-red">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`${id}-engine`} className="text-xs text-term-dim">engine</label>
        <select id={`${id}-engine`} className={SELECT} value={engine} disabled={posting} onChange={(event) => setChosen(event.target.value as DispatchEngine)}>
          {ENGINES.map((option) => <option key={option} value={option}>{option}</option>)}
        </select>
        <Button type="button" size="sm" disabled={posting || text.trim() === ''} onClick={() => void send(false)}>[cmd+enter] send</Button>
        {running ? <Button type="button" size="sm" variant="outline" disabled={posting || text.trim() === ''} onClick={() => void send(true)}>Interrupt and send</Button> : null}
        {live ? <Button type="button" size="sm" variant="ghost" disabled={posting} onClick={() => void stop()}>Stop</Button> : null}
      </div>
    </div>
  )
}
