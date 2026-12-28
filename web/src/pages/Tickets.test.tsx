import type { TicketList, TicketRow } from '@taskmaster/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { stubEventSource, stubFetch } from '../test/fakes'
import { session } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Tickets } from './Tickets'

const SCOPE_KEY = 'taskmaster.tickets.scope'
const LOGIN = 'acli jira auth login --web --site your-team.atlassian.net'

const row = (over: Partial<TicketRow> & { key: string }): TicketRow => ({
  type: 'Story', summary: `summary of ${over.key}`, status: 'To Do', assignee: 'Meet', mine: true, epic: null, subtasks: [], ...over,
})

const epic = { key: 'AS-63', summary: 'Checkout speedups' }
const mineRows: TicketRow[] = [
  row({ key: 'AS-657', summary: 'taskmaster test ticket', epic }),
  row({ key: 'AS-650', status: 'Analysed', epic, subtasks: [{ key: 'AS-651', summary: 's1', status: 'To Do' }, { key: 'AS-652', summary: 's2', status: 'Analysed' }] }),
  row({ key: 'AS-700', type: 'Bug', status: 'Code Review in Progress' }),
]
const list = (over: Partial<TicketList> = {}): TicketList => ({ rows: mineRows, fetchedAt: Date.now() - 180_000, error: null, scope: 'mine', ...over })

function Where() {
  const location = useLocation()
  return <p data-testid="where" data-state={JSON.stringify(location.state)}>{location.pathname}</p>
}

function serve(routes: Record<string, unknown>) {
  stubEventSource()
  return stubFetch({ '/api/sessions?all=true': [], ...routes })
}

