import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { App } from './App'
import { Glossary } from './pages/Glossary'
import { streams, stubEventSource, stubFetch } from './test/fakes'
import { glossaryProposal, inboxItem } from './test/fixtures'
import { testQueryClient } from './test/queryClient'

function renderAt(path: string) {
  const client = testQueryClient()
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<App />}>
            <Route index element={<p>the board</p>} />
            <Route path="activity" element={<p>the feed</p>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { ...rendered, client }
}

function serve(proposals: unknown[]) {
  stubEventSource()
  stubFetch({ '/api/glossary?includeRetired=true': { entries: [], invalid: [] }, '/api/glossary/proposals': proposals })
}

describe('App', () => {
  beforeEach(() => {
    localStorage.clear()
    serve([])
  })

  it('links to the board and to the activity page', () => {
    renderAt('/')

    const nav = screen.getByRole('navigation')
    expect(within(nav).getByRole('link', { name: 'Board' })).toHaveAttribute('href', '/')
    expect(within(nav).getByRole('link', { name: 'Activity' })).toHaveAttribute('href', '/activity')
  })

  it('shows the page of the route in its place', () => {
    renderAt('/activity')

    expect(screen.getByText('the feed')).toBeInTheDocument()
    expect(screen.queryByText('the board')).not.toBeInTheDocument()
  })

  it('marks the link of the page it is on', () => {
    const { unmount } = renderAt('/')
    expect(screen.getByRole('link', { name: 'Board' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Activity' })).not.toHaveAttribute('aria-current')
    unmount()

    renderAt('/activity')
    expect(screen.getByRole('link', { name: 'Activity' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Board' })).not.toHaveAttribute('aria-current')
  })

  it('puts Inbox after Terminals, with the count of its items', async () => {
    stubFetch({
      '/api/inbox': [inboxItem(), inboxItem({ id: 'd2' })],
      '/api/glossary?includeRetired=true': { entries: [], invalid: [] },
      '/api/glossary/proposals': [],
    })
    renderAt('/')

    const links = within(screen.getByRole('navigation')).getAllByRole('link')
    expect(links[2]).toHaveTextContent('Inbox')
    expect(links[2]).toHaveAttribute('href', '/inbox')
    expect(await screen.findByLabelText('2 items waiting')).toHaveTextContent('2')
  })

  it('frames the page with the left nav, not a header', () => {
    renderAt('/')

    expect(screen.queryByRole('banner')).not.toBeInTheDocument()
    expect(screen.getByRole('main')).toHaveTextContent('the board')
  })

  it('links to the glossary and the knowledge base', () => {
    renderAt('/')

    const nav = screen.getByRole('navigation')
    expect(within(nav).getByRole('link', { name: 'Glossary' })).toHaveAttribute('href', '/glossary')
    expect(within(nav).getByRole('link', { name: 'Knowledge' })).toHaveAttribute('href', '/knowledge')
  })

  it('shows no badge on the glossary link while no proposal waits', async () => {
    const { client } = renderAt('/')

    await waitFor(() => expect(client.getQueryData(['glossary', 'proposals'])).toEqual([]))
    expect(screen.queryByLabelText(/pending proposals/)).not.toBeInTheDocument()
  })

  it('shows the count of pending proposals on the glossary link', async () => {
    serve([glossaryProposal(), glossaryProposal({ file: 'lane-01JZ0000000000000000000001' })])
    renderAt('/')

    const badge = await screen.findByLabelText('2 pending proposals')
    expect(badge).toHaveTextContent('2')
    expect(screen.getByRole('link', { name: /Glossary/ })).toContainElement(badge)
  })

  it('opens one stream for the tab on the glossary page, and a frame reads the proposals once', async () => {
    const fetchStub = stubFetch({
      '/api/glossary?includeRetired=true': { entries: [], invalid: [] },
      '/api/glossary/proposals': [],
      '/api/glossary/render/all': [],
    })
    const client = testQueryClient()
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/glossary']}>
          <Routes>
            <Route element={<App />}>
              <Route path="glossary" element={<Glossary />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await screen.findByText('no entries yet')
    const proposalReads = () => fetchStub.mock.calls.filter(([url]) => String(url) === '/api/glossary/proposals').length

    expect(streams).toHaveLength(1)
    expect(streams[0].listeningFor).toEqual(expect.arrayContaining(['glossary', 'kb', 'decision', 'inbox', 'notify']))
    const before = proposalReads()
    act(() => streams[0].emit('glossary', { entries: 0, proposals: 0 }))
    await waitFor(() => expect(proposalReads()).toBe(before + 1))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(proposalReads()).toBe(before + 1)
  })
})
