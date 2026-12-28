import { useRef, useState } from 'react'
import { Link } from 'react-router'
import { replySession } from '../../api/client'
import { terminalHref } from '../../lib/terminal'
import { useDispatch } from '../../hooks/useDispatch'
import { useSessions } from '../../hooks/useSessions'
import { Alert } from '../Alert'
import { ReplyBox } from '../dispatch/ReplyBox'
import { Button } from '../ui/button'
import { Textarea } from '../ui/textarea'
import { Markdown } from './Markdown'
import { CardShell, asksReplies, useAction } from './parts'
import type { SeenCardProps } from './FinishedCard'

/** The reply to a background session that is not a dispatch; the text stays in the box when the server refuses it. */
function SessionReplyBox({ sessionId, onSent }: { sessionId: string; onSent: () => void }) {
  const [text, setText] = useState('')
  const [posting, setPosting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const send = async () => {
    if (inFlight.current || text.trim() === '') return
    inFlight.current = true
    setPosting(true)
    setError(null)
    try {
      await replySession(sessionId, text)
      setText('')
      onSent()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      inFlight.current = false
      setPosting(false)
    }
  }
  return (
    <div className="grid gap-2">
      <Textarea
        aria-label="reply"
        rows={3}
        value={text}
        disabled={posting}
        placeholder="reply…"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void send()
          }
        }}
      />
      {error === null ? null : <p role="alert" className="text-xs break-words text-term-red">{error}</p>}
      <div>
        <Button type="button" size="sm" disabled={posting || text.trim() === ''} onClick={() => void send()}>[cmd+enter] send</Button>
      </div>
    </div>
  )
}

function DispatchReply({ dispatchId, onSent }: { dispatchId: string; onSent: () => void }) {
  const dispatch = useDispatch(dispatchId)
  if (dispatch === undefined) return <p className="text-xs text-term-dim">loading…</p>
  return <ReplyBox dispatch={dispatch} source="inbox" onSent={onSent} />
}

/** The whole text when it has several lines, else null: the ask line alone would cut the options off. */
const wholeBlock = (text: string | null): string | null => {
  const trimmed = text?.trim() ?? ''
  return trimmed.includes('\n') ? trimmed : null
}

/** A session whose last message ends in a question for Meet: the line, the whole text on `[m] more`, and a way to answer. */
export function AsksCard({ item, now, highlighted, selected, onSeen, onGone }: SeenCardProps) {
  const act = useAction(onGone)
  const [open, setOpen] = useState(false)
  const sessionsQuery = useSessions(true)
  const sessions = sessionsQuery.data
  const loading = item.dispatchId === null && sessionsQuery.isPending
  const markSeen = () => void act.run(() => onSeen(item.id))
  const replies = asksReplies(item, sessions)
  const block = wholeBlock(item.askText)
  const terminal = terminalHref(sessions?.find((candidate) => candidate.sessionId === item.sessionId), item.dispatchId)
  const plainReply = replies && item.dispatchId === null
  return (
    <CardShell
      item={item}
      now={now}
      highlighted={highlighted}
      selected={selected}
      gone={act.gone}
      terminal={!replies && !loading}
      actions={
        <>
          <Button size="sm" variant="ghost" data-key="m" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
            [m] more
          </Button>
          <Button size="sm" variant="ghost" data-key="s" disabled={act.busy} onClick={markSeen}>
            [s] mark seen
          </Button>
        </>
      }
    >
      {act.problem === null ? null : <Alert>{act.problem}</Alert>}
      {block === null ? <p className="text-sm break-words text-term-fg">{item.ask}</p> : (
        <div data-ask-text className={`${open ? 'max-h-96' : 'max-h-60'} space-y-2 overflow-y-auto text-sm break-words text-term-fg`}><Markdown text={block} /></div>
      )}
      {block === null && open && item.askText !== null ? <div data-ask-text className="max-h-96 space-y-2 overflow-y-auto text-sm break-words text-term-fg2"><Markdown text={item.askText} /></div> : null}
      {terminal === null ? null : <Link to={terminal} className="text-xs text-term-blue hover:underline">open terminal</Link>}
      {loading ? <p className="text-xs text-term-dim">loading…</p> : null}
      {item.dispatchId !== null ? <DispatchReply dispatchId={item.dispatchId} onSent={markSeen} /> : null}
      {plainReply && item.sessionId !== null ? <SessionReplyBox sessionId={item.sessionId} onSent={markSeen} /> : null}
    </CardShell>
  )
}
