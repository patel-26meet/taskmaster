import type { InboxItem, SessionSummary } from '@taskmaster/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { latestStream, stubEventSource, stubFetch } from '../test/fakes'
import { decisionRequest, inboxItem, NOW, session } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Board } from './Board'

const DAY = 86_400_000

function Where() {
  const location = useLocation()
  return <p data-testid="where">{location.pathname + location.search}</p>
}

function renderBoard() {
  return render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter>
        <Routes>
          <Route path="/" element={<Board />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const finishedItem = (id: string, over: Partial<InboxItem> = {}): InboxItem =>
  inboxItem({
    id: `fin:${id}`, kind: 'finished', sessionId: id, name: id, decision: null, at: NOW - 3_600_000,
    turn: { startedAt: NOW - 7_200_000, endedAt: NOW - 3_600_000, toolCalls: 1, filesEdited: [], commits: [], pushed: false, failedCommand: null, lastMessage: `done with ${id}`, lastText: null },
    ...over,
  })

const lane = (name: string) => within(screen.getByRole('region', { name: new RegExp(name) }))

function serve(sessions: SessionSummary[], inbox: InboxItem[] | 'fail' = [], everything: SessionSummary[] = sessions) {
  return stubFetch({
    '/api/sessions': sessions,
    '/api/sessions?all=true': everything,
    ...(inbox === 'fail' ? {} : { '/api/inbox': inbox }),
  })
}

const fixtures = [
  session({ sessionId: 'w1', name: 'waiting-one', state: 'waiting', updatedAt: NOW - 5_000 }),
  session({ sessionId: 'f1', name: 'finished-one', state: 'idle' }),
  session({ sessionId: 'q1', name: 'quiet-one', state: 'stale', activity: 'The plan is saved', updatedAt: NOW - 5 * DAY }),
  session({ sessionId: 'k1', name: 'working-one', state: 'working', activity: 'Running browser_batch' }),
  session({ sessionId: 'i1', name: 'idle-one', state: 'idle' }),
  session({ sessionId: 'e1', name: 'ended-one', state: 'done', endReason: 'process gone' }),
]

beforeEach(() => {
  stubEventSource()
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
})

describe('Board', () => {
  it('says loading while the sessions load, without lanes', async () => {
    serve(fixtures, [finishedItem('f1')])
    renderBoard()
    expect(screen.getByText('loading sessions…')).toBeInTheDocument()
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
    await screen.findByText('waiting-one')
  })

  it('says there are no sessions in the workspace, with the toggle as a hint', async () => {
    serve([])
    renderBoard()
    expect(await screen.findByText('no sessions in the workspace')).toBeInTheDocument()
    expect(screen.getByText(/show outside workspace/, { selector: 'p *, p' })).toBeInTheDocument()
  })

  it('draws the prompt, the three lanes with bracket counts, the working strip and closed fold rows', async () => {
    serve(fixtures, [finishedItem('f1')])
    renderBoard()
    await screen.findByText('waiting-one')

    expect(screen.getByTestId('prompt')).toHaveTextContent('board')
    expect(screen.getByRole('heading', { name: '1 needs you' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '1 finished' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '1 gone quiet · 3 weekdays+' })).toBeInTheDocument()
    expect(lane('needs you').getByText('waiting-one')).toBeInTheDocument()
    expect(lane('finished').getByText('finished-one')).toBeInTheDocument()
    expect(lane('finished').getByText(/done with f1/)).toBeInTheDocument()
    expect(lane('gone quiet').getByText('quiet-one')).toBeInTheDocument()
    expect(screen.getByText('[1 working]')).toBeInTheDocument()
    expect(screen.getByText('working-one')).toBeInTheDocument()
    expect(screen.getByText('Running browser_batch')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /\[1 idle\]/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: /\[1 ended\]/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('idle-one')).not.toBeInTheDocument()
    expect(screen.queryByText('ended-one')).not.toBeInTheDocument()
  })

  it('lists the idle and ended sessions as one-line rows when a fold row is opened', async () => {
    const user = userEvent.setup()
    serve(fixtures, [])
    renderBoard()
    await screen.findByText('waiting-one')

    await user.click(screen.getByRole('button', { name: /\[2 idle\]/ }))
    await user.click(screen.getByRole('button', { name: /\[1 ended\]/ }))

    expect(screen.getByRole('link', { name: /idle-one/ })).toHaveAttribute('href', '/terminals/i1')
    expect(screen.getByRole('link', { name: /ended-one/ })).toHaveAttribute('href', '/terminals/e1')
  })

  it('says what an empty lane means', async () => {
    serve([session({ sessionId: 'i1', name: 'idle-one', state: 'idle' })], [])
    renderBoard()
    await screen.findByRole('region', { name: /needs you/ })

    expect(lane('needs you').getByText('nothing waiting on you')).toBeInTheDocument()
    expect(lane('finished').getByText('nothing new')).toBeInTheDocument()
    expect(lane('gone quiet').getByText('nothing quiet')).toBeInTheDocument()
  })

  it('shows the kill warning once per lane, and only when a shown card has a kill line', async () => {
    const warning = /kill <pid> ends that terminal's Claude session/
    serve([
      session({ sessionId: 'a', name: 'quiet-a', state: 'stale', kind: 'interactive', pid: 101, updatedAt: NOW - 5 * DAY }),
      session({ sessionId: 'b', name: 'quiet-b', state: 'stale', kind: 'interactive', pid: 102, updatedAt: NOW - 6 * DAY }),
    ])
    const first = renderBoard()
    await screen.findByText('quiet-a')
    expect(screen.getAllByText(warning)).toHaveLength(1)
    expect(lane('gone quiet').getByText(warning)).toBeInTheDocument()
    first.unmount()

    serve([
      session({ sessionId: 'c', name: 'quiet-c', state: 'stale', kind: 'background', agentsId: 'bg-1', updatedAt: NOW - 5 * DAY }),
      session({ sessionId: 'd', name: 'quiet-d', state: 'stale', kind: 'background', agentsId: 'bg-2', updatedAt: NOW - 6 * DAY }),
    ])
    renderBoard()
    await screen.findByText('quiet-c')
    expect(screen.queryByText(warning)).not.toBeInTheDocument()
  })

  it('shows 8 finished and expands the rest in place; 5 quiet likewise', async () => {
    const user = userEvent.setup()
    const finished = Array.from({ length: 11 }, (_, n) => session({ sessionId: `f${n}`, name: `fin-${String(n).padStart(2, '0')}`, state: 'idle' }))
    const quiet = Array.from({ length: 60 }, (_, n) => session({ sessionId: `q${n}`, name: `qt-${String(n).padStart(2, '0')}`, state: 'stale', updatedAt: NOW - (3 + n) * DAY }))
    serve([...finished, ...quiet], finished.map((s, n) => finishedItem(s.sessionId, { at: NOW - 1_000 * n })))
    renderBoard()
    await screen.findByText('fin-00')

    expect(screen.getByRole('heading', { name: '11 finished' })).toBeInTheDocument()
    expect(lane('finished').getAllByRole('link')).toHaveLength(8)
    expect(lane('gone quiet').getAllByRole('link')).toHaveLength(5)

    await user.click(lane('finished').getByRole('button', { name: '+ 3 more' }))
    expect(lane('finished').getAllByRole('link')).toHaveLength(11)
    expect(lane('finished').queryByRole('button', { name: /more/ })).not.toBeInTheDocument()

    await user.click(lane('gone quiet').getByRole('button', { name: '+ 55 more' }))
    expect(lane('gone quiet').getAllByRole('link')).toHaveLength(60)
  })

  it('refetches with all=true for the toggle, and the toggle never hides a decision outside the workspace', async () => {
    const user = userEvent.setup()
    const outside = session({ sessionId: 'x1', name: 'scratch-3c', repo: '/Users/meet/elsewhere', state: 'working' })
    const asking = session({ sessionId: 'x2', name: 'far-away', repo: '/Users/meet/elsewhere', state: 'working' })
    const decision = inboxItem({ id: 'd9', sessionId: 'x2', name: 'far-away', decision: decisionRequest({ id: 'd9', sessionId: 'x2' }) })
    const stub = serve(fixtures, [decision], [...fixtures, outside, asking])
    renderBoard()
    await screen.findByText('waiting-one')

    expect(lane('needs you').getByText('far-away')).toBeInTheDocument()
    expect(lane('needs you').getByText('waiting-one')).toBeInTheDocument()
    expect(screen.queryByText('scratch-3c')).not.toBeInTheDocument()
    const toggle = screen.getByRole('checkbox', { name: 'show outside workspace' })

    await user.click(toggle)

    expect(await screen.findByText('scratch-3c')).toBeInTheDocument()
    expect(stub).toHaveBeenCalledWith('/api/sessions?all=true')
    expect(screen.getAllByText('far-away')).toHaveLength(1)

    await user.click(toggle)
    await waitFor(() => expect(screen.queryByText('scratch-3c')).not.toBeInTheDocument())
    expect(lane('needs you').getByText('far-away')).toBeInTheDocument()
  })

  it('keeps a waiting session outside the workspace in needs you with the toggle off', async () => {
    const outside = session({ sessionId: 'x1', name: 'scratch-3c', repo: '/Users/meet/elsewhere', state: 'waiting' })
    serve(fixtures, [], [...fixtures, outside])
    renderBoard()
    await screen.findByText('waiting-one')

    expect(await lane('needs you').findByText('scratch-3c')).toBeInTheDocument()
  })

  it('falls back to waiting sessions with an alert when the inbox cannot be loaded', async () => {
    serve(fixtures, 'fail')
    renderBoard()
    await screen.findByText('waiting-one')

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the inbox; needs you shows waiting sessions only')
    expect(lane('needs you').getByText('waiting-one')).toBeInTheDocument()
    expect(lane('finished').getByText('nothing new')).toBeInTheDocument()
  })

  it('shows an alert and no lanes when the sessions cannot be loaded', async () => {
    stubFetch({})
    renderBoard()

    const alert = await screen.findByText(/could not load sessions:/)
    expect(alert).toHaveTextContent('404')
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('links every item to its session page, and an item with no session to the inbox', async () => {
    const decision = inboxItem({ id: 'd1', sessionId: 'w1', name: 'waiting-one' })
    serve(fixtures, [decision, finishedItem('f1')])
    renderBoard()
    await screen.findByText('waiting-one')

    expect(lane('needs you').getByRole('link')).toHaveAttribute('href', '/terminals/w1')
    expect(lane('finished').getByRole('link')).toHaveAttribute('href', '/terminals/f1')
    expect(lane('gone quiet').getByRole('link')).toHaveAttribute('href', '/terminals/q1')
    expect(screen.getByRole('link', { name: /working-one/ })).toHaveAttribute('href', '/terminals/k1')
  })

  it('links a decision whose session is not in the list to its inbox card', async () => {
    serve(fixtures, [inboxItem({ id: 'd5', sessionId: 'outside', name: 'outside-one' })])
    renderBoard()
    await screen.findByText('outside-one')

    expect(screen.getByRole('link', { name: /outside-one/ })).toHaveAttribute('href', '/inbox?item=d5')
  })

  it('says what is asked: permission, and a waiting session without an inbox item', async () => {
    const decision = inboxItem({ id: 'd1', sessionId: 'w2', name: 'perm-one', decision: decisionRequest({ id: 'd1', sessionId: 'w2', toolName: 'Bash', input: { command: 'git commit' } }) })
    serve([...fixtures, session({ sessionId: 'w2', name: 'perm-one', state: 'working' })], [decision])
    renderBoard()
    await screen.findByText('perm-one')

    expect(lane('needs you').getByText('needs permission: Bash git commit')).toBeInTheDocument()
  })

  it('walks needs, finished, quiet, working with j and k, and opens the selection with enter', async () => {
    const user = userEvent.setup()
    const sessions = [
      session({ sessionId: 'w1', name: 'waiting-one', state: 'waiting' }),
      session({ sessionId: 'f1', name: 'finished-one', state: 'idle' }),
      session({ sessionId: 'q1', name: 'quiet-one', state: 'stale', updatedAt: NOW - 5 * DAY }),
      session({ sessionId: 'k1', name: 'working-one', state: 'working' }),
    ]
    serve(sessions, [finishedItem('f1')])
    renderBoard()
    await screen.findByText('waiting-one')
    const current = () => document.querySelector('[aria-current="true"]')

    await user.keyboard('j')
    expect(current()).toHaveTextContent('waiting-one')
    await user.keyboard('j')
    expect(current()).toHaveTextContent('finished-one')
    await user.keyboard('jj')
    expect(current()).toHaveTextContent('working-one')
    await user.keyboard('k')
    expect(current()).toHaveTextContent('quiet-one')
    await user.keyboard('kk')
    await user.keyboard('j')
    await user.keyboard('{Enter}')

    expect(await screen.findByTestId('where')).toHaveTextContent('/terminals/f1')
  })

  it('moves with the arrow keys like j and k, and not in a field', async () => {
    const user = userEvent.setup()
    serve([session({ sessionId: 'w1', name: 'waiting-one', state: 'waiting' }), session({ sessionId: 'k1', name: 'working-one', state: 'working' })], [])
    renderBoard()
    await screen.findByText('waiting-one')
    const current = () => document.querySelector('[aria-current="true"]')

    await user.keyboard('{ArrowDown}')
    expect(current()).toHaveTextContent('waiting-one')
    await user.keyboard('{ArrowDown}')
    expect(current()).toHaveTextContent('working-one')
    await user.keyboard('{ArrowUp}')
    expect(current()).toHaveTextContent('waiting-one')
    await user.click(screen.getByRole('checkbox'))
    await user.keyboard('{ArrowDown}')
    expect(current()).toHaveTextContent('waiting-one')
  })

  it('ignores the keys while a dialog is open', async () => {
    const user = userEvent.setup()
    serve(fixtures, [])
    renderBoard()
    await screen.findByText('waiting-one')
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.append(dialog)

    await user.keyboard('j')
    await new Promise((resolve) => setTimeout(resolve))
    expect(document.querySelector('[aria-current="true"]')).toBeNull()

    dialog.remove()
    await waitFor(async () => {
      await user.keyboard('j')
      expect(document.querySelector('[aria-current="true"]')).not.toBeNull()
    })
  })

  it('shows the key hints', async () => {
    serve(fixtures, [])
    renderBoard()
    await screen.findByText('waiting-one')
    expect(screen.getByText('move', { exact: false }).closest('p')).toHaveTextContent('↑ ↓ j k move · enter open')
  })

  it('moves an item to its new place when the stream says the session changed', async () => {
    serve(fixtures, [])
    renderBoard()
    await screen.findByText('waiting-one')

    act(() => latestStream().emit('session', { ...fixtures[3], state: 'waiting', activity: 'Needs permission: Bash ls' }))

    expect(await lane('needs you').findByText('working-one')).toBeInTheDocument()
  })

  it('lets a long repo path truncate in a fold row, and offsets the selected outline like the focus ring', async () => {
    const user = userEvent.setup()
    const repo = '/Users/meet/' + 'deep/'.repeat(30)
    serve([session({ sessionId: 'i1', name: 'idle-one', state: 'idle', repo }), session({ sessionId: 'w1', state: 'waiting' })], [])
    renderBoard()
    await user.click(await screen.findByRole('checkbox', { name: 'show outside workspace' }))
    await user.click(screen.getByRole('button', { name: /idle/ }))
    expect(screen.getByText(repo)).toHaveClass('truncate')

    await user.keyboard('j')
    expect(document.querySelector('[aria-current="true"]')).toHaveClass('outline-offset-2')
  })

  it('truncates a 120-character working name', async () => {
    const name = 'y'.repeat(120)
    serve([session({ sessionId: 'k1', name, state: 'working' })], [])
    renderBoard()
    expect(await screen.findByText(name)).toHaveClass('truncate')
  })

  it('shows a session once after the toggle is used and a frame moves it', async () => {
    const user = userEvent.setup()
    serve(fixtures, [])
    renderBoard()
    await screen.findByText('waiting-one')
    const toggle = screen.getByRole('checkbox', { name: 'show outside workspace' })

    await user.click(toggle)
    act(() => latestStream().emit('session', { ...fixtures[3], state: 'stale', updatedAt: NOW - 4 * DAY }))
    await lane('gone quiet').findByText('working-one')
    await user.click(toggle)

    expect(screen.getAllByText('working-one')).toHaveLength(1)
    expect(lane('gone quiet').getByText('working-one')).toBeInTheDocument()
  })

  it('truncates a 120-character name', async () => {
    const name = 'x'.repeat(120)
    serve([session({ sessionId: 'w1', name, state: 'waiting' })], [])
    renderBoard()
    expect(await screen.findByText(name)).toHaveClass('truncate')
  })

  it('tags a card whose session works on a ticket', async () => {
    serve([session({ sessionId: 't1', name: 'ticket-one', state: 'waiting', ticket: 'AS-657', updatedAt: NOW - 5_000 })])
    renderBoard()

    expect(await screen.findByText('AS-657')).toBeInTheDocument()
  })

  it('keeps the ticket tag when the name is long', async () => {
    serve([session({ sessionId: 't2', name: 'y'.repeat(120), state: 'waiting', ticket: 'AS-657', updatedAt: NOW - 5_000 })])
    renderBoard()

    const tag = await screen.findByText('AS-657')
    expect(tag.closest('.truncate')).toBeNull()
  })
})
