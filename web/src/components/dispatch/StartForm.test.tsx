import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEventSource } from '../../test/fakes'
import { dispatch } from '../../test/fixtures'
import { testQueryClient } from '../../test/queryClient'
import { StartForm } from './StartForm'

const REPOS: { repo: string; dir: string; base: string | null }[] = [
  { repo: 'Backend/x', dir: '/w/Backend/x', base: 'main' }, { repo: 'Frontend/y', dir: '/w/Frontend/y', base: 'develop' }, { repo: 'Infra/z', dir: '/w/Infra/z', base: null },
]
let groups: { slug: string; name: string; repos: string[] }[] = []
const calls: { method: string; url: string; body: unknown }[] = []
let suggestion: { picks: string[]; ranked: { repo: string; score: number; why: string[] }[] } = { picks: [], ranked: [] }
const asked: unknown[] = []

type Post = (body: unknown) => Response | Promise<Response>

function serve(post: Post) {
  const posts: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/dispatch/suggest') { asked.push(JSON.parse(String(init?.body))); return Response.json(suggestion) }
    if (init?.method !== undefined && init.method !== 'GET' && url !== '/api/dispatch') calls.push({ method: init.method, url, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) })
    if (url === '/api/dispatch/repos') return Response.json(REPOS)
    if (url === '/api/dispatch/groups' && init?.method === 'POST') return Response.json({ slug: 'g', name: 'g', repos: [] }, { status: 201 })
    if (url === '/api/dispatch/groups') return Response.json(groups)
    if (url.startsWith('/api/dispatch/groups/') && init?.method === 'DELETE') return new Response(null, { status: 204 })
    if (url === '/api/dispatch/repos/Infra/z/branches') return Response.json(['main', 'release'])
    if (url === '/api/dispatch/bases/Infra/z' && init?.method === 'PUT') { REPOS[2]!.base = 'release'; return new Response(null, { status: 204 }) }
    if (url === 'never') return new Response(null, { status: 204 })
    if (url === '/api/dispatch' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as unknown
      posts.push(body)
      return post(body)
    }
    return Response.json({ error: 'not found' }, { status: 404 })
  }))
  return posts
}

function renderForm(client = testQueryClient()) {
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/dispatch']}>
        <Routes>
          <Route path="/dispatch" element={<StartForm onClose={() => {}} />} />
          <Route path="/terminals/:id" element={<p>chat page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  stubEventSource()
  groups = []
  REPOS[2]!.base = null
  calls.length = 0
  suggestion = { picks: [], ranked: [] }
  asked.length = 0
})

const pick = (repo: string) => userEvent.selectOptions(screen.getByLabelText('repo'), repo)

async function fill() {
  await screen.findByRole('option', { name: 'Backend/x' })
  await pick('Backend/x')
  await userEvent.type(screen.getByLabelText('title'), 'Fix it')
  await userEvent.type(screen.getByLabelText('brief'), 'do the thing')
}

const BRANCH = 'feat/fix-it'

