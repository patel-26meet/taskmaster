import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEventSource, stubFetch } from '../test/fakes'
import { session, subagent } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Terminals } from './Terminals'

vi.mock('../components/term/XTerm', () => ({
  XTerm: ({ id, focused }: { id: string; focused: boolean }) => <div data-testid={`xterm-${id}`} data-focused={String(focused)} />,
}))

function row(over: Record<string, unknown> = {}) {
  return {
    id: 't1', title: 'Fix retry', repo: 'Backend/x', branch: 'feat/a', ticket: null, model: 'opus', engine: 'claude',
    dispatchId: `d-${String(over.id ?? 't1')}`, sessionId: null, state: 'live', waitingFor: null, updatedAt: 100, ...over,
  }
}

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>
}

function renderPage(rows: unknown[], path = '/terminals', sessions: unknown[] = [], extra: Record<string, unknown> = {}) {
  const stub = stubFetch({ '/api/terminals': rows, '/api/sessions?all=true': sessions, ...extra })
  render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <Where />
        <Routes>
          <Route path="/terminals" element={<Terminals />} />
          <Route path="/terminals/:id" element={<Terminals />} />
          <Route path="/dispatch" element={<p>dispatch page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return stub
}

const many = (count: number) => Array.from({ length: count }, (_, i) => i + 1).map((n) => row({ id: `t${n}`, title: `Task ${n}`, updatedAt: n }))
const eight = () => many(8)

beforeEach(() => {
  localStorage.clear()
  stubEventSource()
})

describe('Terminals page', () => {
  it('shows the empty text with a link to Dispatch', async () => {
    renderPage([])
    expect(await screen.findByText(/No sessions yet\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Dispatch' })).toHaveAttribute('href', '/dispatch')
  })

  it('bare /terminals attaches nothing and asks to pick; a click attaches and sets the URL', async () => {
    renderPage([row({ id: 'a', title: 'Alpha', updatedAt: 2 }), row({ id: 'b', title: 'Beta', updatedAt: 1 })])
    expect(await screen.findByText('pick a session')).toBeInTheDocument()
    expect(screen.queryByTestId(/^xterm-/)).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^Alpha/ }))
    expect(await screen.findByTestId('xterm-a')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^Beta/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('/terminals/b')
    expect(await screen.findByTestId('xterm-b')).toBeInTheDocument()
    expect(screen.queryByTestId('xterm-a')).not.toBeInTheDocument()
  })

  it('toggle switches view and remembers it', async () => {
    renderPage(eight())
    await screen.findByRole('button', { name: /^Task 6/ })
    expect(screen.getByRole('button', { name: 'list' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'grid' }))
    expect(screen.getByRole('button', { name: 'grid' })).toHaveAttribute('aria-pressed', 'true')
    expect(localStorage.getItem('taskmaster.terminals.view')).toBe('grid')
  })

  it('starts in the remembered view', async () => {
    localStorage.setItem('taskmaster.terminals.view', 'grid')
    renderPage(eight())
    expect(await screen.findAllByTestId(/^xterm-/)).toHaveLength(6)
  })

  it('grid shows six tiles for eight live rows, outlines the waiting one and keeps the rest as chips', async () => {
    localStorage.setItem('taskmaster.terminals.view', 'grid')
    const rows = eight().map((r) => (r.id === 't5' ? { ...r, waitingFor: 'permission' } : r))
    renderPage(rows)
    const tiles = await screen.findAllByTestId(/^xterm-/)
    expect(tiles.map((t) => t.dataset.testid)).toEqual(['xterm-t1', 'xterm-t2', 'xterm-t3', 'xterm-t4', 'xterm-t5', 'xterm-t6'])
    expect(screen.getByTestId('tile-t5')).toHaveClass('border-term-amber')
    expect(screen.getByTestId('tile-t6')).not.toHaveClass('border-term-amber')
    expect(within(screen.getByTestId('tile-t5')).getByText('permission')).toHaveClass('text-term-amber')
    expect(screen.getByTestId('chip-t8')).toHaveAttribute('data-place', 'off')
    expect(screen.queryByTestId('row-t8')).not.toBeInTheDocument()
  })

  it('grid: one click focuses one tile, a double click opens it in list view', async () => {
    localStorage.setItem('taskmaster.terminals.view', 'grid')
    renderPage(eight())
    await screen.findAllByTestId(/^xterm-/)
    await userEvent.click(screen.getByTestId('tile-t5'))
    expect(screen.getByTestId('xterm-t5')).toHaveAttribute('data-focused', 'true')
    await userEvent.click(screen.getByTestId('tile-t4'))
    expect(screen.getByTestId('xterm-t5')).toHaveAttribute('data-focused', 'false')
    await userEvent.dblClick(screen.getByTestId('tile-t3'))
    expect(screen.getByTestId('where')).toHaveTextContent('/terminals/t3')
    expect(screen.getByRole('button', { name: 'list' })).toHaveAttribute('aria-pressed', 'true')
    expect(localStorage.getItem('taskmaster.terminals.view')).toBe('list')
  })

  it('grid tiles only dispatched rows by itself, and a clicked chip joins them', async () => {
    localStorage.setItem('taskmaster.terminals.view', 'grid')
    renderPage([row({ id: 'd1', title: 'Mine', updatedAt: 2 }), row({ id: 'other', title: 'Not mine', dispatchId: null, sessionId: 'other', updatedAt: 3 })])
    expect(await screen.findByTestId('xterm-d1')).toBeInTheDocument()
    expect(screen.queryByTestId('xterm-other')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^Not mine/ }))
    expect(await screen.findByTestId('xterm-other')).toBeInTheDocument()
    expect(screen.getByTestId('xterm-d1')).toBeInTheDocument()
  })

  it('list marks a working row with a spinner and the word working, and a quiet one without', async () => {
    renderPage([row({ id: 'w', title: 'Busy', sessionId: 's1', updatedAt: 2 }), row({ id: 'q', title: 'Quiet', sessionId: 's2', updatedAt: 1 })], '/terminals', [session({ sessionId: 's1', state: 'working' }), session({ sessionId: 's2', state: 'done' })])
    await waitFor(() => expect(screen.getByTestId('mark-w')).toHaveAttribute('data-activity', 'working'))
    expect(within(screen.getByTestId('mark-w')).getByTestId('spinner-frame')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /^Busy/ })).getByText('working')).toHaveClass('text-term-blue')
    expect(screen.getByTestId('mark-q')).toHaveAttribute('data-activity', 'done')
    expect(within(screen.getByRole('button', { name: /^Quiet/ })).queryByText('working')).not.toBeInTheDocument()
  })

  it('grid: an ended row below opens in list view', async () => {
    localStorage.setItem('taskmaster.terminals.view', 'grid')
    localStorage.setItem('taskmaster.terminals.ended', 'true')
    renderPage([...many(2), row({ id: 'e', title: 'Old one', state: 'ended', sessionId: 'e', updatedAt: 0 })])
    await userEvent.click(within(await screen.findByTestId('row-e')).getByRole('button', { name: /^Old one/ }))
    expect(screen.getByTestId('where')).toHaveTextContent('/terminals/e')
    expect(screen.getByRole('button', { name: 'list' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('shows the waiting kind from the live session over the row', async () => {
    renderPage([row({ sessionId: 's1', waitingFor: null })], '/terminals', [session({ sessionId: 's1', state: 'waiting', waitingFor: 'question' })])
    const list = await screen.findByRole('button', { name: /^Fix retry/ })
    expect(await within(list).findByText('question')).toHaveClass('text-term-amber')
  })

  it('vscode and ended rows show their lines', async () => {
    localStorage.setItem('taskmaster.terminals.ended', 'true')
    renderPage([
      row({ id: 'v', title: 'In code', state: 'vscode', updatedAt: 3 }), row({ id: 'e', title: 'Old one', state: 'ended', sessionId: 'e', updatedAt: 2 }),
      row({ id: 'n', title: 'No agents id', state: 'vscode', note: 'not attachable yet', updatedAt: 1 }),
    ], '/terminals', [], { '/api/terminals/e/open': () => new Promise(() => undefined) })
    await userEvent.click(await screen.findByRole('button', { name: /^In code/ }))
    expect(screen.getByText('running in another terminal; it opens here once it ends there')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^No agents id/ }))
    expect(screen.getByText('not attachable yet')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^Old one/ }))
    expect(screen.getByText('opening…')).toBeInTheDocument()
  })

  it('an ended row with no session id is not reopened', async () => {
    localStorage.setItem('taskmaster.terminals.ended', 'true')
    renderPage([row({ id: 'e', title: 'Claude gone', state: 'ended', sessionId: null, updatedAt: 2 }), row({ id: 'c', title: 'Cursor gone', state: 'ended', engine: 'cursor', updatedAt: 1 })])
    await userEvent.click(await screen.findByRole('button', { name: /^Claude gone/ }))
    expect(screen.queryByText('opening…')).not.toBeInTheDocument()
    expect(screen.getByText('no session to open yet')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^Cursor gone/ }))
    expect(screen.getByText('reply in the dispatch chat to continue in Cursor')).toBeInTheDocument()
  })

  it('picking an ended row resumes it once and lands on the new terminal', async () => {
    const stub = renderPage([row({ id: 'e', title: 'Old one', state: 'ended', sessionId: 'e' })], '/terminals/e', [], { '/api/terminals/e/open': () => ({ dispatchId: 'D9' }) })
    expect(await screen.findByText('/terminals/D9')).toBeInTheDocument()
    const opens = stub.mock.calls.filter((c) => String(c[0]) === '/api/terminals/e/open')
    expect(opens).toHaveLength(1)
    expect(opens[0]?.[1]).toMatchObject({ method: 'POST' })
  })

  it('shows why the reopen failed and offers another try', async () => {
    stubFetch({ '/api/terminals': [row({ id: 'e', state: 'ended', sessionId: 'e' })], '/api/sessions?all=true': [] })
    const base = fetch
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (String(input).endsWith('/open') ? Response.json({ error: 'resume made a copy' }, { status: 500 }) : base(input, init))))
    render(
      <QueryClientProvider client={testQueryClient()}>
        <MemoryRouter initialEntries={['/terminals/e']}><Routes><Route path="/terminals/:id" element={<Terminals />} /></Routes></MemoryRouter>
      </QueryClientProvider>,
    )
    expect(await screen.findByText('resume made a copy')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'try again' })).toBeInTheDocument()
  })

  it('renders the terminal for an id while the list is still loading', async () => {
    stubFetch({ '/api/terminals': () => new Promise(() => undefined), '/api/sessions?all=true': [] })
    render(
      <QueryClientProvider client={testQueryClient()}>
        <MemoryRouter initialEntries={['/terminals/abc']}><Routes><Route path="/terminals/:id" element={<Terminals />} /></Routes></MemoryRouter>
      </QueryClientProvider>,
    )
    expect(await screen.findByTestId('xterm-abc')).toBeInTheDocument()
  })

  it('renders the terminal for an id when the list is empty', async () => {
    renderPage([], '/terminals/abc')
    expect(await screen.findByTestId('xterm-abc')).toBeInTheDocument()
    expect(screen.queryByText(/No sessions yet/)).not.toBeInTheDocument()
  })

  it('keeps one terminal mounted when its row appears after the first render', async () => {
    let rows: unknown[] = []
    stubFetch({ '/api/terminals': () => rows, '/api/sessions?all=true': [] })
    const client = testQueryClient()
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/terminals/t1']}><Routes><Route path="/terminals/:id" element={<Terminals />} /></Routes></MemoryRouter>
      </QueryClientProvider>,
    )
    const first = await screen.findByTestId('xterm-t1')
    rows = [row({ id: 't1' })]
    await client.invalidateQueries({ queryKey: ['terminals'] })
    expect(await screen.findByRole('button', { name: /^Fix retry/ })).toBeInTheDocument()
    expect(screen.getByTestId('xterm-t1')).toBe(first)
  })

  it('selects the row whose session id the link names', async () => {
    renderPage([row({ id: 'D1', sessionId: 's9' })], '/terminals/s9')
    expect(await screen.findByRole('button', { name: /^Fix retry/ })).toHaveAttribute('aria-current', 'true')
  })

  it('a deep link opens list view even when grid is saved', async () => {
    localStorage.setItem('taskmaster.terminals.view', 'grid')
    renderPage(eight(), '/terminals/t1')
    expect(await screen.findByTestId('xterm-t1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'list' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('an id that is not listed still opens its terminal', async () => {
    renderPage(eight(), '/terminals/unknown')
    expect(await screen.findByTestId('xterm-unknown')).toBeInTheDocument()
    expect(screen.getAllByTestId(/^xterm-/)).toHaveLength(1)
  })
})

