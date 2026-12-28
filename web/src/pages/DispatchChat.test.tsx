import type { Dispatch as DispatchItem, InboxItem, SessionSummary } from '@taskmaster/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchSession } from '../api/client'
import { serveTranscript, stubEventSource } from '../test/fakes'
import { dispatch, dispatchRun, inboxItem, page, row, session } from '../test/fixtures'
import { stubLayout } from '../test/layout'
import { testQueryClient } from '../test/queryClient'
import { DispatchChat } from './DispatchChat'

vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  fetchSession: vi.fn(),
  fetchTranscript: vi.fn(),
}))

const WORKTREE = '/w/Backend/x/.claude/worktrees/fix'
const CLEANUP = `git -C '/w/Backend/x' worktree remove -f -f '${WORKTREE}' && git -C '/w/Backend/x' branch -D 'feat/fix'`

interface Served { list: DispatchItem[]; inbox?: InboxItem[]; cursorRows?: unknown[]; summary?: SessionSummary; sessions?: SessionSummary[] }

function serve({ list, inbox = [], cursorRows = [], summary, sessions = [] }: Served) {
  serveTranscript({ latest: page([row({ role: 'user', text: 'the brief text' }), row({ role: 'assistant', text: 'working on the retry' })]) })
  vi.mocked(fetchSession).mockImplementation(async () => summary ?? session({ sessionId: 's1', transcriptPath: '/t/s1.jsonl', transcriptBytes: 10 }))
  const stub = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url === '/api/dispatch') return Response.json(list)
    if (url === '/api/inbox') return Response.json(inbox)
    if (url === '/api/sessions?all=true') return Response.json(sessions)
    if (/^\/api\/dispatch\/[^/]+\/runs\/\d+\/rows$/.test(url)) return Response.json(cursorRows)
    return Response.json({ error: 'not found' }, { status: 404 })
  })
  vi.stubGlobal('fetch', stub)
  return stub
}

function renderChat(id = 'dsp1') {
  render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter initialEntries={[`/dispatch/${id}`]}>
        <Routes>
          <Route path="/dispatch/:id" element={<DispatchChat />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  stubEventSource()
  stubLayout()
  Element.prototype.scrollIntoView = vi.fn()
})