describe('StartForm', () => {
  it('colours the worktree checkbox with the green token', () => {
    renderForm()
    expect(screen.getByLabelText('worktree')).toHaveClass('accent-term-green')
  })

  it('start lands on /terminals/<id>', async () => {
    serve(() => Response.json(dispatch({ id: 'dsp9' }), { status: 201 }))
    renderForm()
    await fill()
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    expect(await screen.findByText('chat page')).toBeInTheDocument()
  })

  it('marks the terminals list stale before it navigates', async () => {
    serve(() => Response.json(dispatch({ id: 'dsp9' }), { status: 201 }))
    const client = testQueryClient()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    renderForm(client)
    await fill()
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    await screen.findByText('chat page')
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['terminals'] })
  })

  it('starts with an empty brief', async () => {
    const posts = serve(() => Response.json(dispatch({ id: 'dsp9' }), { status: 201 }))
    renderForm()
    await screen.findByRole('option', { name: 'Backend/x' })
    await pick('Backend/x')
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    await screen.findByText('chat page')
    expect(posts[0]).toMatchObject({ repo: 'Backend/x', brief: '' })
  })

  it('posts exactly the default choices and goes to the chat on 201', async () => {
    const posts = serve(() => Response.json(dispatch({ id: 'dsp9' }), { status: 201 }))
    renderForm()
    await fill()
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    expect(await screen.findByText('chat page')).toBeInTheDocument()
    expect(posts).toEqual([{ title: 'Fix it', repo: 'Backend/x', brief: 'do the thing', route: 'auto', model: null, effort: null, permissionMode: 'auto', useWorktree: true, branch: BRANCH, extraRepos: [], reuseBranch: false }])
  })

  it('AUTO-TITLE: a blank title posts no title', async () => {
    const posts = serve(() => Response.json(dispatch({ id: 'dsp9', title: null }), { status: 201 }))
    renderForm()
    await screen.findByRole('option', { name: 'Backend/x' })
    await pick('Backend/x')
    await userEvent.type(screen.getByLabelText('title'), '   ')
    await userEvent.type(screen.getByLabelText('brief'), 'do the thing')
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    expect(await screen.findByText('chat page')).toBeInTheDocument()
    expect(posts).toEqual([{ repo: 'Backend/x', brief: 'do the thing', route: 'auto', model: null, effort: null, permissionMode: 'auto', useWorktree: true, branch: 'feat/do-the-thing', extraRepos: [], reuseBranch: false }])
  })

  it('posts the chosen values', async () => {
    const posts = serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    await userEvent.click(screen.getByRole('button', { name: 'remove Backend/x' }))
    await pick('Frontend/y')
    await userEvent.selectOptions(screen.getByLabelText('engine'), 'cursor')
    await userEvent.type(screen.getByLabelText('model'), 'opus')
    await userEvent.selectOptions(screen.getByLabelText('effort'), 'high')
    await userEvent.selectOptions(screen.getByLabelText('permission mode'), 'plan')
    await userEvent.click(screen.getByLabelText('worktree'))
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    await screen.findByText('chat page')
    expect(posts).toEqual([{ title: 'Fix it', repo: 'Frontend/y', brief: 'do the thing', route: 'cursor', model: 'opus', effort: 'high', permissionMode: 'plan', useWorktree: false, extraRepos: [] }])
  })

  it('submits on cmd+enter from the brief', async () => {
    const posts = serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}')
    await screen.findByText('chat page')
    expect(posts).toHaveLength(1)
  })

  it('is disabled while posting, so a double click starts once', async () => {
    let finish: (res: Response) => void = () => {}
    const posts = serve(() => new Promise<Response>((done) => { finish = done }))
    renderForm()
    await fill()
    const button = screen.getByRole('button', { name: /start/ })
    await userEvent.click(button)
    await waitFor(() => expect(button).toBeDisabled())
    await userEvent.click(button)
    expect(posts).toHaveLength(1)
    finish(Response.json(dispatch(), { status: 201 }))
    await screen.findByText('chat page')
  })

  it('shows the error of a 400 and stays', async () => {
    serve(() => Response.json({ error: 'unknown repo' }, { status: 400 }))
    renderForm()
    await fill()
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    expect(await screen.findByText('unknown repo')).toBeInTheDocument()
    expect(screen.queryByText('chat page')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /start/ })).toBeEnabled()
  })

  it('an untrusted repo (201 failed) stays on the form with the trust steps', async () => {
    serve(() => Response.json(dispatch({ status: 'failed', error: 'Workspace not trusted: /w/Backend/x', repoDir: '/w/Backend/x' }), { status: 201 }))
    renderForm()
    await fill()
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    expect(await screen.findByText('Workspace not trusted: /w/Backend/x')).toBeInTheDocument()
    expect(screen.getByText('run `claude` once in /w/Backend/x and accept the trust prompt, then start again')).toBeInTheDocument()
    expect(screen.queryByText('chat page')).not.toBeInTheDocument()
  })

  it('another failed 201 navigates to the chat and shows no trust hint', async () => {
    serve(() => Response.json(dispatch({ status: 'failed', error: 'cursor needs a worktree' }), { status: 201 }))
    renderForm()
    await fill()
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    expect(await screen.findByText('chat page')).toBeInTheDocument()
    expect(screen.queryByText(/trust prompt/)).not.toBeInTheDocument()
  })

  it('plain Enter in the title or model field does not post', async () => {
    const posts = serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    await userEvent.click(screen.getByLabelText('title'))
    await userEvent.keyboard('{Enter}')
    await userEvent.click(screen.getByLabelText('model'))
    await userEvent.keyboard('{Enter}')
    expect(posts).toHaveLength(0)
  })

  it('the first Escape in a filled brief blurs it and keeps the form; the next closes', async () => {
    serve(() => Response.json(dispatch(), { status: 201 }))
    const onClose = vi.fn()
    render(
      <QueryClientProvider client={testQueryClient()}>
        <MemoryRouter><StartForm onClose={onClose} /></MemoryRouter>
      </QueryClientProvider>,
    )
    await screen.findByRole('option', { name: 'Backend/x' })
    const brief = screen.getByLabelText('brief')
    await userEvent.type(brief, 'text')
    await userEvent.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(brief).not.toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('start stays disabled until a repo is picked', async () => {
    serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await screen.findByRole('option', { name: 'Backend/x' })
    expect(screen.getByRole('button', { name: /start/ })).toBeDisabled()
    await pick('Backend/x')
    expect(screen.getByRole('button', { name: /start/ })).toBeEnabled()
  })

  it('the first pick is main; picks move and remove; the post has repo and extraRepos', async () => {
    const posts = serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    await pick('Frontend/y')
    const list = screen.getByRole('list', { name: 'picked repos' })
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([expect.stringContaining('Backend/x'), expect.stringContaining('Frontend/y')])
    expect(within(within(list).getAllByRole('listitem')[0]!).getByText('main')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'up Frontend/y' }))
    expect(within(within(list).getAllByRole('listitem')[0]!).getByText('Frontend/y')).toBeInTheDocument()
    expect(within(within(list).getAllByRole('listitem')[0]!).getByText('main')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    await screen.findByText('chat page')
    expect(posts).toMatchObject([{ repo: 'Frontend/y', extraRepos: ['Backend/x'] }])
  })

  it('a removed pick leaves the list and the post', async () => {
    const posts = serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    await pick('Frontend/y')
    await userEvent.click(screen.getByRole('button', { name: 'remove Frontend/y' }))
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    await screen.findByText('chat page')
    expect(posts).toMatchObject([{ repo: 'Backend/x', extraRepos: [] }])
  })

  it('picking a group fills the picks', async () => {
    groups = [{ slug: 'pair', name: 'pair', repos: ['Frontend/y', 'Backend/x'] }]
    serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await screen.findByRole('option', { name: 'pair' })
    await userEvent.selectOptions(screen.getByLabelText('group'), 'pair')
    const items = within(screen.getByRole('list', { name: 'picked repos' })).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual([expect.stringContaining('Frontend/y'), expect.stringContaining('Backend/x')])
  })

  it('a group repo that is gone is struck out and blocks the start', async () => {
    groups = [{ slug: 'old', name: 'old', repos: ['Backend/x', 'Gone/q'] }]
    serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await screen.findByRole('option', { name: 'old' })
    await userEvent.selectOptions(screen.getByLabelText('group'), 'old')
    expect(screen.getByText('Gone/q')).toHaveClass('line-through')
    expect(screen.getByRole('button', { name: /start/ })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'remove Gone/q' }))
    expect(screen.getByRole('button', { name: /start/ })).toBeEnabled()
  })

  it('the branch defaults from the title, follows it, and can be typed over', async () => {
    const posts = serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    expect(screen.getByLabelText('branch')).toHaveValue('feat/fix-it')
    await userEvent.clear(screen.getByLabelText('title'))
    await userEvent.type(screen.getByLabelText('title'), 'Other work')
    expect(screen.getByLabelText('branch')).toHaveValue('feat/other-work')
    await userEvent.clear(screen.getByLabelText('branch'))
    await userEvent.type(screen.getByLabelText('branch'), 'fix/mine')
    await userEvent.click(screen.getByLabelText('reuse existing branch'))
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    await screen.findByText('chat page')
    expect(posts).toMatchObject([{ branch: 'fix/mine', reuseBranch: true }])
  })

  it('a repo with no prod branch asks for one, PUTs the pick, and blocks the start until then', async () => {
    serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    await pick('Infra/z')
    expect(screen.getByRole('button', { name: /start/ })).toBeDisabled()
    expect(await screen.findByRole('option', { name: 'release' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'origin/release' })).not.toBeInTheDocument()
    await userEvent.selectOptions(screen.getByLabelText('prod branch for Infra/z?'), 'release')
    await waitFor(() => expect(calls).toContainEqual({ method: 'PUT', url: '/api/dispatch/bases/Infra/z', body: { branch: 'release' } }))
    await waitFor(() => expect(screen.getByRole('button', { name: /start/ })).toBeEnabled())
    expect(screen.queryByLabelText('prod branch for Infra/z?')).not.toBeInTheDocument()
  })

  it('save as group posts the name and the picks', async () => {
    serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    await pick('Frontend/y')
    await userEvent.type(screen.getByLabelText('group name'), 'pair')
    await userEvent.click(screen.getByRole('button', { name: 'save as group' }))
    await waitFor(() => expect(calls).toEqual([{ method: 'POST', url: '/api/dispatch/groups', body: { name: 'pair', repos: ['Backend/x', 'Frontend/y'] } }]))
  })

  it('delete group sends a DELETE for the chosen group', async () => {
    groups = [{ slug: 'pair', name: 'pair', repos: ['Backend/x'] }]
    serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await screen.findByRole('option', { name: 'pair' })
    await userEvent.selectOptions(screen.getByLabelText('group'), 'pair')
    await userEvent.click(screen.getByRole('button', { name: 'delete group' }))
    expect(calls).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'confirm delete' }))
    await waitFor(() => expect(calls).toEqual([{ method: 'DELETE', url: '/api/dispatch/groups/pair', body: undefined }]))
  })

  it('shows a pick a repo hint until a repo is picked', async () => {
    serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await screen.findByRole('option', { name: 'Backend/x' })
    expect(screen.getByText('pick a repo')).toHaveClass('text-term-dim')
    await pick('Backend/x')
    expect(screen.queryByText('pick a repo')).not.toBeInTheDocument()
  })

  it('hides the branch fields and posts no branch when the worktree box is off', async () => {
    const posts = serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    await userEvent.click(screen.getByLabelText('worktree'))
    expect(screen.queryByLabelText('branch')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('reuse existing branch')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /start/ }))
    await screen.findByText('chat page')
    expect(posts[0]).not.toHaveProperty('branch')
    expect(posts[0]).not.toHaveProperty('reuseBranch')
  })

  it('gives the group name field a valid id', async () => {
    serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    expect(screen.getByLabelText('group name').id).not.toMatch(/\s/)
  })

  it('plain Enter in the group name does not save or start', async () => {
    const posts = serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    await fill()
    await userEvent.type(screen.getByLabelText('group name'), 'pair{Enter}')
    expect(posts).toHaveLength(0)
    expect(calls).toHaveLength(0)
  })

  it('focuses the title when it opens', async () => {
    serve(() => Response.json(dispatch(), { status: 201 }))
    renderForm()
    expect(screen.getByLabelText('title')).toHaveFocus()
  })

  it('U5: preset values read as normal text, an empty form keeps its placeholders', async () => {
    serve(() => Response.json({}))
    const preset = { title: 'AS-1 x', branch: 'feat/as-1', brief: 'Use the as-planning skill on AS-1.', repos: [], ticket: 'AS-1', reuseBranch: false, hint: null }
    render(
      <QueryClientProvider client={testQueryClient()}>
        <MemoryRouter><StartForm onClose={() => {}} preset={preset} /></MemoryRouter>
      </QueryClientProvider>,
    )
    for (const name of ['title', 'brief']) expect(screen.getByLabelText(name)).toHaveClass('text-term-fg')
    expect(screen.getByLabelText('model')).not.toHaveClass('text-term-fg')
  })

  describe('suggested repos', () => {
    const picked = () => within(screen.getByRole('list', { name: 'picked repos' })).queryAllByRole('listitem').map((li) => li.textContent)
    const SUGGESTED = { picks: ['Backend/x', 'Frontend/y', 'Gone/q'], ranked: [{ repo: 'Backend/x', score: 12, why: ['named in the text', 'code has find_task'] }, { repo: 'Frontend/y', score: 7, why: ['glossary: queue'] }] }

    it('fills the picks from the title and brief once typing rests, says why, and starts with them', async () => {
      const posts = serve(() => Response.json(dispatch({ id: 'dsp9' }), { status: 201 }))
      suggestion = SUGGESTED
      renderForm()
      await screen.findByRole('option', { name: 'Backend/x' })
      await userEvent.type(screen.getByLabelText('brief'), 'fix find_task in x')
      expect(await screen.findByText('suggested: named in the text; code has find_task', {}, { timeout: 3000 })).toBeInTheDocument()
      expect(picked()).toEqual(['Backend/xmainsuggested: named in the text; code has find_task↑↓x', 'Frontend/ysuggested: glossary: queue↑↓x'])
      expect(asked.at(-1)).toEqual({ title: '', brief: 'fix find_task in x' })
      await userEvent.click(screen.getByRole('button', { name: /start/ }))
      await screen.findByText('chat page')
      expect(posts[0]).toMatchObject({ repo: 'Backend/x', extraRepos: ['Frontend/y'] })
    })

    it('stops following the suggestion once a repo is changed by hand', async () => {
      serve(() => Response.json(dispatch({ id: 'dsp9' }), { status: 201 }))
      suggestion = SUGGESTED
      renderForm()
      await screen.findByRole('option', { name: 'Backend/x' })
      await userEvent.type(screen.getByLabelText('brief'), 'one')
      await screen.findByText(/^suggested: glossary/, {}, { timeout: 3000 })
      await userEvent.click(screen.getByRole('button', { name: 'remove Backend/x' }))
      expect(picked()).toEqual(['Frontend/ymain↑↓x'])
      const before = asked.length
      suggestion = { picks: ['Backend/x'], ranked: [] }
      await userEvent.type(screen.getByLabelText('brief'), ' two')
      await new Promise((done) => setTimeout(done, 700))
      expect(asked).toHaveLength(before)
      expect(picked()).toEqual(['Frontend/ymain↑↓x'])
    })

    it('does not ask when a repo was picked first, or when the form is empty', async () => {
      serve(() => Response.json(dispatch({ id: 'dsp9' }), { status: 201 }))
      suggestion = SUGGESTED
      renderForm()
      await screen.findByRole('option', { name: 'Backend/x' })
      await new Promise((done) => setTimeout(done, 700))
      await pick('Frontend/y')
      await userEvent.type(screen.getByLabelText('brief'), 'fix x')
      await new Promise((done) => setTimeout(done, 700))
      expect(asked).toEqual([])
      expect(picked()).toEqual(['Frontend/ymain↑↓x'])
    })

    it('asks with the ticket of a preset that has no repos, and not at all for one that has them', async () => {
      serve(() => Response.json(dispatch({ id: 'dsp9' }), { status: 201 }))
      suggestion = SUGGESTED
      const preset = { title: 'AS-1 x', branch: 'feat/as-1', brief: 'Use the as-planning skill on AS-1.', repos: [] as string[], ticket: 'AS-1', reuseBranch: false, hint: null }
      const show = (p: typeof preset) => render(
        <QueryClientProvider client={testQueryClient()}>
          <MemoryRouter><StartForm onClose={() => {}} preset={p} /></MemoryRouter>
        </QueryClientProvider>,
      )
      const first = show(preset)
      await screen.findByText(/^suggested: glossary/, {}, { timeout: 3000 })
      expect(asked).toEqual([{ title: 'AS-1 x', brief: 'Use the as-planning skill on AS-1.', ticket: 'AS-1' }])
      first.unmount()
      asked.length = 0
      show({ ...preset, repos: ['Frontend/y'] })
      await new Promise((done) => setTimeout(done, 700))
      expect(asked).toEqual([])
      expect(picked()).toEqual(['Frontend/ymain↑↓x'])
    })
  })
})
