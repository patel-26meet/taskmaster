import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEventSource, stubFetch } from '../test/fakes'
import { NOW, decisionRequest, glossaryProposal, inboxItem, session } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Inbox } from './Inbox'

function renderPage(items: unknown[], path = '/inbox', extra: Record<string, unknown> = {}) {
  const fetchStub = stubFetch({
    '/api/inbox': items,
    '/api/glossary?includeRetired=true': { entries: [], invalid: [] },
    '/api/glossary/proposals': [],
    ...extra,
  })
  render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <Inbox />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return fetchStub
}

beforeEach(() => {
  stubEventSource()
  Element.prototype.scrollIntoView = vi.fn()
})

describe('Inbox page', () => {
  it('says when nothing waits', async () => {
    renderPage([])
    expect(await screen.findByText(/nothing needs you/)).toBeInTheDocument()
    expect(screen.getByText('[0 waiting]')).toBeInTheDocument()
  })

  it('lists a card for each kind of item', async () => {
    renderPage([
      inboxItem(),
      inboxItem({ id: 'fin:s2', kind: 'finished', decision: null, outcome: 'done', name: 'pipelines-d7', turn: { startedAt: 0, endedAt: 1000, toolCalls: 1, filesEdited: [], commits: [], pushed: false, failedCommand: null, lastMessage: 'ok', lastText: null } }),
      inboxItem({ id: 'ask:s3', kind: 'asks', decision: null, name: 'ask-session', ask: 'Which one?' }),
      inboxItem({ id: 'prop:replica-1', kind: 'proposal', decision: null, sessionId: null, name: null, proposal: glossaryProposal() }),
    ])

    expect(await screen.findByText('npm test')).toBeInTheDocument()
    expect(screen.getByText('pipelines-d7')).toBeInTheDocument()
    expect(screen.getByText('Which one?')).toBeInTheDocument()
    expect(screen.getByText('Meet said: spin up two replicas.')).toBeInTheDocument()
  })

  it('Tab to allow on one card, j, Enter does not allow the first', async () => {
    const fetchStub = renderPage([inboxItem(), inboxItem({ id: 'd2', decision: decisionRequest({ id: 'd2', input: { command: 'ls' } }) })], '/inbox', { '/api/decisions/d1/answer': {}, '/api/decisions/d2/answer': {} })
    const [allow] = await screen.findAllByRole('button', { name: '[y] allow' })
    allow.focus()
    await userEvent.keyboard('j{Enter}')
    expect(fetchStub.mock.calls.some(([url]) => String(url).includes('/d1/answer'))).toBe(false)
  })

  describe('focus leaves the old card on every pick', () => {
    const proposal = () => inboxItem({ id: 'prop:replica-1', kind: 'proposal', decision: null, sessionId: null, name: null, proposal: glossaryProposal(), at: NOW })
    const empty = () => inboxItem({ id: 'prop:none', kind: 'proposal', decision: null, sessionId: null, name: null, proposal: null, at: NOW })
    const asked = () =>
      inboxItem({
        kind: 'question',
        decision: decisionRequest({ kind: 'question', toolName: 'AskUserQuestion', input: { questions: [{ question: 'Which db?', header: 'DB', multiSelect: false, options: [{ label: 'Redis', description: '' }] }] } }),
      })
    const posted = (fetchStub: ReturnType<typeof renderPage>) => fetchStub.mock.calls.some(([url]) => String(url).includes('/d1/answer'))
    const route = { '/api/decisions/d1/answer': {} }

    it.each([
      ['a proposal card', proposal],
      ['an item that renders nothing', empty],
    ])('Enter after j onto %s does not allow the first card', async (_name, next) => {
      const fetchStub = renderPage([inboxItem(), next()], '/inbox', route)
      const allow = await screen.findByRole('button', { name: '[y] allow' })
      allow.focus()
      await userEvent.keyboard('j{Enter}')
      expect(posted(fetchStub)).toBe(false)
    })

    it.each([
      ['a proposal card', proposal],
      ['an item that renders nothing', empty],
    ])('Enter after j onto %s does not send a ready question', async (_name, next) => {
      const fetchStub = renderPage([asked(), next()], '/inbox', route)
      await userEvent.click(await screen.findByRole('button', { name: /Redis/ }))
      screen.getByRole('button', { name: 'Send' }).focus()
      await userEvent.keyboard('j{Enter}')
      expect(posted(fetchStub)).toBe(false)
    })
  })

  it('with ?item= and nothing picked, the first j picks the target card', async () => {
    renderPage([inboxItem(), inboxItem({ id: 'd2', decision: decisionRequest({ id: 'd2', input: { command: 'ls' } }) })], '/inbox?item=d2')
    await screen.findByText('ls')
    await userEvent.keyboard('j')
    expect(document.querySelector('[aria-current="true"]')).toHaveAttribute('data-item', 'd2')
  })

  it('does not prevent ArrowDown when there is no card to move to', async () => {
    renderPage([])
    await screen.findByText(/nothing needs you/)
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true, bubbles: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  })

  it('highlights and scrolls to the card of ?item=', async () => {
    renderPage([inboxItem(), inboxItem({ id: 'd2', decision: decisionRequest({ id: 'd2', input: { command: 'ls' } }) })], '/inbox?item=d2')

    const card = (await screen.findByText('ls')).closest('[data-item]')
    expect(card).toHaveAttribute('data-item', 'd2')
    expect(card).toHaveAttribute('data-highlighted', 'true')
    expect(card).toHaveClass('motion-safe:border-term-line-hi', 'motion-safe:animate-term-fade')
    expect(screen.getByText('npm test').closest('[data-item]')).toHaveAttribute('data-highlighted', 'false')
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
  })

  it('asks for notification permission from a button, never on load', async () => {
    const request = vi.fn().mockResolvedValue('granted')
    vi.stubGlobal('Notification', Object.assign(vi.fn(), { permission: 'default', requestPermission: request }))
    renderPage([])

    await screen.findByText(/nothing needs you/)
    expect(request).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: /notifications/i }))
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('answers a permission over the API and reads the inbox again', async () => {
    const fetchStub = renderPage([inboxItem()], '/inbox', { '/api/decisions/d1/answer': {} })

    await userEvent.click(await screen.findByRole('button', { name: '[y] allow' }))

    expect(fetchStub).toHaveBeenCalledWith('/api/decisions/d1/answer', expect.objectContaining({ method: 'POST', body: JSON.stringify({ kind: 'permission', behavior: 'allow' }) }))
    const reads = () => fetchStub.mock.calls.filter(([url]) => String(url) === '/api/inbox').length
    await waitFor(() => expect(reads()).toBe(2))
  })

  it('shows loading and the prompt', async () => {
    renderPage([])
    expect(screen.getByTestId('prompt')).toHaveTextContent('inbox')
    expect(screen.getByText('loading…')).toBeInTheDocument()
    await screen.findByText(/nothing needs you/)
  })
})

