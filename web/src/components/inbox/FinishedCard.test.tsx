import { QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEventSource } from '../../test/fakes'
import { NOW, dispatch, inboxItem, session } from '../../test/fixtures'
import { testQueryClient } from '../../test/queryClient'
import { deferred } from '../../test/async'
import { AsksCard } from './AsksCard'
import { cardKeys, pressCardKey } from './parts'
import { FinishedCard } from './FinishedCard'

const finished = inboxItem({
  id: 'fin:s1', kind: 'finished', decision: null, outcome: 'failures',
  turn: {
    startedAt: NOW - 725_000, endedAt: NOW - 60_000, toolCalls: 9, filesEdited: ['a.ts', 'b.ts'],
    commits: [{ sha: 'abc1234def', message: 'fix retry' }], pushed: true, failedCommand: null,
    lastMessage: 'one\ntwo\nthree\nfour\nfive\nsix',
    lastText: null,
  },
})

function setupFinished(onSeen = vi.fn().mockResolvedValue(undefined)) {
  render(
    <MemoryRouter>
      <FinishedCard item={finished} now={NOW} onSeen={onSeen} onGone={() => {}} highlighted={false} />
    </MemoryRouter>,
  )
  return onSeen
}

describe('FinishedCard', () => {
  it('shows header, outcome, first 4 lines with more, files, commits and pushed', async () => {
    setupFinished()

    expect(screen.getByText('storefront-server-e7')).toBeInTheDocument()
    expect(screen.getByText('main')).toBeInTheDocument()
    expect(screen.getByText('11 m 5 s')).toBeInTheDocument()
    expect(screen.getByText('claude-fable-5-1')).toBeInTheDocument()
    expect(screen.getByText('Failures')).toBeInTheDocument()
    expect(screen.queryByText(/five/)).not.toBeInTheDocument()
    expect(screen.getByText(/four/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'more' }))
    expect(screen.getByText(/six/)).toBeInTheDocument()
    expect(screen.getByText('2 files edited')).toHaveAttribute('title', 'a.ts\nb.ts')
    expect(screen.getByText(/abc1234/)).toBeInTheDocument()
    expect(screen.getByText('pushed')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '[o] open session' })).toHaveAttribute('href', '/terminals/s1')
  })

  it('marks it seen', async () => {
    const onSeen = setupFinished()
    await userEvent.click(screen.getByRole('button', { name: '[s] mark seen' }))
    expect(onSeen).toHaveBeenCalledWith('fin:s1')
  })
})

describe('a card that is already gone', () => {
  it('says "already gone" on a 404 from mark seen and lets the card go', async () => {
    const onSeen = vi.fn().mockRejectedValue(Object.assign(new Error('not in the inbox'), { status: 404 }))
    setupFinished(onSeen)
    await userEvent.click(screen.getByRole('button', { name: '[s] mark seen' }))
    expect(await screen.findByText('already gone')).toBeInTheDocument()
    expect(screen.queryByText(/not in the inbox/)).not.toBeInTheDocument()
  })
})

function renderAsks(item = inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which branch?' }), onSeen = vi.fn().mockResolvedValue(undefined)) {
  render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter>
        <AsksCard item={item} now={NOW} onSeen={onSeen} onGone={() => {}} highlighted={false} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return onSeen
}

function stubAsksApi(kind: 'background' | 'interactive', extra: Record<string, unknown> = {}) {
  const stub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url.startsWith('/api/sessions?')) return Response.json([session({ sessionId: 's1', kind, agentsId: kind === 'background' ? 'ag1' : null })])
    if (url === '/api/dispatch') return Response.json([dispatch()])
    if (url in extra) return extra[url] as Response
    if (init?.method === 'POST') return Response.json({ ok: true }, { status: 202 })
    return Response.json({ error: 'not found' }, { status: 404 })
  })
  vi.stubGlobal('fetch', stub)
  return stub
}

const posted = (stub: ReturnType<typeof stubAsksApi>, url: string) =>
  stub.mock.calls.find(([called, init]) => String(called) === url && init?.method === 'POST')

