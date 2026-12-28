import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import { createMemoryRouter } from 'react-router'
import { RouterProvider } from 'react-router/dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { routes } from './routes'
import { stubEventSource, stubFetch } from './test/fakes'
import { stubLayout } from './test/layout'
import { testQueryClient } from './test/queryClient'

vi.mock('./components/term/XTerm', () => ({ XTerm: ({ id }: { id: string }) => <div data-testid={`xterm-${id}`} /> }))

function renderAt(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] })
  return render(
    <QueryClientProvider client={testQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

describe('routes', () => {
  beforeEach(() => {
    stubEventSource()
    stubLayout()
    stubFetch({
      '/api/sessions': [],
      '/api/sessions?all=true': [],
      '/api/inbox': [],
      '/api/dispatch': [],
      '/api/dispatch/repos': [],
      '/api/activity?limit=200': [],
      '/api/glossary?includeRetired=true': { entries: [], invalid: [] },
      '/api/glossary/proposals': [],
      '/api/kb': { notes: [], invalid: [], staleBefore: 0 },
      '/api/memory': [],
      '/api/terminals': [{
        id: 'abc', title: 'pipelines-d7', repo: 'Backend/x', branch: null, ticket: null, model: null, engine: 'claude',
        dispatchId: null, sessionId: 'abc', state: 'ended', waitingFor: null, updatedAt: 1,
      }],
      '/api/terminals/abc/open': () => new Promise(() => undefined),
    })
  })

  it('shows the board at the root, inside the frame with the navigation', async () => {
    renderAt('/')

    expect(await screen.findByText('no sessions in the workspace')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Board' })).toBeInTheDocument()
    expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Board' })).toHaveAttribute('aria-current', 'page')
  })

  it('sends an old /sessions/:id link to the terminal of that session', async () => {
    renderAt('/sessions/abc')

    expect(await screen.findByText('opening…')).toBeInTheDocument()
    expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Terminals' })).toHaveAttribute('aria-current', 'page')
  })

  it('shows the activity feed at /activity, inside the frame with the navigation', async () => {
    renderAt('/activity')

    expect(await screen.findByText('no events yet')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Activity' })).toBeInTheDocument()
    expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Activity' })).toHaveAttribute('aria-current', 'page')
    expect(screen.queryByRole('heading', { level: 1, name: 'Board' })).not.toBeInTheDocument()
  })

  it('shows the glossary at /glossary, inside the frame with the navigation', async () => {
    renderAt('/glossary')

    expect(await screen.findByText('no entries yet')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Glossary' })).toBeInTheDocument()
    expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Glossary' })).toHaveAttribute('aria-current', 'page')
  })

  it('shows the inbox at /inbox, inside the frame with the navigation', async () => {
    renderAt('/inbox')

    expect(await screen.findByText(/nothing needs you/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Inbox' })).toBeInTheDocument()
    expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Inbox' })).toHaveAttribute('aria-current', 'page')
  })

  it('shows the dispatch page at /dispatch, inside the frame with the navigation', async () => {
    renderAt('/dispatch')

    expect(await screen.findByText('nothing started yet · [n] new')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Dispatch' })).toBeInTheDocument()
    expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Dispatch' })).toHaveAttribute('aria-current', 'page')
  })

  it('routes /dispatch/:id inside the frame', async () => {
    renderAt('/dispatch/dsp1')

    expect(await screen.findByTestId('prompt')).toHaveTextContent('dispatch dsp1')
  })

  it('shows the knowledge page at /knowledge, inside the frame with the navigation', async () => {
    renderAt('/knowledge')

    expect(await screen.findByText(/No notes yet\./)).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Knowledge' })).toBeInTheDocument()
    expect(within(screen.getByRole('navigation')).getByRole('link', { name: 'Knowledge' })).toHaveAttribute('aria-current', 'page')
  })

  it('opens the glossary on its proposals tab for /glossary?tab=proposals', async () => {
    renderAt('/glossary?tab=proposals')

    expect(await screen.findByRole('tab', { name: /proposals/ })).toHaveAttribute('aria-selected', 'true')
  })
})