const finishedItem = (over: Record<string, unknown> = {}) =>
  inboxItem({ id: 'fin:s2', kind: 'finished', decision: null, outcome: 'done', sessionId: 's2', name: 'pipelines-d7', turn: { startedAt: 0, endedAt: 1000, toolCalls: 1, filesEdited: [], commits: [], pushed: false, failedCommand: null, lastMessage: 'ok', lastText: null }, ...over })

describe('Inbox keys', () => {
  it('moves the selection with j and k', async () => {
    renderPage([inboxItem(), finishedItem()])
    await screen.findByText('npm test')
    const cards = () => document.querySelectorAll('[data-item]')
    expect(document.querySelector('[aria-current="true"]')).toBeNull()
    await userEvent.keyboard('j')
    expect(cards()[0]).toHaveAttribute('aria-current', 'true')
    expect(cards()[0]).toHaveClass('outline-term-blue')
    await userEvent.keyboard('j')
    expect(cards()[1]).toHaveAttribute('aria-current', 'true')
    await userEvent.keyboard('k')
    expect(cards()[0]).toHaveAttribute('aria-current', 'true')
  })

  it('moves with the arrow keys, and not in a field', async () => {
    renderPage([inboxItem(), finishedItem()])
    await screen.findByText('npm test')
    const cards = () => document.querySelectorAll('[data-item]')
    await userEvent.keyboard('{ArrowDown}')
    expect(cards()[0]).toHaveAttribute('aria-current', 'true')
    await userEvent.keyboard('{ArrowDown}')
    expect(cards()[1]).toHaveAttribute('aria-current', 'true')
    await userEvent.keyboard('{ArrowUp}')
    expect(cards()[0]).toHaveAttribute('aria-current', 'true')
    const field = document.createElement('input')
    document.body.append(field)
    field.focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(cards()[0]).toHaveAttribute('aria-current', 'true')
    field.remove()
  })

  it('y on the selected permission card allows it', async () => {
    const fetchStub = renderPage([inboxItem()], '/inbox', { '/api/decisions/d1/answer': {} })
    await screen.findByText('npm test')
    await userEvent.keyboard('jy')
    await waitFor(() => expect(fetchStub).toHaveBeenCalledWith('/api/decisions/d1/answer', expect.objectContaining({ body: JSON.stringify({ kind: 'permission', behavior: 'allow' }) })))
  })

  it('n focuses the reason box and posts nothing', async () => {
    const fetchStub = renderPage([inboxItem()], '/inbox', { '/api/decisions/d1/answer': {} })
    await screen.findByText('npm test')
    await userEvent.keyboard('jn')
    expect(screen.getByLabelText('Reason')).toHaveFocus()
    expect(screen.getByLabelText('Reason')).toHaveValue('')
    expect(fetchStub.mock.calls.some(([url]) => String(url).includes('/answer'))).toBe(false)
  })

  it('n on a plan focuses the feedback box', async () => {
    renderPage([inboxItem({ kind: 'plan', decision: decisionRequest({ kind: 'plan', toolName: 'ExitPlanMode', input: { plan: '# P' } }) })])
    await screen.findByRole('button', { name: '[y] approve' })
    await userEvent.keyboard('jn')
    expect(screen.getByLabelText('Feedback')).toHaveFocus()
  })

  it('keys do nothing while the reason box has focus', async () => {
    const fetchStub = renderPage([inboxItem()], '/inbox', { '/api/decisions/d1/answer': {} })
    await screen.findByText('npm test')
    await userEvent.keyboard('j')
    await userEvent.click(screen.getByLabelText('Reason'))
    await userEvent.keyboard('yn')
    expect(screen.getByLabelText('Reason')).toHaveValue('yn')
    expect(fetchStub.mock.calls.some(([url]) => String(url).includes('/answer'))).toBe(false)
  })

  it('y on an asks card does nothing, and its default is not prevented', async () => {
    const fetchStub = renderPage([inboxItem({ id: 'ask:s3', kind: 'asks', decision: null, ask: 'Which one?' })])
    await screen.findByText('Which one?')
    await userEvent.keyboard('j')
    const event = new KeyboardEvent('keydown', { key: 'y', cancelable: true, bubbles: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(fetchStub.mock.calls.some(([url]) => String(url).includes('/answer'))).toBe(false)
  })

  it('typing s and m in an asks reply box neither marks seen nor opens more', async () => {
    const fetchStub = renderPage(
      [inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which one?', askText: 'the whole text' })],
      '/inbox',
      { '/api/sessions?all=true': [session({ sessionId: 's1', kind: 'background', agentsId: 'ag1' })], '/api/inbox/ask%3As1/seen': {} },
    )
    const box = await screen.findByRole('textbox', { name: 'reply' })
    await userEvent.keyboard('j')
    await userEvent.click(box)
    await userEvent.keyboard('sm sm')
    expect(box).toHaveValue('sm sm')
    expect(screen.queryByText('the whole text')).not.toBeInTheDocument()
    expect(fetchStub.mock.calls.some(([url]) => String(url).includes('seen'))).toBe(false)
  })

  it('t asks the server to focus the terminal', async () => {
    const fetchStub = renderPage([inboxItem()], '/inbox', { '/api/sessions/s1/focus': { focused: true, fallback: null } })
    await screen.findByText('npm test')
    await userEvent.keyboard('jt')
    await waitFor(() => expect(fetchStub).toHaveBeenCalledWith('/api/sessions/s1/focus', expect.objectContaining({ method: 'POST' })))
  })

  it('s marks a finished card seen', async () => {
    const fetchStub = renderPage([finishedItem()], '/inbox', { '/api/inbox/fin%3As2/seen': {} })
    await screen.findByText('pipelines-d7')
    await userEvent.keyboard('js')
    await waitFor(() => expect(fetchStub.mock.calls.some(([url]) => String(url).includes('seen'))).toBe(true))
  })

  it('o opens the finished session', async () => {
    renderPage([finishedItem()])
    await screen.findByText('pipelines-d7')
    const link = screen.getByRole('link', { name: '[o] open session' })
    const click = vi.fn((event: Event) => event.preventDefault())
    link.addEventListener('click', click)
    await userEvent.keyboard('jo')
    expect(click).toHaveBeenCalled()
  })

  it('keys stay quiet while a dialog is open', async () => {
    const fetchStub = renderPage([inboxItem()], '/inbox', { '/api/decisions/d1/answer': {} })
    await screen.findByText('npm test')
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.append(dialog)
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull())
    await userEvent.keyboard('jy')
    dialog.remove()
    expect(fetchStub.mock.calls.some(([url]) => String(url).includes('/answer'))).toBe(false)
    expect(within(document.body).queryByRole('dialog')).toBeNull()
  })

  it.each([['j', 'j'], ['ArrowDown', '{ArrowDown}']])('selects nothing when the selected card leaves, until %s picks again', async (_name, pick) => {
    const queue = [inboxItem(), inboxItem({ id: 'd2', decision: decisionRequest({ id: 'd2', input: { command: 'ls' } }) })]
    let reads = 0
    const fetchStub = stubFetch({
      '/api/inbox': () => (reads++ === 0 ? queue : queue.slice(1)),
      '/api/glossary?includeRetired=true': { entries: [], invalid: [] },
      '/api/glossary/proposals': [],
      '/api/decisions/d2/answer': {},
    })
    const client = testQueryClient()
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/inbox']}>
          <Inbox />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await screen.findByText('npm test')
    await userEvent.keyboard(pick)
    let neighbourSelected = false
    const watch = new MutationObserver(() => {
      if (document.querySelector('[data-item="d2"][aria-current="true"]') !== null) neighbourSelected = true
    })
    watch.observe(document.body, { subtree: true, childList: true, attributes: true })
    await client.invalidateQueries()
    await waitFor(() => expect(screen.queryByText('npm test')).toBeNull())
    await waitFor(() => expect(document.querySelector('[aria-current="true"]')).toBeNull())
    watch.disconnect()
    expect(neighbourSelected).toBe(false)
    await userEvent.keyboard('y')
    expect(fetchStub.mock.calls.some(([url]) => String(url).includes('/answer'))).toBe(false)
    await userEvent.keyboard(`${pick}y`)
    await waitFor(() => expect(fetchStub).toHaveBeenCalledWith('/api/decisions/d2/answer', expect.anything()))
  })

  describe('on a question card', () => {
    const asking = (multiSelect = false) =>
      inboxItem({
        kind: 'question',
        decision: decisionRequest({
          kind: 'question',
          toolName: 'AskUserQuestion',
          input: { questions: [{ question: 'Which db?', header: 'DB', multiSelect, options: [{ label: 'Postgres', description: 'sql' }, { label: 'Redis', description: 'kv' }] }] },
        }),
      })
    const answered = (fetchStub: ReturnType<typeof renderPage>) => fetchStub.mock.calls.some(([url]) => String(url).includes('/answer'))
    const route = { '/api/decisions/d1/answer': {} }

    it('j 1 Enter sends the first option, and each option shows its digit', async () => {
      const fetchStub = renderPage([asking()], '/inbox', route)
      await screen.findByText('Which db?')
      expect(screen.getByText('[1]')).toBeInTheDocument()
      expect(screen.getByText('[2]')).toBeInTheDocument()
      await userEvent.keyboard('j1{Enter}')
      await waitFor(() =>
        expect(fetchStub).toHaveBeenCalledWith('/api/decisions/d1/answer', expect.objectContaining({ body: JSON.stringify({ kind: 'question', answers: { 'Which db?': 'Postgres' } }) })),
      )
    })

    it('a digit toggles an option of a multi-select', async () => {
      renderPage([asking(true)])
      await screen.findByText('Which db?')
      const redis = screen.getByRole('button', { name: /Redis/ })
      await userEvent.keyboard('j2')
      expect(redis).toHaveAttribute('aria-pressed', 'true')
      await userEvent.keyboard('2')
      expect(redis).toHaveAttribute('aria-pressed', 'false')
    })

    it('Enter before an answer posts nothing and is not prevented', async () => {
      const fetchStub = renderPage([asking()], '/inbox', route)
      await screen.findByText('Which db?')
      await userEvent.keyboard('j')
      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true })
      window.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
      expect(answered(fetchStub)).toBe(false)
    })

    it('Enter with one of two questions answered posts nothing and is not prevented', async () => {
      const two = inboxItem({
        kind: 'question',
        decision: decisionRequest({
          kind: 'question',
          toolName: 'AskUserQuestion',
          input: {
            questions: [
              { question: 'Which db?', header: 'DB', multiSelect: false, options: [{ label: 'Postgres', description: '' }] },
              { question: 'Which cache?', header: 'C', multiSelect: false, options: [{ label: 'Redis', description: '' }] },
            ],
          },
        }),
      })
      const fetchStub = renderPage([two], '/inbox', route)
      await screen.findByText('Which db?')
      await userEvent.keyboard('j1')
      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true })
      window.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
      expect(answered(fetchStub)).toBe(false)
    })

    it('Enter after a mouse pick sends, while the option still has focus', async () => {
      const fetchStub = renderPage([asking()], '/inbox', route)
      await userEvent.click(await screen.findByRole('button', { name: /Redis/ }))
      await userEvent.keyboard('{Enter}')
      await waitFor(() => expect(answered(fetchStub)).toBe(true))
      expect(fetchStub).toHaveBeenCalledWith('/api/decisions/d1/answer', expect.objectContaining({ body: JSON.stringify({ kind: 'question', answers: { 'Which db?': 'Redis' } }) }))
    })

    it('click an option on one card, j to the next, Enter posts nothing for the first (R215)', async () => {
      const other = inboxItem({ ...asking(), id: 'd2', at: NOW, decision: decisionRequest({ ...asking().decision!, id: 'd2' }) })
      const fetchStub = renderPage([asking(), other], '/inbox', { '/api/decisions/d1/answer': {}, '/api/decisions/d2/answer': {} })
      const [first] = await screen.findAllByRole('button', { name: /Redis/ })
      await userEvent.click(first)
      await userEvent.keyboard('j{Enter}')
      expect(answered(fetchStub)).toBe(false)
    })

    it('Focus the Send of card X once ready, j to the next card, Enter posts nothing for the first (focus follows the pick)', async () => {
      const other = inboxItem({ ...asking(), id: 'd2', at: NOW, decision: decisionRequest({ ...asking().decision!, id: 'd2' }) })
      const fetchStub = renderPage([asking(), other], '/inbox', { '/api/decisions/d1/answer': {}, '/api/decisions/d2/answer': {} })
      const [redis] = await screen.findAllByRole('button', { name: /Redis/ })
      await userEvent.click(redis)
      screen.getAllByRole('button', { name: 'Send' })[0].focus()
      await userEvent.keyboard('j{Enter}')
      expect(fetchStub.mock.calls.filter(([url]) => String(url).includes('/d1/answer'))).toHaveLength(0)
    })

    it('digits do nothing until a card is picked', async () => {
      renderPage([asking()])
      await screen.findByText('Which db?')
      await userEvent.keyboard('1')
      expect(screen.getByRole('button', { name: /Postgres/ })).toHaveAttribute('aria-pressed', 'false')
    })

    it('a digit typed in Other types it, and Enter there sends when ready', async () => {
      const fetchStub = renderPage([asking()], '/inbox', route)
      await screen.findByText('Which db?')
      await userEvent.keyboard('j')
      await userEvent.type(screen.getByLabelText('Other'), '{Enter}')
      expect(answered(fetchStub)).toBe(false)
      await userEvent.type(screen.getByLabelText('Other'), '7up{Enter}')
      expect(screen.getByLabelText('Other')).toHaveValue('7up')
      await waitFor(() => expect(answered(fetchStub)).toBe(true))
      await waitFor(() =>
        expect(fetchStub).toHaveBeenCalledWith('/api/decisions/d1/answer', expect.objectContaining({ body: JSON.stringify({ kind: 'question', answers: { 'Which db?': '7up' } }) })),
      )
    })

    it('Space on a focused option toggles it', async () => {
      renderPage([asking(true)])
      await screen.findByText('Which db?')
      const redis = screen.getByRole('button', { name: /Redis/ })
      redis.focus()
      await userEvent.keyboard(' ')
      expect(redis).toHaveAttribute('aria-pressed', 'true')
    })

    it('hints 1-9 and enter only while a question is picked', async () => {
      renderPage([asking()])
      await screen.findByText('Which db?')
      expect(screen.queryByText('1-9')).not.toBeInTheDocument()
      await userEvent.keyboard('j')
      expect(screen.getByText('1-9')).toBeInTheDocument()
      expect(screen.getByText('enter')).toBeInTheDocument()
    })
  })
})