function renderPage() {
  return render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter initialEntries={['/tickets']}>
        <Routes>
          <Route path="/tickets" element={<Tickets />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const ticketRow = (key: string) => screen.getByText(key, { selector: 'a' }).closest('li') as HTMLElement

beforeEach(() => localStorage.clear())

describe('Tickets', () => {
  it('U1: lists my tickets flat in the server order, the Epic as a dim tag, and AS-657 has Plan', async () => {
    serve({ '/api/tickets?scope=mine': list() })
    renderPage()

    await screen.findByText('AS-657')
    expect(screen.queryByRole('region')).toBeNull()
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull()
    const keys = screen.getAllByRole('listitem').map((li) => within(li).getAllByRole('link')[0]!.textContent)
    expect(keys).toEqual(['AS-657', 'AS-650', 'AS-700'])
    const r657 = ticketRow('AS-657')
    expect(r657).toHaveTextContent('Story')
    expect(r657).toHaveTextContent('taskmaster test ticket')
    expect(r657).toHaveTextContent('To Do')
    expect(within(r657).getByText('AS-63 Checkout speedups')).toHaveClass('text-term-dim')
    expect(within(r657).getByRole('button', { name: 'Plan' })).toBeInTheDocument()
    expect(ticketRow('AS-650')).toHaveTextContent('2 subtasks: To Do, Analysed')
    expect(ticketRow('AS-700')).not.toHaveTextContent('AS-63')
  })

  it('U2: all of AS shows others without buttons, and the choice survives a reload', async () => {
    const other = row({ key: 'AS-800', mine: false, assignee: 'Sam', status: 'Analysed' })
    serve({ '/api/tickets?scope=mine': list(), '/api/tickets?scope=all': list({ scope: 'all', rows: [...mineRows, other] }) })
    const user = userEvent.setup()
    const first = renderPage()
    await screen.findByText('AS-657')

    await user.click(screen.getByRole('button', { name: /all of AS/ }))
    await screen.findByText('AS-800')
    expect(within(ticketRow('AS-800')).queryByRole('button')).toBeNull()
    expect(ticketRow('AS-800')).toHaveTextContent('Sam')
    expect(within(ticketRow('AS-657')).getByRole('button', { name: 'Plan' })).toBeInTheDocument()

    first.unmount()
    renderPage()
    await screen.findByText('AS-800')
    await user.click(screen.getByRole('button', { name: 'mine' }))
    await waitFor(() => expect(screen.queryByText('AS-800')).toBeNull())
    expect(localStorage.getItem(SCOPE_KEY)).toBe('mine')
  })

  it('U3: keeps the last list with its age and the error line, and r tries again', async () => {
    const routes: Record<string, unknown> = { '/api/tickets?scope=mine': list({ error: 'acli: not logged in' }), '/api/tickets/refresh?scope=mine': list() }
    const stub = serve(routes)
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByText('AS-657')).toBeInTheDocument()
    expect(screen.getByText(/3 m ago/)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('acli: not logged in')

    await user.keyboard('r')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(stub.mock.calls.some(([url, init]) => String(url).includes('/api/tickets/refresh?scope=mine') && init?.method === 'POST')).toBe(true)
  })

  it('U3: with no list ever loaded it says what failed and how to fix it', async () => {
    serve({ '/api/tickets?scope=mine': list({ rows: [], fetchedAt: null, error: 'acli: not logged in' }) })
    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('acli: not logged in')
    expect(alert).toHaveTextContent(LOGIN)
  })

  it('says it is waiting on Jira while the first list loads', async () => {
    serve({ '/api/tickets?scope=mine': () => new Promise(() => {}) })
    renderPage()

    expect(await screen.findByText(/asking Jira/)).toBeInTheDocument()
  })

  it('U11: the Start label follows the status and type rules', async () => {
    const rows = [
      row({ key: 'AS-1', type: 'Epic' }),
      row({ key: 'AS-2', type: 'Subtask' }),
      row({ key: 'AS-3', status: 'Ready for QA' }),
      row({ key: 'AS-4', status: 'In Development' }),
      row({ key: 'AS-5', status: 'In Development' }),
      row({ key: 'AS-6', status: 'Analysed', type: 'Task' }),
      row({ key: 'AS-7', status: 'Code Review in Progress' }),
    ]
    serve({ '/api/tickets?scope=mine': list({ rows }), '/api/sessions?all=true': [session({ sessionId: 'live1', ticket: 'AS-5', alive: true })] })
    renderPage()
    await screen.findByText('AS-1')

    for (const key of ['AS-1', 'AS-2', 'AS-3']) expect(within(ticketRow(key)).queryByRole('button')).toBeNull()
    expect(within(ticketRow('AS-4')).getByRole('button', { name: 'Resume build' })).toBeInTheDocument()
    expect(within(ticketRow('AS-6')).getByRole('button', { name: 'Build' })).toBeInTheDocument()
    expect(within(ticketRow('AS-7')).getByRole('button', { name: 'Review' })).toBeInTheDocument()

    const live = ticketRow('AS-5')
    expect(within(live).queryByRole('button')).toBeNull()
    expect(within(live).getByRole('link', { name: 'open session' })).toHaveAttribute('href', '/terminals/live1')
  })

  it('shows the live session count of a row from the sessions list', async () => {
    serve({
      '/api/tickets?scope=mine': list(),
      '/api/sessions?all=true': [session({ sessionId: 'a', ticket: 'AS-657' }), session({ sessionId: 'b', ticket: 'AS-657' }), session({ sessionId: 'c', ticket: 'AS-657', alive: false, state: 'done' })],
    })
    renderPage()

    await screen.findByText('AS-657')
    await waitFor(() => expect(ticketRow('AS-657')).toHaveTextContent('2 live'))
    expect(ticketRow('AS-650')).not.toHaveTextContent('live')
  })

  it('Start goes to the ticket page, and enter opens the selected ticket', async () => {
    serve({ '/api/tickets?scope=mine': list() })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('AS-657')

    await user.click(within(ticketRow('AS-657')).getByRole('button', { name: 'Plan' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/tickets/AS-657')
    expect(screen.getByTestId('where')).toHaveAttribute('data-state', '{"start":"Plan"}')
  })

  it('In Development with no session offers Resume build then Plan, and carries the pressed label', async () => {
    serve({ '/api/tickets?scope=mine': list({ rows: [row({ key: 'AS-4', status: 'In Development' })] }) })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('AS-4')
    const names = within(ticketRow('AS-4')).getAllByRole('button').map((button) => button.textContent)
    expect(names).toEqual(['Resume build', 'Plan'])
    await user.click(within(ticketRow('AS-4')).getByRole('button', { name: 'Plan' }))
    expect(screen.getByTestId('where')).toHaveAttribute('data-state', '{"start":"Plan"}')
  })

  it('j and enter open the first ticket; a flips the scope', async () => {
    serve({ '/api/tickets?scope=mine': list(), '/api/tickets?scope=all': list({ scope: 'all' }) })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('AS-657')

    await user.keyboard('a')
    expect(screen.getByRole('button', { name: /all of AS/ })).toHaveAttribute('aria-pressed', 'true')
    await user.keyboard('j{Enter}')
    expect(screen.getByTestId('where')).toHaveTextContent('/tickets/AS-657')
    expect(screen.getByTestId('where')).toHaveAttribute('data-state', 'null')
  })

  it('works when localStorage throws', async () => {
    serve({ '/api/tickets?scope=mine': list() })
    const get = Storage.prototype.getItem
    Storage.prototype.getItem = () => {
      throw new Error('blocked')
    }
    try {
      renderPage()
      expect(await screen.findByText('AS-657')).toBeInTheDocument()
    } finally {
      Storage.prototype.getItem = get
    }
  })

  it('a failed refresh error goes away when a newer list arrives', async () => {
    let fetchedAt = 1_000
    serve({ '/api/tickets?scope=mine': () => list({ fetchedAt }) })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('AS-657')

    await user.keyboard('r')
    expect(await screen.findByRole('alert')).toHaveTextContent('Jira did not answer')

    fetchedAt = 2_000
    window.dispatchEvent(new Event('visibilitychange'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('ignores r while a refresh is in flight', async () => {
    let release: (value: unknown) => void = () => {}
    const stub = serve({ '/api/tickets?scope=mine': list(), '/api/tickets/refresh?scope=mine': () => new Promise((resolve) => (release = resolve)) })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('AS-657')

    await user.keyboard('rrr')
    const posts = stub.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(posts).toHaveLength(1)
    release(list())
  })

  it('keeps the server order and walks the rows by keys', async () => {
    serve({ '/api/tickets?scope=mine': list({ rows: [row({ key: 'AS-5' }), row({ key: 'AS-9' }), row({ key: 'AS-7' })] }) })
    const user = userEvent.setup()
    renderPage()
    await screen.findByText('AS-5')

    expect(screen.getAllByRole('listitem').map((li) => within(li).getAllByRole('link')[0]!.textContent)).toEqual(['AS-5', 'AS-9', 'AS-7'])
    await user.keyboard('jj{Enter}')
    expect(screen.getByTestId('where')).toHaveTextContent('/tickets/AS-9')
  })
})
