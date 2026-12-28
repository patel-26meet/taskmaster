import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEventSource, stubFetch } from '../test/fakes'
import { dispatch, dispatchRun, session } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Dispatch } from './Dispatch'

function renderPage(list: unknown[], sessions: unknown[] = []) {
  stubFetch({ '/api/dispatch': list, '/api/dispatch/repos': [{ repo: 'Backend/x', dir: '/w/Backend/x' }], '/api/sessions?all=true': sessions })
  render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter initialEntries={['/dispatch']}>
        <Routes>
          <Route path="/dispatch" element={<Dispatch />} />
          <Route path="/dispatch/:id" element={<p>chat page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  stubEventSource()
  Element.prototype.scrollIntoView = vi.fn()
})

describe('Dispatch page', () => {
  it('says nothing is started and offers n', async () => {
    renderPage([])
    expect(await screen.findByText('nothing started yet · [n] new')).toBeInTheDocument()
    expect(screen.getByTestId('prompt')).toHaveTextContent('~/taskmaster $ dispatch')
  })

  it('counts running work and lists a row with title, repo, engine and age', async () => {
    renderPage([dispatch(), dispatch({ id: 'd2', title: 'Other', status: 'stopped' })])
    expect(await screen.findByText('[1 running]')).toHaveClass('text-term-blue')
    const row = screen.getByRole('button', { name: /Fix the retry/ })
    expect(within(row).getByText('Backend/x')).toBeInTheDocument()
    expect(within(row).getByText('claude')).toBeInTheDocument()
    expect(within(row).getByText(/ago/)).toBeInTheDocument()
  })

  it('shows +N repos for the extra repos and a red branch drift line', async () => {
    const extra = { repo: 'Frontend/y', repoDir: '/w/Frontend/y', worktree: null, branch: null }
    renderPage([dispatch({ extraRepos: [extra, { ...extra, repo: 'Infra/z' }], drift: [{ repo: 'Infra/z', branch: null }] }), dispatch({ id: 'd2', title: 'Other' })])
    const row = await screen.findByRole('button', { name: /Fix the retry/ })
    expect(within(row).getByText('+2 repos')).toBeInTheDocument()
    expect(within(row).getByText(/branch drift/)).toHaveClass('text-term-red')
    const other = screen.getByRole('button', { name: /Other/ })
    expect(within(other).queryByText(/repos/)).not.toBeInTheDocument()
    expect(within(other).queryByText(/branch drift/)).not.toBeInTheDocument()
  })

  it('AUTO-TITLE: a dispatch with no title shows its brief line dim until its session has a name', async () => {
    renderPage([dispatch({ title: null, brief: 'tidy the login page\nand its tests' })], [session({ sessionId: 's1', name: 's1' })])
    expect(await screen.findByText('tidy the login page')).toHaveClass('text-term-dim')
  })

  it('AUTO-TITLE: then the session name', async () => {
    renderPage([dispatch({ title: null, brief: 'tidy the login page' })], [session({ sessionId: 's1', name: 'login-page-tidy' })])
    expect(await screen.findByText('login-page-tidy')).not.toHaveClass('text-term-dim')
    expect(screen.queryByText('tidy the login page')).not.toBeInTheDocument()
  })

  it('shows a fallback dispatch as claude → cursor', async () => {
    renderPage([dispatch({ fellBack: true, runs: [dispatchRun({ n: 1, outcome: 'fellBack' }), dispatchRun({ n: 2, engine: 'cursor', sessionId: null })] })])
    expect(await screen.findByText('claude → cursor')).toBeInTheDocument()
  })

  it('shows a failed row with the word failed and its error on a second line', async () => {
    renderPage([dispatch({ status: 'failed', error: 'Workspace not trusted: /w/Backend/x' })])
    const row = await screen.findByRole('button', { name: /Fix the retry/ })
    expect(within(row).getByText('failed')).toHaveClass('text-term-red')
    expect(within(row).getByText('Workspace not trusted: /w/Backend/x')).toBeInTheDocument()
  })

  it('uses the dark background token for every text of the selected row', async () => {
    renderPage([dispatch({ status: 'idle' })])
    const row = await screen.findByRole('button', { name: /Fix the retry/ })
    await userEvent.keyboard('j')
    expect(row).toHaveClass('bg-term-green', 'text-term-bg')
    const coloured = [row, ...row.querySelectorAll('*')].filter((node) => /text-term-(fg|fg2|dim|amber|blue|red)\b/.test(node.getAttribute('class') ?? ''))
    expect(coloured).toEqual([])
  })

  it('counts in the dim tone at zero and blue above it', async () => {
    renderPage([dispatch({ status: 'idle' })])
    expect(await screen.findByText('[0 running]')).toHaveClass('text-term-dim')
  })

  it('opens the chat on click', async () => {
    renderPage([dispatch(), dispatch({ id: 'd2', title: 'Other' })])
    await userEvent.click(await screen.findByRole('button', { name: /Fix the retry/ }))
    expect(await screen.findByText('chat page')).toBeInTheDocument()
  })

  it('j then enter opens the first row', async () => {
    renderPage([dispatch()])
    await screen.findByRole('button', { name: /Fix the retry/ })
    await userEvent.keyboard('j{Enter}')
    expect(await screen.findByText('chat page')).toBeInTheDocument()
  })

  it('n opens the form, but not while typing in the brief', async () => {
    renderPage([dispatch()])
    await screen.findByRole('button', { name: /Fix the retry/ })
    expect(screen.queryByLabelText('brief')).not.toBeInTheDocument()
    await userEvent.keyboard('n')
    const brief = await screen.findByLabelText('brief')
    expect(screen.getByLabelText('title')).toHaveFocus()
    await userEvent.type(brief, 'an n here')
    expect(brief).toHaveFocus()
    expect(brief).toHaveValue('an n here')
  })

  it('has a visible control for the form', async () => {
    renderPage([])
    await userEvent.click(await screen.findByRole('button', { name: /new/ }))
    expect(await screen.findByLabelText('brief')).toBeInTheDocument()
  })
})
