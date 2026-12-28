import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { subscribe } from '../api/client'
import { streams, stubEventSource, stubFetch } from '../test/fakes'
import { glossaryProposal, inboxItem, session } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Nav } from './Nav'

const KEY = 'taskmaster.nav.collapsed'

function serve(over: { inbox?: unknown[]; proposals?: unknown[]; sessions?: unknown[]; away?: unknown } = {}) {
  stubEventSource()
  return stubFetch({
    '/api/away': over.away ?? { on: false, changedAt: null, by: null },
    '/api/inbox': over.inbox ?? [],
    '/api/glossary?includeRetired=true': { entries: [], invalid: [] },
    '/api/glossary/proposals': over.proposals ?? [],
    '/api/sessions': over.sessions ?? [],
  })
}

function renderNav(path = '/') {
  return render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <Nav />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function narrow(matches: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: matches && query === '(max-width: 767px)',
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

describe('Nav', () => {
  beforeEach(() => {
    localStorage.clear()
    narrow(false)
    serve()
  })

  it('links the eight pages in order and marks the one it is on', () => {
    renderNav('/activity')

    const links = within(screen.getByRole('navigation')).getAllByRole('link')
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/', '/terminals', '/inbox', '/tickets', '/dispatch', '/activity', '/glossary', '/knowledge'])
    expect(links.map((link) => link.textContent)).toEqual(['Board', 'Terminals', 'Inbox', 'Tickets', 'Dispatch', 'Activity', 'Glossary', 'Knowledge'])
    expect(screen.getByRole('link', { name: 'Activity' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Board' })).not.toHaveAttribute('aria-current')
  })

  it('shows the inbox count and the proposal count', async () => {
    serve({ inbox: [inboxItem(), inboxItem({ id: 'd2' })], proposals: [glossaryProposal()] })
    renderNav()

    expect(await screen.findByLabelText('2 items waiting')).toHaveTextContent('2')
    expect(await screen.findByLabelText('1 pending proposals')).toHaveTextContent('1')
  })

  it('shows neither badge at 0', async () => {
    renderNav()

    await screen.findByText(/^(live|down) · 0$/)
    expect(screen.queryByLabelText(/items waiting/)).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/pending proposals/)).not.toBeInTheDocument()
  })

  it('collapses on the toggle: labels go, tooltips come, the choice is stored', async () => {
    const user = userEvent.setup()
    renderNav()
    const toggle = screen.getByRole('button', { name: /collapse/i })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    await user.click(toggle)

    expect(localStorage.getItem(KEY)).toBe('true')
    expect(screen.getByRole('button', { name: /expand/i })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Board')).not.toBeInTheDocument()
    await user.hover(screen.getByRole('link', { name: 'Board' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Board')
  })

  it('starts collapsed when the stored choice says so', () => {
    localStorage.setItem(KEY, 'true')
    renderNav()

    expect(screen.queryByText('Board')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /expand/i })).toBeInTheDocument()
  })

  it('renders expanded when localStorage throws', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    renderNav()

    expect(screen.getByText('Board')).toBeInTheDocument()
    expect(() => screen.getByRole('button', { name: /collapse/i }).click()).not.toThrow()
    expect(getItem).toHaveBeenCalled()
    expect(setItem).toHaveBeenCalled()
  })

  it('is always collapsed, with no toggle, below 768 px', () => {
    narrow(true)
    renderNav()

    expect(screen.queryByText('Board')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /collapse|expand/i })).not.toBeInTheDocument()
  })

  it('shows the live square and the session count, dim while the stream is down', async () => {
    serve({ sessions: [session(), session({ sessionId: 's2' })] })
    renderNav()
    const stop = subscribe({ open: () => {} })

    expect(await screen.findByText('down · 2')).toBeInTheDocument()
    expect(screen.getByTestId('live-square')).toHaveAttribute('data-status', 'down')
    act(() => streams[0].open())
    expect(screen.getByText('live · 2')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'live' })).toHaveAttribute('data-status', 'live')
    act(() => streams[0].fail())
    expect(screen.getByText('down · 2')).toHaveClass('text-term-dim')
    expect(screen.queryByText(/^live/)).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'down' })).toHaveAttribute('data-status', 'down')
    stop()
  })

  describe('the Away switch', () => {
    it('shows off, and a click turns it on with one PUT', async () => {
      const user = userEvent.setup()
      const fetched = serve()
      renderNav()
      const away = await screen.findByRole('switch', { name: /away/i })
      await vi.waitFor(() => expect(away).toBeEnabled())
      expect(away).toHaveAttribute('aria-checked', 'false')
      expect(away).toHaveTextContent('Awayoff')

      fetched.mockImplementation(async (_input, init) =>
        Response.json(init?.method === 'PUT' ? { on: true, changedAt: 5, by: 'board' } : { error: 'no read after the write' }, { status: init?.method === 'PUT' ? 200 : 500 }),
      )
      await user.click(away)

      await vi.waitFor(() => expect(away).toHaveAttribute('aria-checked', 'true'))
      expect(away).toHaveTextContent('Awayon')
      const puts = fetched.mock.calls.filter(([, init]) => init?.method === 'PUT')
      expect(puts.map(([url, init]) => [String(url), init?.body])).toEqual([['/api/away', '{"on":true}']])
    })

    it('follows an away frame from the stream, for a flip made elsewhere', async () => {
      renderNav()
      const away = await screen.findByRole('switch', { name: /away/i })
      await vi.waitFor(() => expect(away).toBeEnabled())

      act(() => streams[0]?.emit('away', { on: true, changedAt: 9, by: 'slack' }))

      await vi.waitFor(() => expect(away).toHaveAttribute('aria-checked', 'true'))
    })

    it('is the icon alone under a folded navbar, named with its state', async () => {
      localStorage.setItem(KEY, 'true')
      serve({ away: { on: true, changedAt: 1, by: 'board' } })
      renderNav()

      expect(await screen.findByRole('switch', { name: 'Away on' })).toHaveAttribute('aria-checked', 'true')
    })
  })
})
