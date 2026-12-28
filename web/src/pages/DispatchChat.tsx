import type { Dispatch as DispatchItem, DispatchRun } from '@taskmaster/shared'
import { Fragment, useState } from 'react'
import { Link, useParams } from 'react-router'
import { ReplyBox } from '../components/dispatch/ReplyBox'
import { RunView } from '../components/dispatch/RunView'
import { StateWord, enginesOf, titleOf } from '../components/dispatch/parts'
import { KeyHints } from '../components/term/KeyHints'
import { Prompt } from '../components/term/Prompt'
import { useDispatch, useDispatches } from '../hooks/useDispatch'
import { useInbox } from '../hooks/useInbox'
import { useKeys } from '../hooks/useKeys'
import { useSession } from '../hooks/useSession'
import { useSessions } from '../hooks/useSessions'

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }
  return (
    <button type="button" className="block w-full min-w-0 border border-term-line px-2 py-1 text-left text-xs break-all text-term-fg2 transition-colors duration-[120ms] hover:border-term-line-hi active:translate-y-px" onClick={() => void copy()}>
      {text}
      {copied ? <span className="ml-2 text-term-green">copied</span> : null}
    </button>
  )
}

function latestClaude(dispatch: DispatchItem): DispatchRun | undefined {
  return dispatch.runs.findLast((run) => run.engine === 'claude' && run.agentsId !== null)
}

/** The amber line for a Claude session that waits in a dialog the inbox does not carry. */
function DialogLine({ sessionId, agentsId }: { sessionId: string; agentsId: string }) {
  const { session } = useSession(sessionId)
  const inbox = useInbox()
  if (session === undefined) return null
  if (session.state !== 'waiting' || session.waitingFor === 'reply') return null
  if (inbox.items.some((item) => item.sessionId === sessionId)) return null
  return <p className="text-xs text-term-amber">{`blocked in a dialog: claude attach ${agentsId}`}</p>
}

