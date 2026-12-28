import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SubagentSummary } from '@taskmaster/shared'
import { X } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { fetchSubagentTranscript } from '../api/client'
import { modelChip } from '../lib/format'
import { orderSubagents } from '../lib/subagents'
import { Alert } from './Alert'
import { SubagentTree } from './SubagentTree'
import { TranscriptView } from './TranscriptView'
import { Button } from './ui/button'
import { Sheet, SheetContent, SheetDescription, SheetTitle } from './ui/sheet'

interface DrawerProps {
  sessionId: string
  agentId: string
  /** The subagent as the session has it now, so that what the title says follows it. */
  subagent: SubagentSummary
  /** The server has dropped the session: it has no transcript of its subagents to give any more (it answers 404), so none is asked for. */
  removed: boolean
  /** The button that opened the drawer: the focus goes back to it when the drawer closes. */
  opener: HTMLElement
  onClose: () => void
}

// A subagent's transcript is read whole and has no earlier page: nothing calls this.
function noPaging() {}

function AlertBar({ children }: { children: ReactNode }) {
  return (
    <div className="shrink-0 p-3">
      <Alert>{children}</Alert>
    </div>
  )
}

/**
 * The transcript of one subagent, in a drawer (a Sheet) over the right of the page, which slides in over 200 ms. It is not modal: the
 * page behind it goes on (and the stream goes on feeding it), and can be used; a click there does not close it. The focus moves to its
 * close button, and goes back to the button that opened it when the drawer closes; the escape key closes it. The title names the
 * subagent's type and its exact model id (and its effort). The transcript is read when the drawer opens, again when the window gets the
 * focus back, and again whenever the subagent's `transcriptBytes` changes: that is how much of the transcript the server has read, and
 * it moves with each row the subagent writes and with nothing else (what it is doing, its status or its context move without a row, and
 * a row can come without them). There is no timer: a change comes with a frame, and a change to another subagent does not count. Those
 * reads do not overlap, and none is given up for the next: a change that comes while one is on its way gets one read after it, however
 * many changes there are. Once the session is gone (`removed`) nothing is read: the server has no transcript for it, and what the
 * drawer holds is what there is.
 */
