import type { TicketEvent, TicketView } from '@taskmaster/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEventSource, stubFetch } from '../test/fakes'
import { dispatch, session } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Ticket } from './Ticket'

const HINT = "enter this ticket's existing branch, or leave it to cut a new one"
const LOGIN = 'acli jira auth login --web --site your-team.atlassian.net'
const REPOS = [{ repo: 'Backend/x', dir: '/w/Backend/x', base: 'main' }, { repo: 'Frontend/y', dir: '/w/Frontend/y', base: 'develop' }]

const view = (over: Partial<TicketView> = {}): TicketView => ({
  key: 'AS-657', type: 'Story', summary: 'taskmaster test ticket (safe to change)', status: 'To Do', assignee: 'Meet', mine: true, epic: null,
  subtasks: [{ key: 'AS-658', summary: 'first part', status: 'To Do' }], description: 'Change a harmless line.', descriptionDoc: null, parent: null,
  url: 'https://your-team.atlassian.net/browse/AS-657',
  links: { dispatches: [], sessions: [], events: [], lastRepos: [], branch: null }, error: null, ...over,
})
const links = (over: Partial<TicketView['links']> = {}): TicketView['links'] => ({ dispatches: [], sessions: [], events: [], lastRepos: [], branch: null, ...over })
const event = (kind: TicketEvent['kind'], value: string, at = 1): TicketEvent => ({ at, kind, value, sessionId: 's1', cwd: '/w/Backend/x' })

function serve(ticket: unknown, extra: Record<string, unknown> = {}) {
  stubEventSource()
  return stubFetch({ '/api/tickets/AS-657': ticket, '/api/sessions?all=true': [], '/api/dispatch/repos': REPOS, '/api/dispatch/groups': [], '/api/dispatch': [], ...extra })
}

