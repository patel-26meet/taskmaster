import { useVirtualizer } from '@tanstack/react-virtual'
import type { TranscriptRow } from '@taskmaster/shared'
import { memo, type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { formatClock } from '../lib/format'
import { headLine, rowKeys } from '../lib/transcript'
import { cn } from '../lib/utils'
import { ScrollArea } from './ui/scroll-area'

// What a row is expected to be tall, until it is measured: only the scroll bar and the first scroll see the guess.
const ESTIMATED_HEIGHT: Record<TranscriptRow['role'], number> = { user: 40, assistant: 56, tool: 24, meta: 24 }

// A transcript is read like a chat: it opens on its last row, and stays on it while new rows come in as long as the reader is
// within this many pixels of the end.
const AT_END_PX = 32

function RowTime({ at }: { at: number }) {
  if (at <= 0) return null // a row with no timestamp has 0 for its time
  return (
    <time
      dateTime={new Date(at).toISOString()}
      title={new Date(at).toLocaleString()}
      className="shrink-0 text-2xs tabular-nums text-term-dim"
    >
      {formatClock(at)}
    </time>
  )
}

/** What was said to the agent: `> text` behind an amber rule. A label says who, when it is not the person ("parent"). */
function UserRow({ row, label }: { row: TranscriptRow; label: string }) {
  return (
    <div data-row="user" className="flex min-w-0 items-start gap-2 border-l-2 border-term-amber pl-2.5 text-xs text-term-fg">
      <span aria-hidden="true" className="shrink-0 whitespace-pre text-term-amber">
        {'> '}
      </span>
      <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{row.text}</p>
      {label === 'you' ? null : <span className="shrink-0 text-2xs text-term-dim">{label}</span>}
      <RowTime at={row.at} />
    </div>
  )
}

/** What the assistant wrote: a dot and plain text. */
function AssistantRow({ row }: { row: TranscriptRow }) {
  return (
    <div className="flex min-w-0 items-start gap-2 text-xs text-term-fg">
      <span aria-hidden="true" className="shrink-0 whitespace-pre">
        {'● '}
      </span>
      <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{row.text}</p>
      <RowTime at={row.at} />
    </div>
  )
}

interface FoldedProps {
  head: ReactNode
  /** What goes before the head and keeps its width, outside the part that is cut with "…". */
  lead?: ReactNode
  text: string
  at: number
  /** The classes of the head's colour. */
  tone: string
  /** Indented under the call it answers. */
  indent?: boolean
  expanded: boolean
  onToggle: () => void
}

/**
 * A row that is one line until it is clicked, and then shows its whole text: a tool call or result, a line the harness wrote. It opens
 * and folds at once, with nothing that moves: the reader is reading.
 */
function FoldedRow({ head, lead, text, at, tone, indent = false, expanded, onToggle }: FoldedProps) {
  return (
    <div className={cn('min-w-0 text-xs', indent && 'pl-4')}>
      <button type="button" aria-expanded={expanded} onClick={onToggle} className={cn('flex w-full min-w-0 items-baseline gap-2 text-left', tone)}>
        {lead}
        <span className="min-w-0 flex-1 truncate">{head}</span>
        <RowTime at={at} />
      </button>
      {expanded ? (
        // Focusable, so that a keyboard can scroll it.
        <pre
          tabIndex={0}
          data-keys-scroll
          className={cn('mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-words border-l border-term-line pl-2.5 text-xs text-term-fg2', !indent && 'ml-4')}
        >
          {text}
        </pre>
      ) : null}
    </div>
  )
}

interface RowProps {
  row: TranscriptRow
  rowKey: string
  expanded: boolean
  /** The call of this row has a result that failed. */
  failed: boolean
  userLabel: string
  onToggle: (rowKey: string) => void
}

const Row = memo(function Row({ row, rowKey, expanded, failed, userLabel, onToggle }: RowProps) {
  const fold = () => onToggle(rowKey)
  switch (row.role) {
    case 'user':
      return <UserRow row={row} label={userLabel} />
    case 'assistant':
      return <AssistantRow row={row} />
    case 'meta':
      return <FoldedRow head={headLine(row.text)} text={row.text} at={row.at} tone="text-term-dim" expanded={expanded} onToggle={fold} />
    case 'tool':
      if (row.result !== undefined) {
        const tone = row.result.isError ? 'text-term-red' : 'text-term-dim'
        const lead = <span aria-hidden="true" className="shrink-0 whitespace-pre">{'⎿  '}</span>
        return <FoldedRow head={row.result.summary} lead={lead} text={row.text} at={row.at} tone={tone} indent expanded={expanded} onToggle={fold} />
      }
      if (row.tool !== undefined) {
        const lead = (
          <span data-testid="tool-dot" aria-hidden="true" className={cn('shrink-0 whitespace-pre', failed ? 'text-term-red' : 'text-term-green')}>
            {'● '}
          </span>
        )
        const head = (
          <>
            <b className={cn('font-semibold', failed ? 'text-term-red' : 'text-term-fg')}>{row.tool.name}</b>({row.tool.summary})
          </>
        )
        return <FoldedRow head={head} lead={lead} text={row.text} at={row.at} tone="text-term-fg2" expanded={expanded} onToggle={fold} />
      }
      return <FoldedRow head={headLine(row.text)} text={row.text} at={row.at} tone="text-term-fg2" expanded={expanded} onToggle={fold} />
  }
})

export interface TranscriptViewProps {
  /** Oldest first. */
  rows: TranscriptRow[]
  /** Whether a page of the transcript comes before the first of these rows. */
  hasEarlier: boolean
  onLoadEarlier: () => void
  /** The earlier rows are on their way. */
  loading?: boolean
  /**
   * What the `user` rows are labelled with: "you" in a session, whose prompts the human types. A subagent's prompts come from the agent
   * that started it, and its transcript says "parent".
   */
  userLabel?: string
}

/**
 * A transcript as a list of rows, in a scroll area that fills its parent's height. Only the rows in view are in the page
 * (`useVirtualizer`, rows measured as they are shown, in the viewport of the scroll area). User and assistant rows show their text; a
 * tool call or result and a line written by the harness (`meta`, which can be a compaction summary of 50 KB) are one line each until
 * they are clicked.
 *
 * Scroll position, as in a chat: the list opens on its last row and follows new rows while the reader is at the end, and when rows
 * are put in front of the others ("Load earlier") what the reader was looking at stays where it is. Both are the virtualizer's
 * `anchorTo: 'end'` and `followOnAppend`, which keep hold of the row at the top of the view by its key across a change in the
 * rows: the rows are keyed by `rowKeys`, which does not change for a row when pages come in before it.
 */
export function TranscriptView({ rows, hasEarlier, onLoadEarlier, loading = false, userLabel = 'you' }: TranscriptViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const keys = useMemo(() => rowKeys(rows), [rows])
  const failedCalls = useMemo(() => new Set(rows.flatMap((row) => (row.result?.isError ? [row.result.forToolUseId] : []))), [rows])
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())

  const toggle = useCallback((rowKey: string) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (!next.delete(rowKey)) next.add(rowKey)
      return next
    })
  }, [])

  const getItemKey = useCallback((index: number) => keys[index], [keys])
  // The lint rule is about React Compiler, which skips a component that holds the functions `useVirtualizer` returns; the compiler is
  // not used in this app, and nothing here memoizes on the virtualizer's results.
  // oxlint-disable-next-line react/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => ESTIMATED_HEIGHT[rows[index].role],
    getItemKey,
    overscan: 8,
    paddingStart: 8,
    paddingEnd: 8,
    anchorTo: 'end',
    followOnAppend: true,
    scrollEndThreshold: AT_END_PX,
  })

  // The first view is the end of the transcript. Rows that come later into a list that is empty are followed by `followOnAppend`.
  useLayoutEffect(() => {
    virtualizer.scrollToEnd()
  }, [virtualizer])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {hasEarlier ? (
        <div className="shrink-0 border-b border-term-line bg-term-bg px-3 py-1.5 text-xs">
          <button
            type="button"
            disabled={loading}
            onClick={onLoadEarlier}
            className="text-term-dim transition-colors duration-120 ease-out hover:text-term-fg active:translate-y-px disabled:active:translate-y-0"
          >
            {loading ? '[loading earlier…]' : '[load earlier]'}
          </button>
        </div>
      ) : null}
      <ScrollArea
        type="auto"
        className="min-h-0 flex-1"
        viewportRef={scrollRef}
        viewportProps={{
          role: 'region',
          'aria-label': 'Transcript',
          tabIndex: 0,
          'data-keys-scroll': '',
          // The focus ring is an outline just inside the edge of the region (the panel around it clips anything outside). It is not drawn
          // over the rows: they are placed absolutely and transformed, so they paint over it where they reach it; the `px-2` gutter keeps
          // them off the left and right edges, where the outline shows.
          className:
            'overscroll-contain px-2 focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-term-blue',
        }}
      >
        {rows.length === 0 ? (
          <p className="p-3 text-xs text-term-dim">no messages yet</p>
        ) : (
          <ol className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((item) => (
              <li
                key={item.key}
                data-index={item.index}
                ref={virtualizer.measureElement}
                aria-setsize={rows.length}
                aria-posinset={item.index + 1}
                className="absolute left-0 top-0 w-full pb-2"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <Row
                  row={rows[item.index]}
                  rowKey={keys[item.index]}
                  expanded={expanded.has(keys[item.index])}
                  failed={failedCalls.has(rows[item.index].tool?.id ?? '')}
                  userLabel={userLabel}
                  onToggle={toggle}
                />
              </li>
            ))}
          </ol>
        )}
      </ScrollArea>
    </div>
  )
}