const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`

/** Every worktree goes, main repo first; a branch goes only where the dispatch made it. Parts are shell-quoted. */
function cleanupLine(dispatch: DispatchItem): string {
  const repos = [{ repo: dispatch.repo, repoDir: dispatch.repoDir, worktree: dispatch.worktree, branch: dispatch.branch }, ...dispatch.extraRepos]
  return repos.flatMap(({ repo, repoDir, worktree, branch }) => (worktree === null ? [] : [
    `git -C ${quote(repoDir)} worktree remove -f -f ${quote(worktree)}`,
    ...(branch === null || !dispatch.branchMade.includes(repo) ? [] : [`git -C ${quote(repoDir)} branch -D ${quote(branch)}`]),
  ])).join(' && ')
}

function Header({ dispatch }: { dispatch: DispatchItem }) {
  const attach = latestClaude(dispatch)
  const cleanup = cleanupLine(dispatch)
  const done = dispatch.status === 'idle' || dispatch.status === 'stopped' || dispatch.status === 'failed'
  return (
    <header className="grid min-w-0 gap-1.5 border border-term-line px-3 py-2.5">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 text-xs">
        <span className="min-w-0 break-words text-term-fg2">{dispatch.repo}</span>
        {dispatch.branch === null ? null : <span className="min-w-0 break-all text-term-dim">{dispatch.branch}</span>}
        <StateWord status={dispatch.status} />
        <span className="text-term-dim">{enginesOf(dispatch)}</span>
      </div>
      {dispatch.extraRepos.map((extra) => (
        <div key={extra.repo} className="flex min-w-0 flex-wrap items-baseline gap-x-3 text-xs">
          <span className="min-w-0 break-words text-term-fg2">{extra.repo}</span>
          {extra.branch === null ? null : <span className="min-w-0 break-all text-term-dim">{extra.branch}</span>}
        </div>
      ))}
      {dispatch.drift.length === 0 ? null : (
        <p className="text-xs break-words text-term-red">{`branch drift: ${dispatch.drift.map((d) => `${d.repo} on ${d.branch ?? 'no branch'}`).join(', ')}, expected ${dispatch.branch ?? ''}`}</p>
      )}
      <div className="grid min-w-0 gap-2">
        {attach?.agentsId == null ? null : <CopyButton text={`claude attach ${attach.agentsId}`} />}
        {done && cleanup !== '' ? <CopyButton text={cleanup} /> : null}
      </div>
      {dispatch.status === 'failed' && dispatch.error !== null ? <p className="text-xs break-words text-term-red">{dispatch.error}</p> : null}
    </header>
  )
}

function Chat({ dispatch }: { dispatch: DispatchItem }) {
  const dialogRun = latestClaude(dispatch)
  const title = titleOf(dispatch, useSessions(true).data)
  useKeys({
    r: () => {
      const box = document.querySelector<HTMLElement>('[data-reply-text]')
      if (box === null) return false
      box.focus()
    },
    Escape: () => {
      const active = document.activeElement
      if (!(active instanceof HTMLElement) || !active.hasAttribute('data-reply-text')) return false
      active.blur()
    },
  })
  const pending = dispatch.queue.filter((reply) => reply.sentAt === null || reply.failed !== undefined)
  return (
    <div className="min-w-0 space-y-3.5">
      <Prompt command={`dispatch ${title.text}`} />
      <Header dispatch={dispatch} />
      {dispatch.runs.length === 0 ? <p className="text-xs text-term-dim">starting…</p> : null}
      {dispatch.runs.map((run, index) => {
        const before = dispatch.runs[index - 1]
        // A resumed session's transcript holds every run on it, so the first of them shows it all.
        const continued = run.engine === 'claude' && run.sessionId !== null && dispatch.runs.slice(0, index).some((earlier) => earlier.engine === 'claude' && earlier.sessionId === run.sessionId)
        return (
          <Fragment key={run.n}>
            {before?.outcome === 'fellBack' ? (
              <p className="text-xs text-term-dim">{`── ${before.engine} stopped: ${before.reason ?? 'unknown'} · ${run.engine} took over ──`}</p>
            ) : null}
            <RunView dispatchId={dispatch.id} run={run} continued={continued} />
          </Fragment>
        )
      })}
      {pending.map((reply) => (
        <p key={reply.id} className="text-xs break-words whitespace-pre-wrap text-term-dim">
          {reply.failed === undefined ? `> ${reply.text} (queued)` : `> ${reply.text} (failed: ${reply.failed})`}
        </p>
      ))}
      {dialogRun?.sessionId == null || dialogRun.agentsId === null ? null : <DialogLine sessionId={dialogRun.sessionId} agentsId={dialogRun.agentsId} />}
      {dispatch.runs.at(-1)?.engine === 'claude' ? (
        <Link to={`/terminals/${encodeURIComponent(dispatch.id)}`} className="text-xs text-term-blue hover:underline">open terminal</Link>
      ) : dispatch.runs.at(-1)?.tmux !== undefined && dispatch.runs.at(-1)?.outcome === null ? (
        <p className="text-xs text-term-dim">
          Cursor runs in its terminal · <Link to={`/terminals/${encodeURIComponent(dispatch.id)}`} className="text-term-blue hover:underline">open terminal</Link>
        </p>
      ) : (
        <>
          <ReplyBox dispatch={dispatch} source="reply" />
          <KeyHints keys={[{ key: 'r', label: 'reply' }, { key: 'esc', label: 'leave the box' }, { key: 'cmd+enter', label: 'send' }]} />
        </>
      )}
    </div>
  )
}

/** One started piece of work as a chat: its runs in order, queued replies, and the reply box. Route `/dispatch/:id`. */
export function DispatchChat() {
  const { id } = useParams()
  if (id === undefined) throw new Error('The chat page needs the :id of its route')
  return <ChatPage key={id} id={id} />
}

function ChatPage({ id }: { id: string }) {
  const dispatch = useDispatch(id)
  const loaded = useDispatches() !== undefined
  if (dispatch !== undefined) return <Chat dispatch={dispatch} />
  return (
    <div className="min-w-0 space-y-3">
      <Prompt command={`dispatch ${id}`} />
      {loaded ? (
        <>
          <p className="text-sm text-term-dim">dispatch not found</p>
          <Link to="/dispatch" className="text-xs text-term-fg2 hover:text-term-fg">← back to dispatch</Link>
        </>
      ) : (
        <p className="text-sm text-term-dim">loading…</p>
      )}
    </div>
  )
}