describe('AsksCard', () => {
  beforeEach(() => stubEventSource())

  it('shows the ask line, goes to the terminal, and can be marked seen', async () => {
    const fetchStub = stubAsksApi('interactive', { '/api/sessions/s1/focus': Response.json({ focused: false, fallback: 'claude --resume s1' }) })
    const onSeen = renderAsks()

    expect(screen.getByText('Which branch?')).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: '[t] go to terminal' }))
    expect(await screen.findByText('claude --resume s1')).toBeInTheDocument()
    expect(fetchStub).toHaveBeenCalledWith('/api/sessions/s1/focus', expect.objectContaining({ method: 'POST' }))
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '[s] mark seen' }))
    expect(onSeen).toHaveBeenCalledWith('ask:s1')
  })

  it('[m] more shows the whole question as Markdown', async () => {
    stubAsksApi('interactive')
    renderAsks(inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which branch?', askText: 'Long intro.\n\nWhich **branch** do you want?\n\n- main\n- dev' }))
    await userEvent.click(screen.getByRole('button', { name: '[m] more' }))
    expect(screen.getByText('Long intro.')).toBeInTheDocument()
    expect(screen.getByText('branch').tagName).toBe('STRONG')
    expect(screen.getByText('dev')).toBeInTheDocument()
  })

  it('shows every line of a multi-line question, in a scrolling box, without opening more', async () => {
    stubAsksApi('interactive')
    renderAsks(inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which branch?', askText: 'Long intro.\n\nPick one:\n- main\n- dev\nWhich branch?' }))
    expect(screen.getByText('Long intro.')).toBeInTheDocument()
    expect(screen.getByText('main')).toBeInTheDocument()
    expect(screen.getByText('dev')).toBeInTheDocument()
    expect(screen.getByText('main').closest('[data-ask-text]')).toHaveClass('max-h-60', 'overflow-y-auto')
  })

  it('shows the options above a one-line closing question', async () => {
    stubAsksApi('interactive')
    renderAsks(inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which do you want?', askText: 'Pick one:\n- (a) X\n- (b) Y\n\nWhich do you want?' }))
    expect(screen.getByText('(a) X')).toBeInTheDocument()
    expect(screen.getByText('(b) Y')).toBeInTheDocument()
    expect(screen.getByText('Which do you want?')).toBeInTheDocument()
  })

  it('an asks card shows open terminal for a live background session, through its dispatch when it has one', async () => {
    stubAsksApi('background')
    renderAsks(inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which?', sessionId: 's1', dispatchId: 'dsp1' }))
    expect(await screen.findByRole('link', { name: 'open terminal' })).toHaveAttribute('href', '/terminals/dsp1')
  })

  it('an asks card shows no open terminal for a VS Code session', async () => {
    stubAsksApi('interactive')
    renderAsks(inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which?', sessionId: 's1' }))
    await screen.findByRole('button', { name: '[m] more' })
    expect(screen.queryByRole('link', { name: 'open terminal' })).not.toBeInTheDocument()
  })

  it('a dispatch card has the reply box and no Go to terminal, and a 202 marks it seen', async () => {
    const stub = stubAsksApi('background')
    const onSeen = renderAsks(inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which?', dispatchId: 'dsp1' }))
    const box = await screen.findByRole('textbox', { name: 'reply' })
    expect(screen.queryByRole('button', { name: '[t] go to terminal' })).not.toBeInTheDocument()
    await userEvent.type(box, 'the dev one')
    await userEvent.click(screen.getByRole('button', { name: '[cmd+enter] send' }))
    await vi.waitFor(() => expect(onSeen).toHaveBeenCalledWith('ask:s1'))
    expect(JSON.parse(String(posted(stub, '/api/dispatch/dsp1/reply')?.[1]?.body))).toMatchObject({ text: 'the dev one', source: 'inbox' })
    expect(box).toHaveValue('')
  })

  it('a background session without a dispatch posts {text} to the session reply route', async () => {
    const stub = stubAsksApi('background')
    const onSeen = renderAsks()
    const box = await screen.findByRole('textbox', { name: 'reply' })
    expect(screen.queryByRole('button', { name: '[t] go to terminal' })).not.toBeInTheDocument()
    await userEvent.type(box, 'go ahead')
    await userEvent.keyboard('{Control>}{Enter}{/Control}')
    await vi.waitFor(() => expect(onSeen).toHaveBeenCalledWith('ask:s1'))
    expect(JSON.parse(String(posted(stub, '/api/sessions/s1/reply')?.[1]?.body))).toEqual({ text: 'go ahead' })
    expect(box).toHaveValue('')
  })

  it.each([
    [409, 'reply in progress'],
    [409, 'session is working'],
    [409, 'reply through /api/dispatch/:id/reply'],
    [502, 'could not resume'],
  ])('keeps the text and shows the message for a %i "%s"', async (status, message) => {
    stubAsksApi('background', { '/api/sessions/s1/reply': Response.json({ error: message }, { status }) })
    const onSeen = renderAsks()
    const box = await screen.findByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'try')
    await userEvent.click(screen.getByRole('button', { name: '[cmd+enter] send' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(box).toHaveValue('try')
    expect(screen.queryByText('answered elsewhere')).not.toBeInTheDocument()
    expect(onSeen).not.toHaveBeenCalled()
  })

  it('I1: a dispatch reply that fails with 502 keeps the text and leaves the card unseen', async () => {
    stubAsksApi('background', { '/api/dispatch/dsp1/reply': Response.json({ error: 'could not stop' }, { status: 502 }) })
    const onSeen = renderAsks(inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which?', dispatchId: 'dsp1' }))
    const box = await screen.findByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'try')
    await userEvent.click(screen.getByRole('button', { name: '[cmd+enter] send' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('could not stop')
    expect(box).toHaveValue('try')
    expect(onSeen).not.toHaveBeenCalled()
  })

  it('an interactive session keeps Go to terminal and gets no reply box', async () => {
    stubAsksApi('interactive')
    renderAsks()
    expect(await screen.findByRole('button', { name: '[t] go to terminal' })).toBeInTheDocument()
    await vi.waitFor(() => expect(screen.queryByRole('textbox', { name: 'reply' })).not.toBeInTheDocument())
  })

  it('wraps a long token in the full text instead of scrolling sideways', async () => {
    stubAsksApi('interactive')
    renderAsks(inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which?', askText: `see ${'x'.repeat(300)}` }))
    await userEvent.click(screen.getByRole('button', { name: '[m] more' }))
    expect(screen.getByText(/x{300}/).closest('[data-ask-text]')).toHaveClass('break-words')
  })

  it('shows loading while the sessions load, not Go to terminal', async () => {
    const sessions = deferred<Response>()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('/api/sessions?')) return sessions.promise
      return Response.json([])
    }))
    renderAsks()
    expect(screen.getByText('loading…')).toHaveClass('text-term-dim')
    expect(screen.queryByRole('button', { name: '[t] go to terminal' })).not.toBeInTheDocument()
    sessions.resolve(Response.json([session({ sessionId: 's1', kind: 'background', agentsId: 'ag1' })]))
    expect(await screen.findByRole('textbox', { name: 'reply' })).toBeInTheDocument()
    expect(screen.queryByText('loading…')).not.toBeInTheDocument()
  })

  it('sends a double cmd+enter once', async () => {
    const stub = stubAsksApi('background')
    renderAsks()
    const box = await screen.findByRole('textbox', { name: 'reply' })
    await userEvent.type(box, 'once')
    act(() => {
      fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
      fireEvent.keyDown(box, { key: 'Enter', metaKey: true })
    })
    await vi.waitFor(() => expect(box).toHaveValue(''))
    expect(stub.mock.calls.filter(([url]) => String(url) === '/api/sessions/s1/reply')).toHaveLength(1)
  })
})

describe('cardKeys', () => {
  const asks = (over = {}) => inboxItem({ id: 'ask:s1', kind: 'asks', decision: null, ask: 'Which?', ...over })
  it('M8: binds t only when the card shows Go to terminal', () => {
    expect(cardKeys(asks(), [session({ sessionId: 's1', kind: 'interactive' })])).toContain('t')
    expect(cardKeys(asks(), [session({ sessionId: 's1', kind: 'background', agentsId: 'ag1' })])).not.toContain('t')
    expect(cardKeys(asks(), undefined)).not.toContain('t')
    expect(cardKeys(asks({ dispatchId: 'dsp1' }), [session({ sessionId: 's1', kind: 'interactive' })])).not.toContain('t')
  })
})

describe('pressCardKey', () => {
  it('returns false when the card has no button for the key', () => {
    document.body.innerHTML = '<article data-item="a"></article>'
    expect(pressCardKey('a', 't')).toBe(false)
  })
})