describe('Terminals page: search', () => {
  it('filters rows by title, repo or ticket, finds ended ones too, and Escape clears', async () => {
    renderPage([
      row({ id: 'a', title: 'Alpha', repo: 'Backend/x', updatedAt: 3 }),
      row({ id: 'b', title: 'Beta', repo: 'Frontend/y', ticket: 'AS-42', updatedAt: 2 }),
      row({ id: 'e', title: 'Old one', state: 'ended', sessionId: 'e', updatedAt: 1 }),
    ])
    await screen.findByRole('button', { name: /^Alpha/ })
    const search = screen.getByRole('searchbox', { name: 'search terminals' })
    await userEvent.type(search, 'as-42')
    expect(screen.getByRole('button', { name: /^Beta/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Alpha/ })).not.toBeInTheDocument()
    await userEvent.clear(search)
    await userEvent.type(search, 'old')
    expect(screen.getByRole('button', { name: /^Old one/ })).toBeInTheDocument()
    await userEvent.type(search, ' zzz')
    expect(screen.getByText(/no session matches/)).toBeInTheDocument()
    await userEvent.type(search, '{Escape}')
    expect(screen.getByRole('button', { name: /^Alpha/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Old one/ })).not.toBeInTheDocument()
  })
})

describe('Terminals page: ended rows and closing', () => {
  const ended = (over: Record<string, unknown> = {}) => row({ id: 'e', title: 'Old one', state: 'ended', sessionId: 'e', updatedAt: 1, ...over })
  const posts = (stub: ReturnType<typeof stubFetch>) => stub.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST').map((c) => String(c[0]))

  it('hides ended rows until the toggle shows them, and remembers it', async () => {
    renderPage([row({ id: 'a', title: 'Alpha', updatedAt: 2 }), ended()])
    await screen.findByRole('button', { name: /^Alpha/ })
    expect(screen.queryByRole('button', { name: /^Old one/ })).not.toBeInTheDocument()
    const toggle = screen.getByRole('button', { name: 'show ended' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /^Old one/ })).toBeInTheDocument()
    expect(localStorage.getItem('taskmaster.terminals.ended')).toBe('true')
  })

  it('starts with ended rows shown when remembered', async () => {
    localStorage.setItem('taskmaster.terminals.ended', 'true')
    renderPage([ended()])
    expect(await screen.findByRole('button', { name: /^Old one/ })).toBeInTheDocument()
  })

  it('hides ended rows from the grid rest list too', async () => {
    localStorage.setItem('taskmaster.terminals.view', 'grid')
    renderPage([row({ id: 'a', title: 'Alpha' }), ended()])
    await screen.findByTestId('xterm-a')
    expect(screen.queryByRole('button', { name: /^Old one/ })).not.toBeInTheDocument()
  })

  it('shows the empty text only when there are no rows at all', async () => {
    renderPage([ended()])
    await screen.findByRole('button', { name: 'show ended' })
    expect(screen.queryByText(/No sessions yet/)).not.toBeInTheDocument()
  })

  it('a hidden ended row still renders its pane when its URL is open', async () => {
    renderPage([ended()], '/terminals/e', [], { '/api/terminals/e/open': () => new Promise(() => undefined) })
    expect(await screen.findByText('opening…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Old one/ })).not.toBeInTheDocument()
  })

  it('closes an ended row in one click and the row goes after the refetch', async () => {
    localStorage.setItem('taskmaster.terminals.ended', 'true')
    let rows: unknown[] = [ended()]
    const stub = renderPage([], '/terminals', [], { '/api/terminals': () => rows, '/api/terminals/e/close': () => { rows = []; return { closed: 'e' } } })
    await userEvent.click(await screen.findByRole('button', { name: 'close Old one' }))
    expect(posts(stub)).toEqual(['/api/terminals/e/close'])
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Old one/ })).not.toBeInTheDocument())
  })

  it('a live row asks first: no keeps it, yes closes it', async () => {
    const stub = renderPage([row({ id: 'a', title: 'Alpha' })], '/terminals', [], { '/api/terminals/a/close': { closed: 'a' } })
    await userEvent.click(await screen.findByRole('button', { name: 'close Alpha' }))
    expect(screen.getByText('stop and close?')).toBeInTheDocument()
    expect(posts(stub)).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'no' }))
    expect(screen.queryByText('stop and close?')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'close Alpha' }))
    await userEvent.click(screen.getByRole('button', { name: 'yes' }))
    await waitFor(() => expect(posts(stub)).toEqual(['/api/terminals/a/close']))
  })

  it('closing the selected row moves the URL to /terminals', async () => {
    renderPage([row({ id: 'a', title: 'Alpha' })], '/terminals/a', [], { '/api/terminals/a/close': { closed: 'a' } })
    await userEvent.click(await screen.findByRole('button', { name: 'close Alpha' }))
    await userEvent.click(screen.getByRole('button', { name: 'yes' }))
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(/^\/terminals$/))
  })

  it('shows why a close failed', async () => {
    localStorage.setItem('taskmaster.terminals.ended', 'true')
    renderPage([ended()])
    const base = fetch
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (String(input).endsWith('/close') ? Response.json({ error: 'could not stop it' }, { status: 502 }) : base(input, init))))
    await userEvent.click(await screen.findByRole('button', { name: 'close Old one' }))
    expect(await screen.findByText(/could not stop it/)).toHaveClass('text-term-amber')
  })

  it('the subagents of the picked session sit beside its terminal, and only when it has some', async () => {
    const rows = [row({ id: 'a', title: 'Alpha', sessionId: 's1', updatedAt: 2 }), row({ id: 'b', title: 'Beta', sessionId: 's2', updatedAt: 1 })]
    const sessions = [session({ sessionId: 's1', subagents: [subagent()] }), session({ sessionId: 's2' })]
    renderPage(rows, '/terminals/a', sessions)
    expect(await screen.findByRole('heading', { name: /Subagents 1/ })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^Beta/ }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: /Subagents/ })).not.toBeInTheDocument())
  })
})