function renderPage(path: string | { pathname: string; state: unknown } = '/tickets/AS-657') {
  return render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/tickets/:key" element={<Ticket />} />
          <Route path="/terminals/:id" element={<p>chat page</p>} />
          <Route path="/terminals/:id" element={<p>session page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement
const posts = (stub: ReturnType<typeof serve>) => stub.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>)

beforeEach(() => localStorage.clear())

describe('Ticket', () => {
  it('U4: shows summary, status, description, subtasks and what Plan will do when no session exists', async () => {
    serve(view())
    renderPage()

    expect(await screen.findByRole('heading', { name: /AS-657/ })).toHaveTextContent('taskmaster test ticket (safe to change)')
    expect(within(screen.getByRole('banner')).getByText('To Do')).toBeInTheDocument()
    expect(screen.getByText('Change a harmless line.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'AS-658' })).toHaveAttribute('href', '/tickets/AS-658')
    expect(screen.getByText(/no sessions yet/i)).toHaveTextContent(/Plan.*as-planning/)
    expect(screen.getByRole('button', { name: 'Plan' })).toBeInTheDocument()
  })

  it('U5: Plan opens the form with the ticket values and no repo; starting posts the ticket', async () => {
    const stub = serve(view())
    const get = stub.getMockImplementation()!
    stub.mockImplementation(async (input, init) => (init?.method === 'POST' ? Response.json(dispatch({ id: 'dsp9' }), { status: 201 }) : get(input, init)))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Plan' }))

    expect(await screen.findByRole('form', { name: 'start' })).toBeInTheDocument()
    expect(field('title').value).toBe('AS-657 taskmaster test ticket (safe to change)')
    expect(field('title').value.length).toBeLessThanOrEqual(80)
    expect(field('brief').value).toBe('Use the as-planning skill on AS-657.')
    expect(field('branch').value).toBe('feat/as-657-taskmaster-test-ticket-safe-to-ch')
    expect(screen.getByLabelText('reuse existing branch')).not.toBeChecked()
    expect(screen.getByText('pick a repo to start')).toBeInTheDocument()

    await user.selectOptions(await screen.findByRole('combobox', { name: 'repo' }), 'Backend/x')
    await user.click(screen.getByRole('button', { name: /start/ }))
    await screen.findByText('chat page')
    expect(posts(stub)[0]).toMatchObject({ ticket: 'AS-657', repo: 'Backend/x', brief: 'Use the as-planning skill on AS-657.', reuseBranch: false, branch: 'feat/as-657-taskmaster-test-ticket-safe-to-ch' })
  })

  it('a Bug gets a fix/ branch', async () => {
    serve(view({ type: 'Bug', summary: 'broken thing' }))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Plan' }))
    expect(field('branch').value).toBe('fix/as-657-broken-thing')
  })

  it('shows the linked session and dispatch once there is one', async () => {
    serve(view({ links: links({ dispatches: ['dsp1'], sessions: ['s1'] }) }), {
      '/api/sessions?all=true': [session({ sessionId: 's1', name: 'planner', state: 'idle', ticket: 'AS-657' })],
      '/api/dispatch': [dispatch({ id: 'dsp1', title: 'AS-657 plan' })],
    })
    renderPage()

    expect(await screen.findByRole('link', { name: 'planner' })).toHaveAttribute('href', '/terminals/s1')
    expect(screen.getByRole('link', { name: 'AS-657 plan' })).toHaveAttribute('href', '/dispatch/dsp1')
    expect(screen.queryByText(/no sessions yet/i)).toBeNull()
  })

  it('shows open terminal on a live background session row, through its dispatch, and not on a VS Code one', async () => {
    serve(view({ links: links({ dispatches: ['dsp1'], sessions: ['s1', 's2'] }) }), {
      '/api/sessions?all=true': [
        session({ sessionId: 's1', name: 'planner', state: 'idle', kind: 'background', agentsId: 'ag1', ticket: 'AS-657' }),
        session({ sessionId: 's2', name: 'vscode', state: 'idle', kind: 'interactive', ticket: 'AS-657' }),
      ],
      '/api/dispatch': [dispatch({ id: 'dsp1', title: 'AS-657 plan' })],
    })
    renderPage()
    const row = (await screen.findByRole('link', { name: 'planner' })).closest('li') as HTMLElement
    expect(within(row).getByRole('link', { name: 'open terminal' })).toHaveAttribute('href', '/terminals/dsp1')
    const other = screen.getByRole('link', { name: 'vscode' }).closest('li') as HTMLElement
    expect(within(other).queryByRole('link', { name: 'open terminal' })).toBeNull()
  })

  it('U9: lists a dispatch and its session once, as one row', async () => {
    serve(view({ links: links({ dispatches: ['dsp1', 'dsp2'], sessions: ['s1'] }) }), {
      '/api/sessions?all=true': [session({ sessionId: 's1', name: 'planner', state: 'idle', ticket: 'AS-657' })],
      '/api/dispatch': [dispatch({ id: 'dsp1', title: 'AS-657 plan' }), dispatch({ id: 'dsp2', title: 'queued one', runs: [] })],
    })
    renderPage()

    const row = (await screen.findByRole('link', { name: 'planner' })).closest('li') as HTMLElement
    expect(within(row).getByRole('link', { name: 'AS-657 plan' })).toHaveAttribute('href', '/dispatch/dsp1')
    expect(screen.getAllByRole('listitem').filter((item) => /planner|AS-657 plan/.test(item.textContent ?? ''))).toHaveLength(1)
    expect(screen.getByRole('link', { name: 'queued one' })).toHaveAttribute('href', '/dispatch/dsp2')
  })

  it('U7: shows the spec path from a ticket.spec event, and the button is Build', async () => {
    serve(view({ status: 'Analysed', links: links({ events: [event('spec', 'docs/specs/old.md', 1), event('spec', 'docs/specs/as-657.md', 2)], lastRepos: ['Backend/x'] }) }))
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByText('docs/specs/as-657.md')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Build' }))
    expect(field('brief').value).toBe('Use the as-implementing skill on AS-657.')
    expect(screen.getByLabelText('reuse existing branch')).not.toBeChecked()
    expect(screen.getByRole('list', { name: 'picked repos' })).toHaveTextContent('Backend/x')
  })

  it('U8: shows PR links from ticket.pr events, and the button is Review with reuse unticked and a hint', async () => {
    serve(view({ status: 'Code Review in Progress', links: links({ events: [event('pr', 'https://github.com/o/r/pull/9')] }) }))
    const user = userEvent.setup()
    renderPage()

    expect(await screen.findByRole('link', { name: 'https://github.com/o/r/pull/9' })).toHaveAttribute('href', 'https://github.com/o/r/pull/9')
    await user.click(screen.getByRole('button', { name: 'Review' }))
    expect(field('brief').value).toBe('Use the as-reviewing skill on AS-657.')
    expect(screen.getByLabelText('reuse existing branch')).not.toBeChecked()
    expect(screen.getByText(HINT)).toBeInTheDocument()
  })

  it('In Development with no live session offers Resume build, reusing the linked branch', async () => {
    serve(view({ status: 'In Development', links: links({ branch: 'feat/as-657-real' }) }))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Resume build' }))
    expect(field('brief').value).toBe('Use the as-implementing skill on AS-657.')
    expect(field('branch').value).toBe('feat/as-657-real')
    expect(screen.getByLabelText('reuse existing branch')).toBeChecked()
    expect(screen.queryByText(HINT)).toBeNull()
  })

  it('Resume build with no linked branch leaves reuse unticked and says to enter the branch', async () => {
    serve(view({ status: 'In Development' }))
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Resume build' }))
    expect(screen.getByLabelText('reuse existing branch')).not.toBeChecked()
    expect(screen.getByText(HINT)).toBeInTheDocument()
  })

  it('In Development with no spec event puts Plan first; Plan reuses the linked branch', async () => {
    serve(view({ status: 'In Development', links: links({ branch: 'feat/as-657-real' }) }))
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('button', { name: 'Plan' })
    expect(screen.getAllByRole('button').map((b) => b.textContent).slice(0, 2)).toEqual(['Plan', 'Resume build'])
    expect(screen.getByText(/no sessions yet/i)).toHaveTextContent('leaves the ticket In Development')
    await user.click(screen.getByRole('button', { name: 'Plan' }))
    expect(field('brief').value).toBe('Use the as-planning skill on AS-657.')
    expect(field('branch').value).toBe('feat/as-657-real')
    expect(screen.getByLabelText('reuse existing branch')).toBeChecked()
  })

  it('In Development with a spec event puts Resume build first; Plan with no branch shows the hint', async () => {
    serve(view({ status: 'In Development', links: links({ events: [event('spec', 'docs/x.md')] }) }))
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('button', { name: 'Plan' })
    expect(screen.getAllByRole('button').map((b) => b.textContent).slice(0, 2)).toEqual(['Resume build', 'Plan'])
    await user.click(screen.getByRole('button', { name: 'Plan' }))
    expect(screen.getByLabelText('reuse existing branch')).not.toBeChecked()
    expect(screen.getByText(HINT)).toBeInTheDocument()
  })

  it('the label carried in router state is the one started', async () => {
    serve(view({ status: 'In Development' }))
    renderPage({ pathname: '/tickets/AS-657', state: { start: 'Resume build' } })
    expect(await screen.findByRole('form', { name: 'start' })).toBeInTheDocument()
    expect(field('brief').value).toBe('Use the as-implementing skill on AS-657.')
  })

  it('start: true on In Development with no spec event starts Plan', async () => {
    serve(view({ status: 'In Development' }))
    renderPage({ pathname: '/tickets/AS-657', state: { start: true } })
    expect(await screen.findByRole('form', { name: 'start' })).toBeInTheDocument()
    expect(field('brief').value).toBe('Use the as-planning skill on AS-657.')
  })

  it('a carried label no longer offered after the re-read gives the status note', async () => {
    serve(view({ status: 'Analysed' }))
    renderPage({ pathname: '/tickets/AS-657', state: { start: 'Plan' } })
    expect(await screen.findByText(/AS-657 is now Analysed/)).toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'start' })).toBeNull()
  })

  it('U9: a live session makes Start ask first, offering to open it or start anyway', async () => {
    serve(view({ status: 'Analysed', links: links({ sessions: ['s1'] }) }), { '/api/sessions?all=true': [session({ sessionId: 's1', alive: true, state: 'working', ticket: 'AS-657' })] })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Build' }))

    const ask = await screen.findByRole('alertdialog')
    expect(screen.queryByRole('form', { name: 'start' })).toBeNull()
    expect(within(ask).getByRole('link', { name: 'open session' })).toHaveAttribute('href', '/terminals/s1')
    await user.click(within(ask).getByRole('button', { name: 'start anyway' }))
    expect(await screen.findByRole('form', { name: 'start' })).toBeInTheDocument()
  })

  it('U11: an Epic, a Subtask and Ready for QA show no Start button; In Development with a live session only links it', async () => {
    for (const over of [{ type: 'Epic' }, { type: 'Subtask' }, { status: 'Ready for QA' }]) {
      serve(view(over))
      const { unmount } = renderPage()
      await screen.findByRole('heading', { name: /AS-657/ })
      expect(screen.queryByRole('button', { name: /^(Plan|Build|Resume build|Review)$/ })).toBeNull()
      unmount()
    }
    serve(view({ status: 'In Development', links: links({ sessions: ['s1'] }) }), { '/api/sessions?all=true': [session({ sessionId: 's1', alive: true, state: 'working', name: 'builder' })] })
    renderPage()
    await screen.findByRole('heading', { name: /AS-657/ })
    expect(screen.queryByRole('button', { name: /^(Plan|Build|Resume build|Review)$/ })).toBeNull()
    expect(screen.getAllByRole('link', { name: 'open session' })[0]).toHaveAttribute('href', '/terminals/s1')
  })

  it('a ticket that is not mine has no Start button', async () => {
    serve(view({ mine: false, assignee: 'Sam' }))
    renderPage()
    await screen.findByRole('heading', { name: /AS-657/ })
    expect(screen.queryByRole('button', { name: 'Plan' })).toBeNull()
  })

  it('Review Focus: Start re-reads the ticket and starts only what its current status still offers', async () => {
    let current = view({ status: 'To Do' })
    serve(() => current)
    const user = userEvent.setup()
    renderPage()
    const button = await screen.findByRole('button', { name: 'Plan' })
    current = view({ status: 'Analysed', links: links({ lastRepos: ['Backend/x'] }) })
    await user.click(button)

    expect(await screen.findByText(/AS-657 is now Analysed; Plan is no longer offered/)).toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'start' })).toBeNull()
  })

  it('Review Focus: when the current status has no Start, the form does not open and the page says so', async () => {
    let current = view({ status: 'To Do' })
    serve(() => current)
    const user = userEvent.setup()
    renderPage()
    const button = await screen.findByRole('button', { name: 'Plan' })
    current = view({ status: 'Ready for QA' })
    await user.click(button)

    expect(await screen.findByText(/now Ready for QA/)).toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'start' })).toBeNull()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Plan' })).toBeNull())
  })

  it('Start re-read: a ticket that moved to In Development with a live session gets no form and no ask', async () => {
    let current = view({ status: 'Analysed' })
    serve(() => current, { '/api/sessions?all=true': [session({ sessionId: 's1', alive: true, state: 'working', name: 'builder' })] })
    const user = userEvent.setup()
    renderPage()
    const button = await screen.findByRole('button', { name: 'Build' })
    current = view({ status: 'In Development', links: links({ sessions: ['s1'] }) })
    await user.click(button)

    expect(await screen.findByText(/with a live session; open it instead/)).toBeInTheDocument()
    expect(screen.queryByRole('form', { name: 'start' })).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.getByRole('link', { name: 'open session' })).toHaveAttribute('href', '/terminals/s1')
  })

  it('shows the ledger rows of the ticket sessions, newest first, with ticket.* rows', async () => {
    const row = (id: string, at: number, event: string, payload: Record<string, unknown>) => ({ v: 1, id, at, event, sessionId: 's1', repo: null, agentId: null, agentType: null, cliVersion: null, payload })
    serve(view({ links: links({ sessions: ['s1'] }) }), {
      '/api/sessions?all=true': [session({ sessionId: 's1', name: 'planner' })],
      '/api/ledger?session=s1&limit=40': [row('a', 1000, 'prompt', { text: 'older prompt' }), row('b', 3000, 'ticket.spec', { value: 'docs/s.md' }), row('c', 2000, 'hook.Stop', {})],
    })
    renderPage()

    const ledger = await screen.findByRole('region', { name: 'Ledger' })
    const lines = within(ledger).getAllByRole('listitem').map((item) => item.textContent ?? '')
    expect(lines[0]).toContain('ticket.spec')
    expect(lines[0]).toContain('docs/s.md')
    expect(lines[1]).toContain('hook.Stop')
    expect(lines[2]).toContain('older prompt')
  })

  it('Build reuses the branch the links name, else the computed one without reuse', async () => {
    serve(view({ status: 'Analysed', links: links({ branch: 'feat/as-657-real' }) }))
    const user = userEvent.setup()
    const first = renderPage()
    await user.click(await screen.findByRole('button', { name: 'Build' }))
    expect(field('branch').value).toBe('feat/as-657-real')
    expect(screen.getByLabelText('reuse existing branch')).toBeChecked()
    first.unmount()

    serve(view({ status: 'Analysed' }))
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Build' }))
    expect(field('branch').value).toBe('feat/as-657-taskmaster-test-ticket-safe-to-ch')
    expect(screen.getByLabelText('reuse existing branch')).not.toBeChecked()
  })

  it('Start works even when the dispatches list fails to load', async () => {
    const stub = serve(view())
    const get = stub.getMockImplementation()!
    stub.mockImplementation(async (input, init) => (String(input) === '/api/dispatch' ? Response.json({ error: 'down' }, { status: 500 }) : get(input, init)))
    const user = userEvent.setup()
    renderPage()
    const button = await screen.findByRole('button', { name: 'Plan' })
    expect(button).toBeEnabled()
    expect(screen.queryByText('loading dispatches…')).toBeNull()
    await user.click(button)
    expect(await screen.findByRole('form', { name: 'start' })).toBeInTheDocument()
  })

  it('starts on arrival, once, when the router state says start', async () => {
    const stub = serve(view())
    renderPage({ pathname: '/tickets/AS-657', state: { start: true } })
    expect(await screen.findByRole('form', { name: 'start' })).toBeInTheDocument()
    expect(field('brief').value).toBe('Use the as-planning skill on AS-657.')
    const reads = () => stub.mock.calls.filter(([url]) => String(url) === '/api/tickets/AS-657').length
    await waitFor(() => expect(reads()).toBe(2))
    await userEvent.setup().click(screen.getByRole('button', { name: '[esc] cancel' }))
    expect(screen.queryByRole('form', { name: 'start' })).toBeNull()
    expect(reads()).toBe(2)
  })

  it('without the router state it waits for the Start press', async () => {
    serve(view())
    renderPage()
    await screen.findByRole('button', { name: 'Plan' })
    expect(screen.queryByRole('form', { name: 'start' })).toBeNull()
  })

  it('refetches the ticket every 60 s', async () => {
    const stub = serve(view())
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      renderPage()
      await vi.waitFor(() => expect(screen.getByRole('heading', { name: /AS-657/ })).toBeInTheDocument())
      const reads = () => stub.mock.calls.filter(([url]) => String(url) === '/api/tickets/AS-657').length
      const before = reads()
      await vi.advanceTimersByTimeAsync(60_500)
      expect(reads()).toBeGreaterThan(before)
    } finally {
      vi.useRealTimers()
    }
  })

  it('links a PR only when it is an https URL, else shows plain text', async () => {
    serve(view({ status: 'Code Review in Progress', links: links({ events: [event('pr', 'https://github.com/o/r/pull/9'), event('pr', 'javascript:alert(1)'), event('pr', 'http://x/pr/2')] }) }))
    renderPage()
    expect(await screen.findByRole('link', { name: 'https://github.com/o/r/pull/9' })).toHaveAttribute('href', 'https://github.com/o/r/pull/9')
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull()
    expect(screen.getByText('http://x/pr/2').closest('a')).toBeNull()
  })

  it('when Jira fails but links exist, shows the error line and the sessions, dispatches and ledger it has', async () => {
    serve(view({ summary: '', status: '', type: '', mine: false, description: '', subtasks: [], error: 'acli: not logged in', links: links({ dispatches: ['dsp1'], sessions: ['s1'], events: [event('spec', 'docs/specs/as-657.md')] }) }), {
      '/api/sessions?all=true': [session({ sessionId: 's1', name: 'planner', state: 'idle', ticket: 'AS-657' })],
      '/api/dispatch': [dispatch({ id: 'dsp1', title: 'AS-657 plan' })],
    })
    renderPage()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not read AS-657 from Jira')
    expect(alert).toHaveTextContent('acli: not logged in')
    expect(alert).toHaveTextContent(LOGIN)
    expect(screen.getByRole('link', { name: 'planner' })).toHaveAttribute('href', '/terminals/s1')
    expect(screen.getByRole('link', { name: 'AS-657 plan' })).toHaveAttribute('href', '/dispatch/dsp1')
    expect(screen.getByText('docs/specs/as-657.md')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Plan|Build|Review/ })).toBeNull()
  })

  it('says why there is no Start', async () => {
    const cases: [Partial<TicketView>, RegExp][] = [
      [{ type: 'Epic' }, /Epics have no start/],
      [{ type: 'Subtask' }, /built with their parent/],
      [{ status: 'Ready for QA' }, /Ready for QA: past code review/],
      [{ mine: false, assignee: 'Sam' }, /Assigned to Sam/],
    ]
    for (const [over, text] of cases) {
      serve(view(over), { '/api/tickets?scope=all': { rows: [], fetchedAt: 1, error: null, scope: 'all' } })
      const { unmount } = renderPage()
      expect(await screen.findByText(text)).toBeInTheDocument()
      unmount()
    }
  })

  it('an Epic lists its child tickets', async () => {
    const child = { key: 'AS-700', type: 'Story', summary: 'a child', status: 'Analysed', assignee: null, mine: false, epic: { key: 'AS-657', summary: 'e' }, subtasks: [] }
    const other = { ...child, key: 'AS-701', epic: { key: 'AS-1', summary: 'z' } }
    serve(view({ type: 'Epic' }), { '/api/tickets?scope=all': { rows: [child, other], fetchedAt: 1, error: null, scope: 'all' } })
    renderPage()
    const section = await screen.findByRole('region', { name: 'Child tickets' })
    expect(await within(section).findByRole('link', { name: 'AS-700' })).toHaveAttribute('href', '/tickets/AS-700')
    expect(within(section).queryByText('AS-701')).toBeNull()
  })

  it('says what is happening while the ticket loads and while Start re-reads it', async () => {
    let release: (v: TicketView) => void = () => {}
    let calls = 0
    serve(() => (++calls === 1 ? view() : new Promise<TicketView>((resolve) => { release = resolve })))
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('button', { name: 'Plan' })
    await user.click(screen.getByRole('button', { name: 'Plan' }))
    expect(await screen.findByText(/checking AS-657's current status in Jira/)).toBeInTheDocument()
    release(view())
    await screen.findByRole('form', { name: 'start' })
  })

  it('says it is reading the ticket from Jira on first load', async () => {
    serve(() => new Promise(() => {}))
    renderPage()
    expect(await screen.findByText(/reading AS-657 from Jira/)).toBeInTheDocument()
  })

  it('puts the no-Start reason above the description, links the parent, and keeps the Ledger section when empty', async () => {
    serve(view({ type: 'Subtask', parent: { key: 'AS-649', type: 'Story' } }))
    renderPage()
    const reason = await screen.findByText(/built with their parent/)
    expect(reason.compareDocumentPosition(screen.getByText('Change a harmless line.')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('link', { name: 'parent AS-649' })).toHaveAttribute('href', '/tickets/AS-649')
    expect(within(screen.getByRole('region', { name: 'Ledger' })).getByText(/no ledger rows yet/)).toBeInTheDocument()
  })

  it('renders the ask and the form above the description, where the button was', async () => {
    serve(view({ status: 'Analysed', links: links({ sessions: ['s1'] }) }), { '/api/sessions?all=true': [session({ sessionId: 's1', alive: true, state: 'working' })] })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Build' }))
    const ask = await screen.findByRole('alertdialog')
    const text = screen.getByText('Change a harmless line.')
    expect(ask.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await user.click(within(ask).getByRole('button', { name: 'start anyway' }))
    const form = await screen.findByRole('form', { name: 'start' })
    expect(form.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('when Jira is down the page says what failed and how to fix it', async () => {
    stubEventSource()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).startsWith('/api/tickets/') ? Response.json({ error: 'acli: not logged in' }, { status: 502 }) : Response.json([]))))
    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not read AS-657 from Jira')
    expect(alert).toHaveTextContent('acli: not logged in')
    expect(alert).toHaveTextContent(LOGIN)
  })
})

describe('Ticket autopilot panel', () => {
  const idle = { run: null, brief: 'Build it.', holdDefault: false }

  it('shows the Autopilot button on an Analysed story of his', async () => {
    serve(view({ status: 'Analysed' }), { '/api/autopilot/AS-657?hold=0': idle })
    renderPage()
    expect(await screen.findByRole('button', { name: 'Autopilot' })).toBeInTheDocument()
  })

  it('hides it on a To Do ticket with no run', async () => {
    serve(view(), { '/api/autopilot/AS-657?hold=0': idle })
    renderPage()
    await screen.findByRole('heading', { name: /AS-657/ })
    expect(screen.queryByRole('button', { name: 'Autopilot' })).not.toBeInTheDocument()
  })
})

