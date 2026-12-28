import type { InboxItem, SessionSummary } from '@taskmaster/shared'
import { type ReactNode, useState } from 'react'
import { answerAutopilot } from '../../api/client'
import { useDialogOpen } from '../../hooks/useDialogOpen'
import type { useInbox } from '../../hooks/useInbox'
import { useKeys } from '../../hooks/useKeys'
import { useSessions } from '../../hooks/useSessions'
import { KeyHints } from '../term/KeyHints'
import { AsksCard } from './AsksCard'
import { DecisionCard } from './DecisionCard'
import { FinishedCard } from './FinishedCard'
import { GateCard } from './GateCard'
import { cardKeys, pressCardKey } from './parts'

const MOVE_HINT = { key: '↑ ↓ j k', label: 'move' }
const LETTERS = ['y', 'n', 't', 's', 'o']

/** The hint line names only keys some shown card binds; the question keys show while a question is picked. */
function hintsFor(items: InboxItem[], picked: InboxItem | undefined, sessions: SessionSummary[] | undefined) {
  const bound = new Set(items.flatMap((item) => cardKeys(item, sessions)))
  const letters = LETTERS.filter((key) => bound.has(key))
  const keys = [MOVE_HINT]
  if (letters.length > 0) keys.push({ key: letters.join(' '), label: 'press a card button' })
  if (picked?.kind === 'question') keys.push({ key: '1-9', label: 'pick' }, { key: 'enter', label: 'send' })
  return keys
}

interface Props {
  items: InboxItem[]
  inbox: ReturnType<typeof useInbox>
  now: number
  /** The id of the card to highlight (`?item=`). */
  target?: string | null
  /** Draws a proposal item; a list without proposals leaves it out. */
  renderProposal?: (item: InboxItem, flags: { highlighted: boolean; selected: boolean }) => ReactNode
}

/** The inbox's cards with their selection and keys, shared by the Inbox and the Session page. Nothing when `items` is empty. */
export function CardList({ items, inbox, now, target = null, renderProposal }: Props) {
  const dialogOpen = useDialogOpen()
  const sessionsQuery = useSessions(true)
  const sessions = sessionsQuery.isPending ? undefined : (sessionsQuery.data ?? [])
  // R215: the picked id is checked in render, so the render that drops the picked card already has no selection.
  const [picked, setPicked] = useState<string | null>(null)
  const ids = items.map((item) => item.id)
  if (picked !== null && !ids.includes(picked)) setPicked(null)
  const selectedId = picked !== null && ids.includes(picked) ? picked : null
  const current = items.find((item) => item.id === selectedId)
  // Focus leaves the old card on every pick, or Enter on one of its buttons would still act on it (R215).
  const pick = (id: string) => {
    setPicked(id)
    const cardOf = () => document.activeElement?.closest('[data-item]') ?? null
    const old = cardOf()
    if (old === null || old.getAttribute('data-item') === id) return
    document.querySelector<HTMLElement>(`[data-item="${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
    if (cardOf() === old) (document.activeElement as HTMLElement).blur()
  }
  // False when nothing moves, so the key keeps its default.
  const move = (step: 1 | -1): void | false => {
    if (ids.length === 0) return false
    if (selectedId === null && target !== null && ids.includes(target)) return void pick(target)
    const at = selectedId === null ? -1 : ids.indexOf(selectedId)
    const next = ids[at < 0 ? 0 : Math.min(Math.max(at + step, 0), ids.length - 1)]
    if (next === selectedId) return false
    pick(next)
  }
  const settled = () => void inbox.refresh()

  // Rebuilt each render: a key is bound only when the selected card shows its button, so no other key is swallowed.
  const bindings: Record<string, () => void | false> = { j: () => move(1), k: () => move(-1), ArrowDown: () => move(1), ArrowUp: () => move(-1) }
  if (current !== undefined) for (const key of cardKeys(current, sessions)) bindings[key] = () => pressCardKey(current.id, key)
  useKeys(bindings, !dialogOpen)

  const draw = (item: InboxItem): ReactNode => {
    const highlighted = item.id === target
    const selected = item.id === selectedId
    switch (item.kind) {
      case 'permission':
      case 'question':
      case 'plan':
        return <DecisionCard item={item} now={now} highlighted={highlighted} selected={selected} onAnswer={inbox.answer} onRelease={inbox.release} onGone={settled} />
      case 'finished':
        return <FinishedCard item={item} now={now} highlighted={highlighted} selected={selected} onSeen={inbox.seen} onGone={settled} />
      case 'asks':
        return <AsksCard item={item} now={now} highlighted={highlighted} selected={selected} onSeen={inbox.seen} onGone={settled} />
      case 'gate': {
        const run = item.autopilot
        if (run == null) return null
        return <GateCard key={`${run.key}-${String(run.card?.at)}`} run={run} now={now} highlighted={highlighted} selected={selected} onAnswer={async (answer) => { await answerAutopilot(run.key, answer); settled() }} />
      }
      case 'proposal':
        return renderProposal?.(item, { highlighted, selected }) ?? null
    }
  }

  if (items.length === 0) return null
  return (
    <>
      <KeyHints keys={hintsFor(items, current, sessions)} />
      <div className="flex max-w-3xl flex-col gap-3">
        {items.map((item) => (
          // A click or focus inside a card picks it, so Enter acts only on the card Meet last touched (R215).
          <div key={item.id} onPointerDownCapture={() => setPicked(item.id)} onFocusCapture={() => setPicked(item.id)}>
            {draw(item)}
          </div>
        ))}
      </div>
    </>
  )
}