describe('Terminals page: grid order, drag and drop, files', () => {
  const tileOrder = () => screen.getAllByTestId(/^xterm-/).map((t) => t.dataset.testid)
  const gridView = () => localStorage.setItem('taskmaster.terminals.view', 'grid')
  const plan = [{ path: '/r/p.md', name: 'p.md', shown: 'r/p.md', writes: 1, lastAt: Date.now(), exists: true }]

  it('tiles keep their places when updatedAt changes between refetches', async () => {
    gridView()
    let rows: unknown[] = many(3)
    const client = testQueryClient()
    stubFetch({ '/api/terminals': () => rows, '/api/sessions?all=true': [] })
    render(<QueryClientProvider client={client}><MemoryRouter><Terminals /></MemoryRouter></QueryClientProvider>)
    await screen.findByTestId('xterm-t3')
    const before = tileOrder()
    rows = many(3).map((r) => (r.id === 't1' ? { ...r, updatedAt: 999, waitingFor: 'question' } : r))
    await client.invalidateQueries({ queryKey: ['terminals'] })
    await screen.findByText('question')
    expect(tileOrder()).toEqual(before)
  })

  it('dropping a tile on another swaps them, saves the order and does not remount the terminals', async () => {
    gridView()
    renderPage(many(3))
    await screen.findByTestId('xterm-t3')
    const t1 = screen.getByTestId('xterm-t1')
    fireEvent.dragStart(screen.getByTestId('drag-t1'))
    fireEvent.dragOver(screen.getByTestId('tile-t3'))
    expect(screen.getByTestId('tile-t3')).toHaveClass('border-term-green')
    fireEvent.drop(screen.getByTestId('tile-t3'))
    expect(tileOrder()).toEqual(['xterm-t3', 'xterm-t2', 'xterm-t1'])
    expect(screen.getByTestId('xterm-t1')).toBe(t1)
    expect(JSON.parse(localStorage.getItem('taskmaster.terminals.grid')!).on).toEqual(['t3', 't2', 't1'])
  })

  it('a chip dropped on a tile takes its place and the tile is parked', async () => {
    gridView()
    renderPage(many(8))
    await screen.findByTestId('xterm-t6')
    fireEvent.dragStart(screen.getByTestId('chip-t7'))
    fireEvent.dragOver(screen.getByTestId('tile-t2'))
    fireEvent.drop(screen.getByTestId('tile-t2'))
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t7', 'xterm-t3', 'xterm-t4', 'xterm-t5', 'xterm-t6'])
    expect(screen.getByTestId('chip-t2')).toHaveAttribute('data-place', 'parked')
  })

  it('uses the saved order and prunes ids of rows that are gone', async () => {
    gridView()
    localStorage.setItem('taskmaster.terminals.grid', JSON.stringify(['t3', 'gone', 't1']))
    renderPage(many(3))
    await screen.findByTestId('xterm-t3')
    expect(tileOrder()).toEqual(['xterm-t3', 'xterm-t1', 'xterm-t2'])
    await waitFor(() => expect(JSON.parse(localStorage.getItem('taskmaster.terminals.grid')!)).toEqual({ on: ['t3', 't1', 't2'], seen: ['t3', 't1', 't2'], count: 6 }))
  })

  it('a grid tile has a close button that asks first, closes by row id and leaves focus and view alone', async () => {
    gridView()
    const stub = renderPage(many(2), '/terminals', [], { '/api/terminals/t1/close': { closed: 't1' } })
    await screen.findByTestId('xterm-t2')
    await userEvent.click(within(screen.getByTestId('tile-t1')).getByRole('button', { name: 'close Task 1' }))
    expect(screen.getByText('stop and close?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'yes' }))
    await waitFor(() => expect(stub.mock.calls.some((c) => String(c[0]) === '/api/terminals/t1/close' && (c[1] as RequestInit).method === 'POST')).toBe(true))
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/terminals$/)
    expect(screen.getByTestId('xterm-t1')).toHaveAttribute('data-focused', 'false')
  })

  it('lists the files of an ended row', async () => {
    renderPage([row({ id: 'e', state: 'ended', sessionId: 'e' })], '/terminals/e', [], { '/api/terminals/e/files': plan })
    expect(await screen.findByRole('button', { name: /p\.md/ })).toBeInTheDocument()
  })

  it('?file opens the reader while the terminal stays mounted, and another row drops it', async () => {
    renderPage(
      [row({ id: 't1', title: 'One' }), row({ id: 't2', title: 'Two' })], '/terminals/t1?file=%2Fr%2Fp.md', [],
      { '/api/terminals/t1/files': plan, '/api/terminals/t1/file?path=/r/p.md': { path: '/r/p.md', text: '# Hello plan', mtime: 1, truncated: false } },
    )
    expect(await screen.findByRole('heading', { name: 'Hello plan' })).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveAccessibleName('r/p.md')
    expect(screen.getByTestId('xterm-t1')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^Two/ }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('Terminals page: grid tray, tile count, hide, solo, title menu', () => {
  const tileOrder = () => screen.queryAllByTestId(/^xterm-/).map((t) => t.dataset.testid)
  const place = (id: string) => screen.getByTestId(`chip-${id}`).dataset.place
  const saved = () => JSON.parse(localStorage.getItem('taskmaster.terminals.grid')!) as { on: string[]; seen: string[]; count: number }
  const posts = (stub: ReturnType<typeof stubFetch>) => stub.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST').map((c) => String(c[0]))
  const start = async (rows: unknown[], grid?: unknown, sessions: unknown[] = []) => {
    localStorage.setItem('taskmaster.terminals.view', 'grid')
    if (grid !== undefined) localStorage.setItem('taskmaster.terminals.grid', JSON.stringify(grid))
    const stub = renderPage(rows, '/terminals', sessions)
    await screen.findByTestId('tray')
    return stub
  }

  it('the tray has a chip for every live session, dispatched or not, in id order', async () => {
    await start([row({ id: 'b', title: 'Bee', updatedAt: 9 }), row({ id: 'a', title: 'Ay', dispatchId: null, sessionId: 'a', updatedAt: 1 }), row({ id: 'e', title: 'Old', state: 'ended' })])
    expect(screen.getAllByTestId(/^chip-/).map((c) => c.dataset.testid)).toEqual(['chip-a', 'chip-b'])
    expect(within(screen.getByTestId('tray')).getByText(/live 2/)).toBeInTheDocument()
    expect(place('a')).toBe('off')
    expect(place('b')).toBe('on')
    expect(screen.getByTestId('chip-b')).toHaveAttribute('aria-pressed', 'true')
  })

  it('hide takes the tile off, unmounts its terminal, stops nothing and survives a refetch', async () => {
    let rows: unknown[] = many(3)
    localStorage.setItem('taskmaster.terminals.view', 'grid')
    const client = testQueryClient()
    const stub = stubFetch({ '/api/terminals': () => rows, '/api/sessions?all=true': [] })
    render(<QueryClientProvider client={client}><MemoryRouter><Terminals /></MemoryRouter></QueryClientProvider>)
    await screen.findByTestId('xterm-t3')
    await userEvent.click(screen.getByRole('button', { name: 'hide Task 2' }))
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t3'])
    expect(place('t2')).toBe('off')
    expect(posts(stub)).toEqual([])
    expect(saved()).toEqual({ on: ['t1', 't3'], seen: ['t1', 't2', 't3'], count: 6 })
    rows = many(3).map((r) => ({ ...r, updatedAt: r.updatedAt + 50 }))
    await client.invalidateQueries({ queryKey: ['terminals'] })
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t3'])
  })

  it('a hidden session stays hidden after a reload', async () => {
    await start(many(3), { on: ['t1', 't3'], seen: ['t1', 't2', 't3'], count: 6 })
    await screen.findByTestId('xterm-t3')
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t3'])
  })

  it('a chip click hides a tile that is on screen and shows one that is off', async () => {
    await start(many(3))
    await userEvent.click(screen.getByTestId('chip-t1'))
    expect(tileOrder()).toEqual(['xterm-t2', 'xterm-t3'])
    await userEvent.click(screen.getByTestId('chip-t1'))
    expect(tileOrder()).toEqual(['xterm-t2', 'xterm-t3', 'xterm-t1'])
  })

  it('the tile count parks the last tiles, brings the same ones back and is saved', async () => {
    await start(many(4))
    expect(screen.getByRole('button', { name: '6 tiles' })).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(screen.getByRole('button', { name: '2 tiles' }))
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t2'])
    expect([place('t3'), place('t4')]).toEqual(['parked', 'parked'])
    expect(screen.getByTestId('chip-t3')).toHaveClass('border-dashed')
    expect(saved().count).toBe(2)
    await userEvent.click(screen.getByRole('button', { name: '4 tiles' }))
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t2', 'xterm-t3', 'xterm-t4'])
  })

  it('showing a chip when the grid is at the count raises the count by one', async () => {
    await start(many(4), { on: ['t1', 't2', 't3'], seen: ['t1', 't2', 't3', 't4'], count: 2 })
    await userEvent.click(screen.getByTestId('chip-t4'))
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t2', 'xterm-t4'])
    expect(screen.getByRole('button', { name: '3 tiles' })).toHaveAttribute('aria-pressed', 'true')
    expect(place('t3')).toBe('parked')
  })

  it('at six on screen a chip click says the grid is full and replaces nothing', async () => {
    await start(many(8))
    await userEvent.click(screen.getByTestId('chip-t7'))
    expect(screen.getByRole('status')).toHaveTextContent('The grid is full at six.')
    expect(tileOrder()).toHaveLength(6)
    expect(place('t7')).toBe('off')
    await userEvent.click(screen.getByRole('button', { name: 'hide Task 1' }))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('a new session joins only while the grid is below the tile count', async () => {
    await start(many(3), { on: ['t1', 't2'], seen: ['t1', 't2'], count: 2 })
    await screen.findByTestId('xterm-t2')
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t2'])
    expect(place('t3')).toBe('off')
    await waitFor(() => expect(saved().seen).toEqual(['t1', 't2', 't3']))
  })

  it('a waiting session that is off or parked has an amber chip and is counted in the tray label', async () => {
    const rows = many(4).map((r) => (r.id === 't3' || r.id === 't4' || r.id === 't1' ? { ...r, waitingFor: 'question' } : r))
    await start(rows, { on: ['t1', 't2', 't3'], seen: ['t1', 't2', 't3', 't4'], count: 2 })
    expect(within(screen.getByTestId('tray')).getByText(/2 waiting off screen/)).toHaveClass('text-term-amber')
    expect(screen.getByTestId('chip-t3')).toHaveClass('border-term-amber', 'border-dashed')
    expect(screen.getByTestId('chip-t4')).toHaveClass('border-term-amber')
    expect(screen.getByTestId('chip-t1')).toHaveClass('border-term-green')
  })

  it('the chip carries the spinner of a working session', async () => {
    await start([row({ id: 'w', title: 'Busy', sessionId: 's1' })], undefined, [session({ sessionId: 's1', state: 'working' })])
    expect(await within(screen.getByTestId('chip-w')).findByTestId('spinner-frame')).toBeInTheDocument()
  })

  it('the title menu swaps with a session on the grid', async () => {
    await start(many(3))
    await userEvent.click(screen.getByRole('button', { name: 'replace Task 1' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['·Task 2swap', '·Task 3swap'])
    await userEvent.click(within(menu).getByRole('menuitem', { name: /Task 3/ }))
    expect(tileOrder()).toEqual(['xterm-t3', 'xterm-t2', 'xterm-t1'])
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('the title menu puts a session that is off in that place and the old one goes off', async () => {
    await start(many(3), { on: ['t1', 't2'], seen: ['t1', 't2', 't3'], count: 6 })
    await userEvent.click(screen.getByRole('button', { name: 'replace Task 2' }))
    await userEvent.click(screen.getByRole('menuitem', { name: /Task 3/ }))
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t3'])
    expect(place('t2')).toBe('off')
  })

  it('the title menu closes on a click elsewhere and does not open the list view', async () => {
    await start(many(2))
    await userEvent.dblClick(screen.getByRole('button', { name: 'replace Task 1' }))
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/terminals$/)
    await userEvent.click(screen.getByRole('button', { name: 'replace Task 1' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('tray'))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('solo shows only that tile without remounting it, and back restores the grid unchanged', async () => {
    await start(many(3))
    const t2 = screen.getByTestId('xterm-t2')
    const before = saved()
    await userEvent.click(screen.getByRole('button', { name: 'solo Task 2' }))
    expect(tileOrder()).toEqual(['xterm-t2'])
    expect(screen.getByTestId('xterm-t2')).toBe(t2)
    expect([place('t1'), place('t3')]).toEqual(['on', 'on'])
    await userEvent.click(screen.getByRole('button', { name: 'back from Task 2' }))
    expect(tileOrder()).toEqual(['xterm-t1', 'xterm-t2', 'xterm-t3'])
    expect(saved()).toEqual(before)
  })

  it('says so when nothing is on the grid', async () => {
    await start(many(1))
    await userEvent.click(screen.getByRole('button', { name: 'hide Task 1' }))
    expect(screen.getByText('Nothing on the grid. Click a chip above to show its terminal.')).toBeInTheDocument()
    expect(tileOrder()).toEqual([])
  })

  it('the tile count is not shown in list view', async () => {
    renderPage(many(2))
    await screen.findByRole('button', { name: /^Task 1/ })
    expect(screen.queryByRole('button', { name: '2 tiles' })).not.toBeInTheDocument()
  })
})