function SubagentDrawer({ sessionId, agentId, subagent, removed, opener, onClose }: DrawerProps) {
  const closeButton = useRef<HTMLButtonElement>(null)
  const queryClient = useQueryClient()
  const transcript = useQuery({
    queryKey: ['subagent-transcript', sessionId, agentId],
    queryFn: () => fetchSubagentTranscript(sessionId, agentId),
    enabled: !removed, // no read when the window gets the focus back either: it would only be answered with a 404
  })

  const { refetch } = transcript
  const rereading = useRef({ busy: false, again: false, mounted: true })
  const reread = useCallback(async () => {
    const state = rereading.current
    if (state.busy) {
      state.again = true
      return
    }
    state.busy = true
    try {
      do {
        state.again = false
        // A read that began before this change (the first one, say) may have missed it: it is waited for, and read once more.
        const onItsWay = queryClient.isFetching({ queryKey: ['subagent-transcript', sessionId, agentId] }) > 0
        await refetch({ cancelRefetch: false })
        if (onItsWay) state.again = true
      } while (state.again && state.mounted)
    } finally {
      state.busy = false
    }
  }, [queryClient, sessionId, agentId, refetch])

  // A frame brings a new summary object every time; what matters is whether the transcript of this subagent has grown.
  const { transcriptBytes } = subagent
  const seen = useRef(transcriptBytes)
  useEffect(() => {
    if (seen.current === transcriptBytes) return
    seen.current = transcriptBytes
    if (!removed) void reread()
  }, [transcriptBytes, reread, removed])

  useEffect(() => {
    const state = rereading.current
    state.mounted = true
    return () => {
      state.mounted = false
    }
  }, [])

  // The focus goes back to the button that opened the drawer when the drawer closes. It goes to the close button when the drawer opens,
  // where the dialog says it has (`onOpenAutoFocus` below): its portal puts the content in the page a render after this one.
  useEffect(() => () => opener.focus(), [opener])

  useEffect(() => {
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => document.removeEventListener('keydown', closeOnEscape)
  }, [onClose])

  let body: ReactNode
  if (transcript.data !== undefined) {
    // A read that fails after the rows have been read (it happens now that the transcript is read as the subagent goes on) leaves the rows.
    body = (
      <div className="flex h-full flex-col">
        {transcript.isError ? <AlertBar>Could not refresh the transcript: {transcript.error.message} (showing the last copy)</AlertBar> : null}
        <div className="min-h-0 flex-1">
          <TranscriptView rows={transcript.data.rows} hasEarlier={false} onLoadEarlier={noPaging} userLabel="parent" />
        </div>
      </div>
    )
  } else if (transcript.isError) {
    body = <AlertBar>Could not load the transcript: {transcript.error.message}</AlertBar>
  } else if (removed) {
    body = <p className="p-4 text-sm text-term-dim">This session is no longer tracked, so the transcript of its subagent cannot be read.</p>
  } else {
    body = <p className="p-4 text-sm text-term-dim">loading transcript…</p>
  }

  // The dialog does none of its own closing or focusing: the escape key and the close button close the drawer (above), the focus goes to
  // the close button and back to the opener as said above, and a click or the focus outside it leaves it open, as the drawer did before
  // it was a Sheet.
  return (
    <Sheet
      open
      modal={false}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <SheetContent
        side="right"
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          closeButton.current?.focus()
        }}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        // Without a description nothing describes the dialog (and Radix is told so, which it otherwise warns about).
        {...(subagent.description === '' ? { 'aria-describedby': undefined } : {})}
        className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-3xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-term-line px-4 py-3">
          <div className="min-w-0 space-y-0.5">
            <SheetTitle className="break-words font-mono text-sm font-medium">
              {subagent.type} · {modelChip(subagent.model, subagent.effort)}
            </SheetTitle>
            {subagent.description === '' ? null : (
              <SheetDescription className="break-words text-sm text-term-dim">{subagent.description}</SheetDescription>
            )}
          </div>
          <Button ref={closeButton} type="button" variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close transcript" className="shrink-0">
            <X aria-hidden="true" />
          </Button>
        </header>
        <div className="min-h-0 flex-1">{body}</div>
      </SheetContent>
    </Sheet>
  )
}

interface PanelProps {
  sessionId: string
  subagents: SubagentSummary[]
  now: number
  /** The server has dropped the session: its subagents' transcripts are no longer read. */
  removed?: boolean
}

/**
 * The subagents of a session, the running ones first and each group newest first, each with its exact model, effort and context. A subagent that has
 * a transcript has a button that opens it in a drawer.
 */
export function SubagentPanel({ sessionId, subagents, now, removed = false }: PanelProps) {
  const headingId = useId()
  const [opened, setOpened] = useState<{ toolUseId: string; agentId: string; opener: HTMLElement } | null>(null)
  const ordered = useMemo(() => orderSubagents(subagents), [subagents])
  const shown = opened === null ? undefined : subagents.find((subagent) => subagent.toolUseId === opened.toolUseId)
  const close = useCallback(() => setOpened(null), [])

  // A subagent that is no longer in the list takes its drawer with it for good: when it comes back, nothing opens by itself.
  if (opened !== null && shown === undefined) setOpened(null)

  return (
    <aside aria-labelledby={headingId} className="flex max-h-[60vh] min-w-0 flex-col overflow-hidden border border-term-line lg:h-full lg:max-h-none">
      <h2 id={headingId} className="shrink-0 px-3 pt-2.5 text-xs uppercase tracking-wide text-term-dim">
        Subagents <span className="tabular-nums">{subagents.length}</span>
      </h2>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {subagents.length === 0 ? (
          <p className="text-xs text-term-dim">no subagents</p>
        ) : (
          <SubagentTree
            subagents={ordered}
            now={now}
            onOpen={(subagent, opener) => setOpened({ toolUseId: subagent.toolUseId, agentId: subagent.agentId, opener })}
          />
        )}
      </div>
      {opened !== null && shown !== undefined ? (
        // One drawer for each subagent: switching to another starts a new one (one read, and the focus goes back to the button just used).
        <SubagentDrawer key={opened.agentId} sessionId={sessionId} agentId={opened.agentId} subagent={shown} removed={removed} opener={opened.opener} onClose={close} />
      ) : null}
    </aside>
  )
}