describe('DispatchChat', () => {
  it('shows the prompt line, the header and a Claude run from its transcript', async () => {
    serve({ list: [dispatch({ branch: 'fix/retry' })] })
    renderChat()
    await vi.waitFor(() => expect(screen.getByTestId('prompt')).toHaveTextContent('~/taskmaster $ dispatch Fix the retry'))
    const header = screen.getByRole('banner')
    expect(within(header).getByText('Backend/x')).toBeInTheDocument()
    expect(within(header).getByText('fix/retry')).toBeInTheDocument()
    expect(within(header).getByText('claude')).toBeInTheDocument()
    expect(within(header).getByText('running')).toBeInTheDocument()
    expect(screen.getByText('[run 1 · claude]')).toBeInTheDocument()
    expect(await screen.findByText('working on the retry')).toBeInTheDocument()
  })

  it('AUTO-TITLE: the prompt line shows the brief line until the session has a name, then the name', async () => {
    serve({ list: [dispatch({ title: null, brief: 'tidy the login page\nmore' })], sessions: [session({ sessionId: 's1', name: 's1' })] })
    renderChat()
    await vi.waitFor(() => expect(screen.getByTestId('prompt')).toHaveTextContent('dispatch tidy the login page'))
  })

  it('AUTO-TITLE: a named session titles the chat', async () => {
    serve({ list: [dispatch({ title: null, brief: 'tidy the login page' })], sessions: [session({ sessionId: 's1', name: 'login-page-tidy' })] })
    renderChat()
    await vi.waitFor(() => expect(screen.getByTestId('prompt')).toHaveTextContent('dispatch login-page-tidy'))
  })

  it('M4: a later run on the same session shows its header and "continues above", not the transcript again', async () => {
    serve({
      list: [dispatch({
        runs: [
          dispatchRun({ n: 1, outcome: 'stopped', endedAt: 5 }),
          dispatchRun({ n: 2, engine: 'cursor', sessionId: null, agentsId: null, chatId: 'c1', outcome: 'stopped', endedAt: 6 }),
          dispatchRun({ n: 3 }),
        ],
      })],
    })
    renderChat()
    expect(await screen.findByText('[run 3 · claude]')).toBeInTheDocument()
    await vi.waitFor(() => expect(screen.getAllByText('working on the retry')).toHaveLength(1))
    expect(screen.getByText('continues above')).toHaveClass('text-term-dim')
  })

  it('says not found for an unknown id once the list has loaded', async () => {
    serve({ list: [dispatch()] })
    renderChat('nope')
    expect(await screen.findByText('dispatch not found')).toBeInTheDocument()
  })

  it('shows a fallback separator and a Cursor run from its rows', async () => {
    serve({
      list: [dispatch({
        fellBack: true,
        runs: [dispatchRun({ n: 1, outcome: 'fellBack', reason: 'usage limit', endedAt: 5 }), dispatchRun({ n: 2, engine: 'cursor', sessionId: null, agentsId: null, chatId: 'c1' })],
      })],
      cursorRows: [{ at: 1, role: 'assistant', text: 'cursor says hello', uuid: null }],
    })
    renderChat()
    expect(await screen.findByText('── claude stopped: usage limit · cursor took over ──')).toBeInTheDocument()
    expect(screen.getByText('[run 2 · cursor]')).toBeInTheDocument()
    expect(await screen.findByText('cursor says hello')).toBeInTheDocument()
  })

  it('shows queued replies dim and failed ones with the reason', async () => {
    serve({
      list: [dispatch({
        queue: [
          { id: 'q1', at: 1, text: 'do the next thing', engine: 'claude', source: 'reply', sentAt: null },
          { id: 'q2', at: 2, text: 'a lost one', engine: 'claude', source: 'reply', sentAt: null, failed: 'reply made a copy' },
        ],
      })],
    })
    renderChat()
    expect(await screen.findByText('> do the next thing (queued)')).toHaveClass('text-term-dim')
    expect(screen.getByText('> a lost one (failed: reply made a copy)')).toHaveClass('text-term-dim')
  })

  it('DispatchChat has no reply box for a claude run and links the terminal', async () => {
    serve({ list: [dispatch()] })
    renderChat()
    expect(await screen.findByRole('link', { name: 'open terminal' })).toHaveAttribute('href', '/terminals/dsp1')
    expect(screen.queryByRole('textbox', { name: /reply/ })).not.toBeInTheDocument()
  })

  it('a tmux cursor run shows one line with the terminal link and no reply box', async () => {
    serve({ list: [dispatch({ runs: [dispatchRun({ engine: 'cursor', sessionId: null, agentsId: null, pid: null, tmux: 'wb-dsp1-1' })] })] })
    renderChat()
    expect(await screen.findByText(/Cursor runs in its terminal/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'open terminal' })).toHaveAttribute('href', '/terminals/dsp1')
    expect(screen.queryByRole('textbox', { name: /reply/ })).not.toBeInTheDocument()
  })

  it('an ended tmux cursor run gets the reply box back', async () => {
    serve({ list: [dispatch({ runs: [dispatchRun({ engine: 'cursor', sessionId: null, agentsId: null, pid: null, tmux: 'wb-dsp1-1', outcome: 'ok', endedAt: 9 })] })] })
    renderChat()
    expect(await screen.findByRole('textbox', { name: /reply/ })).toBeInTheDocument()
    expect(screen.queryByText(/Cursor runs in its terminal/)).not.toBeInTheDocument()
  })

  it('keeps the reply box for a cursor run', async () => {
    serve({ list: [dispatch({ runs: [dispatchRun({ engine: 'cursor', sessionId: null, agentsId: null, pid: 7 })] })] })
    renderChat()
    expect(await screen.findByRole('textbox', { name: /reply/ })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'open terminal' })).not.toBeInTheDocument()
  })

  it('copies claude attach from the latest Claude run', async () => {
    serve({ list: [dispatch()] })
    const user = userEvent.setup()
    const copy = vi.spyOn(navigator.clipboard, 'writeText')
    renderChat()
    await user.click(await screen.findByRole('button', { name: 'claude attach aaaa1111' }))
    expect(copy).toHaveBeenCalledWith('claude attach aaaa1111')
  })

  it('offers git worktree remove -f -f only once the work is not running', async () => {
    serve({ list: [dispatch({ worktree: WORKTREE, branch: 'feat/fix' })] })
    renderChat()
    await screen.findByRole('button', { name: 'claude attach aaaa1111' })
    expect(screen.queryByRole('button', { name: /git worktree remove/ })).not.toBeInTheDocument()
  })

  it.each(['idle', 'stopped', 'failed'] as const)('copies the chained cleanup when %s', async (status) => {
    serve({ list: [dispatch({ worktree: WORKTREE, branch: 'feat/fix', branchMade: ['Backend/x'], status })] })
    const user = userEvent.setup()
    const copy = vi.spyOn(navigator.clipboard, 'writeText')
    renderChat()
    await user.click(await screen.findByRole('button', { name: CLEANUP }))
    expect(copy).toHaveBeenCalledWith(CLEANUP)
  })

  it('chains every repo, main first, and skips one with no worktree', async () => {
    const extra = (repo: string, worktree: string | null) => ({ repo, repoDir: `/w/${repo}`, worktree, branch: 'feat/fix' })
    serve({ list: [dispatch({ worktree: WORKTREE, branch: 'feat/fix', branchMade: ['Backend/x', 'Infra/z'], status: 'idle', extraRepos: [extra('Frontend/y', null), extra('Infra/z', '/w/Infra/z/.claude/worktrees/feat-fix')] })] })
    renderChat()
    const line = `${CLEANUP} && git -C '/w/Infra/z' worktree remove -f -f '/w/Infra/z/.claude/worktrees/feat-fix' && git -C '/w/Infra/z' branch -D 'feat/fix'`
    expect(await screen.findByRole('button', { name: line })).toBeInTheDocument()
  })

  it('removes every worktree but deletes only a branch the dispatch made', async () => {
    const extra = { repo: 'Infra/z', repoDir: '/w/Infra/z', worktree: '/w/Infra/z/.claude/worktrees/feat-fix', branch: 'feat/fix' }
    serve({ list: [dispatch({ worktree: WORKTREE, branch: 'feat/fix', branchMade: ['Infra/z'], status: 'idle', extraRepos: [extra] })] })
    renderChat()
    const line = `git -C '/w/Backend/x' worktree remove -f -f '${WORKTREE}' && git -C '/w/Infra/z' worktree remove -f -f '/w/Infra/z/.claude/worktrees/feat-fix' && git -C '/w/Infra/z' branch -D 'feat/fix'`
    expect(await screen.findByRole('button', { name: line })).toBeInTheDocument()
  })

  it('single-quotes every part so a hostile branch name stays one word', async () => {
    const wt = '/w/Backend/x/.claude/worktrees/feat-a-b-c'
    serve({ list: [dispatch({ worktree: wt, branch: "feat/a;b'c", branchMade: ['Backend/x'], status: 'idle' })] })
    renderChat()
    const line = `git -C '/w/Backend/x' worktree remove -f -f '${wt}' && git -C '/w/Backend/x' branch -D 'feat/a;b'\\''c'`
    expect(await screen.findByRole('button', { name: line })).toBeInTheDocument()
  })

  it('lists each repo with its branch in the header', async () => {
    serve({ list: [dispatch({ branch: 'feat/fix', extraRepos: [{ repo: 'Frontend/y', repoDir: '/w/Frontend/y', worktree: null, branch: 'feat/fix' }] })] })
    renderChat()
    expect(await screen.findByText('Frontend/y')).toBeInTheDocument()
    expect(screen.getAllByText('feat/fix')).toHaveLength(2)
  })

  it('shows a red branch drift line only when the drift is not empty', async () => {
    serve({ list: [dispatch({ branch: 'feat/x', drift: [{ repo: 'Frontend/y', branch: 'other' }] })] })
    renderChat()
    expect(await screen.findByText(/branch drift/)).toHaveClass('text-term-red')
    expect(screen.getByText(/branch drift: Frontend\/y on other, expected feat\/x$/)).toBeInTheDocument()
  })

  it('shows no drift line when there is none', async () => {
    serve({ list: [dispatch()] })
    renderChat()
    await screen.findByRole('button', { name: 'claude attach aaaa1111' })
    expect(screen.queryByText(/branch drift/)).not.toBeInTheDocument()
  })

  it('left-aligns the copy lines and gives them one width rule', async () => {
    serve({ list: [dispatch({ worktree: WORKTREE, branch: 'feat/fix', branchMade: ['Backend/x'], status: 'idle' })] })
    renderChat()
    const attach = await screen.findByRole('button', { name: 'claude attach aaaa1111' })
    const remove = screen.getByRole('button', { name: CLEANUP })
    for (const button of [attach, remove]) expect(button).toHaveClass('text-left', 'w-full')
  })

  it('says the transcript is not available when the session answers 404', async () => {
    serve({ list: [dispatch()] })
    vi.mocked(fetchSession).mockRejectedValue(new Error('404 not found'))
    renderChat()
    expect(await screen.findByText('transcript not available (session s1)')).toHaveClass('text-term-dim')
    expect(screen.queryByText('loading…')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'claude attach aaaa1111' })).toBeInTheDocument()
  })

  it('sizes a run box to its content up to a maximum', async () => {
    serve({
      list: [dispatch({ runs: [dispatchRun({ n: 1, engine: 'cursor', sessionId: null, agentsId: null, chatId: 'c1' })] })],
      cursorRows: [{ at: 1, role: 'assistant', text: 'cursor says hello', uuid: null }],
    })
    renderChat()
    const box = (await screen.findByText('cursor says hello')).closest('section')?.querySelector('div')
    expect(box).not.toHaveClass('h-96')
  })

  it('keeps a fixed height for a long Cursor run and for a Claude run', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ at: i, role: 'assistant', text: `line ${i}`, uuid: `u${i}` }))
    serve({
      list: [dispatch({ runs: [dispatchRun({ n: 1 }), dispatchRun({ n: 2, engine: 'cursor', sessionId: null, agentsId: null, chatId: 'c1' })] })],
      cursorRows: rows,
    })
    renderChat()
    await screen.findByText('[run 2 · cursor]')
    await vi.waitFor(() => {
      const boxes = [...document.querySelectorAll('section > div')]
      expect(boxes).toHaveLength(2)
      for (const box of boxes) expect(box).toHaveClass('h-96')
    })
  })

  it('shows the error of a failed dispatch', async () => {
    serve({ list: [dispatch({ status: 'failed', error: 'Workspace not trusted' })] })
    renderChat()
    expect(await screen.findByText('Workspace not trusted')).toBeInTheDocument()
  })

  it('shows an amber dialog line when the session waits with no inbox card', async () => {
    serve({ list: [dispatch()], summary: session({ sessionId: 's1', state: 'waiting', waitingFor: 'permission', transcriptPath: '/t/s1.jsonl' }) })
    renderChat()
    expect(await screen.findByText('blocked in a dialog: claude attach aaaa1111')).toHaveClass('text-term-amber')
  })

  it('has no dialog line when an inbox card covers the session', async () => {
    serve({
      list: [dispatch()],
      inbox: [inboxItem()],
      summary: session({ sessionId: 's1', state: 'waiting', waitingFor: 'permission', transcriptPath: '/t/s1.jsonl' }),
    })
    renderChat()
    await screen.findByText('working on the retry')
    expect(screen.queryByText(/blocked in a dialog/)).not.toBeInTheDocument()
  })

  it('r focuses the reply box, and keys do not fire while typing in it', async () => {
    serve({ list: [dispatch({ runs: [dispatchRun({ engine: 'cursor', sessionId: null, agentsId: null, pid: 7 })] })] })
    renderChat()
    const box = await screen.findByRole('textbox', { name: 'reply' })
    await userEvent.keyboard('r')
    expect(box).toHaveFocus()
    expect(box).toHaveValue('')
    await userEvent.type(box, 'rrr r')
    expect(box).toHaveValue('rrr r')
    await userEvent.keyboard('{Escape}')
    expect(box).not.toHaveFocus()
  })

  it('never reads a session with an empty id for a run that has none', async () => {
    serve({ list: [dispatch({ runs: [dispatchRun({ sessionId: null })] })] })
    renderChat()
    await screen.findByRole('button', { name: 'claude attach aaaa1111' })
    expect(vi.mocked(fetchSession)).not.toHaveBeenCalledWith('')
  })
})
