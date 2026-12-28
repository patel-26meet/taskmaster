import type { InboxItem, SessionSummary, TurnFacts } from '@taskmaster/shared'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { LaneItem as Placed, Place } from '../../lib/lanes'
import { decisionRequest, inboxItem, NOW, session, subagent } from '../../test/fixtures'
import { LaneItem } from './LaneItem'

const turn = (lastMessage: string | null): TurnFacts => ({
  startedAt: NOW - 120_000, endedAt: NOW - 60_000, toolCalls: 3, filesEdited: [], commits: [], pushed: false, failedCommand: null, lastMessage, lastText: null,
})

function renderItem(over: Partial<SessionSummary> = {}, placeName: Place = 'needs', item: InboxItem | null = null, selected = false) {
  const s = session(over)
  const entry: Placed = { key: s.sessionId, place: placeName, session: s, item, at: s.updatedAt }
  return render(
    <MemoryRouter>
      <LaneItem entry={entry} now={NOW} selected={selected} />
    </MemoryRouter>,
  )
}
const renderCard = (over: Partial<SessionSummary> = {}) => renderItem(over, over.state === 'stale' ? 'quiet' : 'needs')

describe('LaneItem', () => {
  it('links to the session page, with or without an inbox item', () => {
    const { unmount } = renderItem({ sessionId: 's9', state: 'waiting' })
    expect(screen.getByRole('link')).toHaveAttribute('href', '/terminals/s9')
    unmount()
    renderItem({ sessionId: 's9', state: 'waiting' }, 'needs', inboxItem({ id: 'd7', sessionId: 's9' }))
    expect(screen.getByRole('link')).toHaveAttribute('href', '/terminals/s9')
  })

  it('shows open terminal for a live background session and not for a VS Code one', () => {
    const { unmount } = renderItem({ sessionId: 's9', kind: 'background', agentsId: 'ag9', state: 'working' }, 'working')
    expect(screen.getByRole('link', { name: 'open terminal' })).toHaveAttribute('href', '/terminals/s9')
    unmount()
    renderItem({ sessionId: 's9', kind: 'interactive', state: 'working' }, 'working')
    expect(screen.queryByRole('link', { name: 'open terminal' })).not.toBeInTheDocument()
  })

  it('links an item with no session in the list to its inbox card', () => {
    const entry: Placed = { key: 'd7', place: 'needs', session: null, item: inboxItem({ id: 'd7', sessionId: 'gone' }), at: 1 }
    render(
      <MemoryRouter>
        <LaneItem entry={entry} now={NOW} selected={false} />
      </MemoryRouter>,
    )
    expect(screen.getByRole('link')).toHaveAttribute('href', '/inbox?item=d7')
  })

  it('links a quiet item to the session page', () => {
    renderItem({ sessionId: 's9', state: 'stale' }, 'quiet')
    expect(screen.getByRole('link')).toHaveAttribute('href', '/terminals/s9')
  })

  it('truncates a long name and marks the selected item', () => {
    const { container } = renderItem({ name: 'n'.repeat(120), state: 'waiting' }, 'needs', null, true)
    expect(screen.getByText('n'.repeat(120))).toHaveClass('truncate')
    expect(container.querySelector('[aria-current="true"]')).not.toBeNull()
  })

  it('says what a permission asks, in amber', () => {
    renderItem({ state: 'waiting' }, 'needs', inboxItem({ decision: decisionRequest({ toolName: 'Bash', input: { command: 'git commit -m x' } }) }))
    expect(screen.getByText('needs permission: Bash git commit -m x')).toHaveClass('text-term-amber')
  })

  it('shows the first two lines of the last message of a finished item, and the subagent count', () => {
    renderItem(
      { subagents: [subagent(), subagent({ toolUseId: 't2' })] },
      'finished',
      inboxItem({ kind: 'finished', decision: null, turn: turn('first line\nsecond line\nthird line') }),
    )
    expect(screen.getByText(/first line/)).toHaveTextContent('first line second line')
    expect(screen.queryByText(/third line/)).not.toBeInTheDocument()
    expect(screen.getByText(/2 subagents/)).toBeInTheDocument()
  })

  describe('a stale session', () => {
    it('shows a stale background session how to stop it, by its agents id', () => {
      renderCard({ state: 'stale', kind: 'background', agentsId: 'bg-7f3a', job: null })

      expect(screen.getByText('claude stop bg-7f3a')).toBeInTheDocument()
    })

    it('falls back to the job id, then to the session id', () => {
      const job = { id: 'job-9', state: 'running', detail: '', result: null }
      const { unmount } = renderCard({ state: 'stale', kind: 'background', agentsId: null, job })
      expect(screen.getByText('claude stop job-9')).toBeInTheDocument()
      unmount()

      renderCard({ state: 'stale', kind: 'background', sessionId: 's1', agentsId: null, job: null })
      expect(screen.getByText('claude stop s1')).toBeInTheDocument()
    })

    it('shows a stale interactive session a kill line for its pid, without the warning', () => {
      renderCard({ state: 'stale', kind: 'interactive', pid: 41017 })

      expect(screen.getByText('kill 41017')).toBeInTheDocument()
      expect(screen.queryByText(/ends that terminal's Claude session/)).not.toBeInTheDocument()
      expect(screen.queryByText(/claude stop/)).not.toBeInTheDocument()
    })

    it('shows nothing to run for a stale interactive session with no pid', () => {
      renderCard({ state: 'stale', kind: 'interactive', pid: null })

      expect(screen.queryByText(/kill /)).not.toBeInTheDocument()
      expect(screen.queryByText(/ends that terminal's Claude session/)).not.toBeInTheDocument()
    })

    // A reply outranks stale, so a session parked on a question for weeks is waiting: the summary says apart from the state that the process has sat idle
    // past the stale threshold, and the card shows the line to stop it whenever it says so.
    it('shows the kill line for a waiting session whose process has sat idle past the stale threshold', () => {
      renderCard({ state: 'waiting', waitingFor: 'reply', askLine: 'Which one do you want me to ship first?', staleAged: true, kind: 'interactive', pid: 41017 })

      expect(screen.getByText('asking you: Which one do you want me to ship first?')).toBeInTheDocument()
      expect(screen.getByText('kill 41017')).toBeInTheDocument()
      expect(screen.queryByText(/ends that terminal's Claude session/)).not.toBeInTheDocument()
    })

    it('shows it for a waiting background session too, by its agents id', () => {
      renderCard({ state: 'waiting', waitingFor: 'reply', askLine: 'Should I go on?', staleAged: true, kind: 'background', agentsId: 'bg-7f3a' })

      expect(screen.getByText('claude stop bg-7f3a')).toBeInTheDocument()
    })

    it('shows none for a waiting session that is not that old', () => {
      renderCard({ state: 'waiting', waitingFor: 'reply', askLine: 'Which one do you want me to ship first?', staleAged: false, kind: 'interactive', pid: 41017 })

      expect(screen.queryByText(/kill /)).not.toBeInTheDocument()
      expect(screen.queryByText(/ends that terminal's Claude session/)).not.toBeInTheDocument()
    })

    it.each(['waiting', 'working', 'idle', 'done'] as const)('shows nothing to run for a %s session', (state) => {
      renderCard({ state, kind: 'background', agentsId: 'bg-7f3a', pid: 41017 })

      expect(screen.queryByText(/claude stop/)).not.toBeInTheDocument()
      expect(screen.queryByText(/kill /)).not.toBeInTheDocument()
    })

    it('copies the command when it is clicked, and says so', async () => {
      const user = userEvent.setup()
      renderCard({ state: 'stale', kind: 'background', agentsId: 'bg-7f3a' })

      await user.click(screen.getByRole('button', { name: /claude stop bg-7f3a/ }))

      expect(await navigator.clipboard.readText()).toBe('claude stop bg-7f3a')
      expect(await screen.findByText('copied')).toBeInTheDocument()
    })

    it('copies the kill line of an interactive session', async () => {
      const user = userEvent.setup()
      renderCard({ state: 'stale', kind: 'interactive', pid: 41017 })

      await user.click(screen.getByRole('button', { name: /kill 41017/ }))

      expect(await navigator.clipboard.readText()).toBe('kill 41017')
    })

    it('stops saying copied after a moment', async () => {
      // The clock still moves by itself (shouldAdvanceTime): Testing Library waits on timers it cannot advance under vitest.
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) })
      renderCard({ state: 'stale', kind: 'background', agentsId: 'bg-7f3a' })

      await user.click(screen.getByRole('button', { name: /claude stop bg-7f3a/ }))
      await vi.waitFor(() => expect(screen.getByText('copied')).toBeInTheDocument())

      act(() => {
        vi.advanceTimersByTime(2_000)
      })
      expect(screen.queryByText('copied')).not.toBeInTheDocument()
    })

    it('says so when the browser will not copy', async () => {
      const user = userEvent.setup()
      renderCard({ state: 'stale', kind: 'background', agentsId: 'bg-7f3a' })
      vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new DOMException('denied', 'NotAllowedError'))

      await user.click(screen.getByRole('button', { name: /claude stop bg-7f3a/ }))

      expect(await screen.findByText('copy failed')).toBeInTheDocument()
      expect(screen.queryByText('copied')).not.toBeInTheDocument()
    })
  })
})
