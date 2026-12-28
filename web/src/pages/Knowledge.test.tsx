import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { App } from '../App'
import { streams, stubEventSource, stubFetch } from '../test/fakes'
import { NOW, kbNote } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Knowledge } from './Knowledge'

const DAY = 86_400_000
const old = kbNote({ id: 'old', title: 'Old gotcha', lastConfirmedAt: Date.now() - 61 * DAY })
const fresh = kbNote({ id: 'new', title: 'Fresh fact', kind: 'fact', why: null, lastConfirmedAt: Date.now() - DAY })
const retired = kbNote({ id: 'gone', title: 'Retired one', status: 'retired' })
const memoryFile = { project: '-Users-meet-a', name: 'MEMORY.md', path: '/h/projects/-Users-meet-a/memory/MEMORY.md', bytes: 10, updatedAt: NOW }

function serve(extra: Record<string, unknown> = {}) {
  stubEventSource()
  return stubFetch({
    '/api/kb': { notes: [fresh, old, retired], invalid: [], staleBefore: Date.now() - 60 * DAY },
    '/api/kb/scorecard': { scores: [{ id: 'old', shown: 12, opened: 0, confirmed: 0, lastOpenedAt: null, flags: ['noise'] }] },
    '/api/memory': [memoryFile],
    [`/api/memory/file?path=${encodeURIComponent(memoryFile.path)}`]: { path: memoryFile.path, text: 'remember' },
    ...extra,
  })
}

function renderPage() {
  render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter initialEntries={['/knowledge']}>
        <Routes>
          <Route element={<App />}>
            <Route path="knowledge" element={<Knowledge />} />
            <Route path="glossary" element={<p>glossary page</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const titles = () => screen.getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell')[0].textContent)

beforeEach(() => serve({ '/api/glossary?includeRetired=true': { entries: [], invalid: [] }, '/api/glossary/proposals': [] }))

describe('Knowledge page', () => {
  it('lists active notes with the oldest confirmed first and the flags', async () => {
    renderPage()
    await screen.findByText('Old gotcha')
    expect(titles()).toEqual(['Old gotcha', 'Fresh fact'])
    expect(screen.getByText('noise')).toBeInTheDocument()
    expect(screen.getByText('shown 12 · opened 0 · confirmed 0')).toBeInTheDocument()
    expect(screen.getByText('no why')).toBeInTheDocument()
  })

  it('sorts by newest and shows retired notes through the status chip', async () => {
    renderPage()
    await screen.findByText('Old gotcha')
    await userEvent.click(screen.getByRole('button', { name: 'retired' }))
    expect(titles()).toContain('Retired oneretired')
    await userEvent.click(screen.getByRole('button', { name: /Sort/ }))
    expect(screen.getByRole('button', { name: /Sort: newest/ })).toBeInTheDocument()
  })

  it('shows search hits with scores while the search box is not empty', async () => {
    serve({
      '/api/glossary?includeRetired=true': { entries: [], invalid: [] },
      '/api/glossary/proposals': [],
      '/api/kb/search?q=retry': [{ note: fresh, score: 4.25 }],
    })
    renderPage()
    await screen.findByText('Old gotcha')
    await userEvent.type(screen.getByLabelText('Search notes'), 'retry')
    expect(await screen.findByText('4.25')).toBeInTheDocument()
    expect(titles()).toEqual(['Fresh fact'])
  })

  it('opens a note in a sheet and confirms it', async () => {
    const fetchStub = serve({ '/api/glossary?includeRetired=true': { entries: [], invalid: [] }, '/api/glossary/proposals': [], '/api/kb/old/confirm': old })
    renderPage()
    await userEvent.click(await screen.findByText('Old gotcha'))
    const sheet = await screen.findByRole('dialog')
    await userEvent.click(within(sheet).getByRole('button', { name: 'Confirm' }))
    expect(fetchStub.mock.calls.some(([url, init]) => String(url) === '/api/kb/old/confirm' && init?.method === 'POST')).toBe(true)
  })

  it('promotes a note and goes to the proposals of the glossary', async () => {
    const fetchStub = serve({ '/api/glossary?includeRetired=true': { entries: [], invalid: [] }, '/api/glossary/proposals': [], '/api/kb/old/promote': { file: 'x' } })
    renderPage()
    await userEvent.click(await screen.findByText('Old gotcha'))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Promote to glossary' }))
    expect(await screen.findByText('glossary page')).toBeInTheDocument()
    expect(fetchStub.mock.calls.filter(([url]) => String(url) === '/api/glossary/proposals').length).toBeGreaterThan(1)
  })

  it('says the knowledge base is empty, not that nothing matches', async () => {
    serve({ '/api/kb': { notes: [], invalid: [], staleBefore: 0 }, '/api/glossary?includeRetired=true': { entries: [], invalid: [] }, '/api/glossary/proposals': [] })
    renderPage()
    expect(await screen.findByText(/No notes yet\. Sessions add them when something fails for a non-obvious reason\./)).toBeInTheDocument()
    expect(screen.getByText('taskmaster kb add')).toHaveClass('text-term-green')
  })

  it('shows the knowledge prompt and a dim loading line first', async () => {
    serve()
    renderPage()
    expect(screen.getByTestId('prompt')).toHaveTextContent('knowledge')
    expect(screen.getByText('loading…')).toHaveClass('text-term-dim')
    expect(await screen.findByText('Fresh fact')).toBeInTheDocument()
  })

  it('opens a memory file in the sheet as text', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: /MEMORY\.md/ }))
    expect(await within(await screen.findByRole('dialog')).findByText('remember')).toBeInTheDocument()
  })

  it('holds one stream for the whole tab, listening for every frame the app uses', async () => {
    renderPage()
    await screen.findByText('Old gotcha')
    expect(streams).toHaveLength(1)
    expect(streams[0].listeningFor.toSorted()).toEqual(['away', 'decision', 'dispatch', 'glossary', 'inbox', 'kb', 'notify', 'ping', 'removed', 'session'])
  })
})
