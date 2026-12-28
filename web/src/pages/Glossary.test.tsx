import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEventSource, stubFetch } from '../test/fakes'
import { glossaryEntry, glossaryProposal, glossaryRender, glossarySelection } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Glossary } from './Glossary'

function renderPage(routes: Record<string, unknown> = {}) {
  const fetchStub = stubFetch({
    '/api/glossary?includeRetired=true': { entries: [glossaryEntry()], invalid: [] },
    '/api/glossary/proposals': [glossaryProposal()],
    '/api/glossary/render/all': [glossaryRender()],
    ...routes,
  })
  render(
    <QueryClientProvider client={testQueryClient()}>
      <Glossary />
    </QueryClientProvider>,
  )
  return fetchStub
}

beforeEach(() => {
  stubEventSource()
})

describe('Glossary page', () => {
  it('lists the entries and opens one in the editor', async () => {
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: /club-together/ }))

    expect(screen.getByLabelText('Injected line')).toHaveTextContent('**club-together**')
    expect(screen.getByLabelText('slug')).toHaveValue('club-together')
  })

  it('shows the count of proposals on its tab, and the queue under it', async () => {
    renderPage()

    const tab = await screen.findByRole('tab', { name: /proposals/ })
    expect(await within(tab).findByText('1')).toBeInTheDocument()
    await userEvent.click(tab)

    expect(await screen.findByText('Meet said: spin up two replicas.')).toBeInTheDocument()
  })

  it('opens the editor prefilled for edit then approve', async () => {
    renderPage()
    await userEvent.click(await screen.findByRole('tab', { name: /proposals/ }))

    await userEvent.click(await screen.findByRole('button', { name: 'Edit then approve' }))

    expect(screen.getByLabelText('term')).toHaveValue('replica')
    expect(screen.getByRole('button', { name: 'Approve with edits' })).toBeInTheDocument()
  })

  it('starts a new entry from the list header and saves it with a PUT', async () => {
    const lane = glossaryEntry({ slug: 'lane', term: 'lane' })
    let saved = false
    const fetchStub = renderPage({
      '/api/glossary/lane': () => {
        saved = true
        return lane
      },
      '/api/glossary?includeRetired=true': () => ({ entries: saved ? [glossaryEntry(), lane] : [glossaryEntry()], invalid: [] }),
    })
    await userEvent.click(await screen.findByRole('button', { name: 'New entry' }))
    await userEvent.type(screen.getByLabelText('term'), 'lane')
    await userEvent.type(screen.getByLabelText('means'), 'A path work travels along.')

    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByLabelText('slug')).toHaveAttribute('readonly')
    const put = fetchStub.mock.calls.find(([, init]) => init?.method === 'PUT')
    expect(String(put?.[0])).toBe('/api/glossary/lane')
    expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({ slug: 'lane', term: 'lane', meaning: 'A path work travels along.' })
  })

  it('says when the glossary could not be loaded', async () => {
    renderPage({ '/api/glossary?includeRetired=true': () => { throw new Error('down') } })
    expect(await screen.findByText(/Could not load the glossary/)).toBeInTheDocument()
  })

  it('opens the selections tab with recent picks', async () => {
    renderPage({
      '/api/glossary/selections?limit=100': [glossarySelection()],
      '/api/sessions?all=true': [],
    })

    await userEvent.click(await screen.findByRole('tab', { name: 'selections' }))

    expect(await screen.findByText('412 ms')).toBeInTheDocument()
  })

  it('opens the clicked entry in the editor, not "Pick an entry"', async () => {
    renderPage({
      '/api/glossary?includeRetired=true': { entries: [glossaryEntry(), glossaryEntry({ slug: 'find', term: 'find' })], invalid: [] },
    })

    await userEvent.click(await screen.findByRole('button', { name: /find/ }))

    expect(screen.getByLabelText('term')).toHaveValue('find')
    expect(screen.queryByText(/Pick an entry/)).not.toBeInTheDocument()
  })

  it('says loading… in the entry pane while the entries are pending', async () => {
    renderPage({ '/api/glossary?includeRetired=true': () => new Promise(() => {}) })

    expect(await screen.findByText('loading…')).toBeInTheDocument()
    expect(screen.queryByText(/Pick an entry/)).not.toBeInTheDocument()
  })

  it('shows the prompt and the key hints', async () => {
    renderPage()
    expect(await screen.findByTestId('prompt')).toHaveTextContent('glossary')
    expect(screen.getByText('enter e', { selector: 'kbd' })).toBeInTheDocument()
  })

  it('focuses the search box on / without typing it', async () => {
    renderPage()
    await screen.findByRole('button', { name: /club-together/ })

    await userEvent.keyboard('/')

    const search = screen.getByRole('searchbox', { name: 'Search entries' })
    expect(search).toHaveFocus()
    expect(search).toHaveValue('')
  })

  it('opens the second entry with j then enter', async () => {
    renderPage({
      '/api/glossary?includeRetired=true': { entries: [glossaryEntry(), glossaryEntry({ slug: 'find', term: 'find' })], invalid: [] },
    })
    await screen.findByRole('button', { name: /find/ })

    await userEvent.keyboard('jj{Enter}')

    expect(screen.getByLabelText('term')).toHaveValue('find')
  })

  afterEach(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView
  })

  it('moves the green row with the arrow keys and scrolls it into view', async () => {
    const scroll = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { value: scroll, configurable: true, writable: true })
    renderPage({
      '/api/glossary?includeRetired=true': { entries: [glossaryEntry(), glossaryEntry({ slug: 'find', term: 'find' })], invalid: [] },
    })
    const first = await screen.findByRole('button', { name: /club-together/ })
    const second = screen.getByRole('button', { name: /find/ })

    await userEvent.keyboard('{ArrowDown}{ArrowDown}')
    expect(second).toHaveAttribute('aria-current', 'true')
    expect(second).toHaveFocus()
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
    await userEvent.keyboard('{ArrowUp}')
    expect(first).toHaveAttribute('aria-current', 'true')
    const search = screen.getByRole('searchbox', { name: 'Search entries' })
    await userEvent.click(search)
    await userEvent.keyboard('{ArrowDown}')
    expect(first).toHaveAttribute('aria-current', 'true')
  })

  it('ArrowDown on a focused tab still moves the green row', async () => {
    renderPage({
      '/api/glossary?includeRetired=true': { entries: [glossaryEntry(), glossaryEntry({ slug: 'find', term: 'find' })], invalid: [] },
    })
    const first = await screen.findByRole('button', { name: /club-together/ })
    screen.getAllByRole('tab')[0].focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(first).toHaveAttribute('aria-current', 'true')
  })

  it('ArrowDown in the Rendered block viewport is not prevented and focus stays', async () => {
    renderPage({
      '/api/glossary?includeRetired=true': { entries: [glossaryEntry(), glossaryEntry({ slug: 'find', term: 'find' })], invalid: [] },
      '/api/glossary/render/all': [glossaryRender({ repo: '.' })],
      '/api/glossary/render?repo=workspace': glossaryRender(),
    })
    await screen.findByRole('button', { name: /club-together/ })
    await userEvent.click(screen.getByRole('tab', { name: 'render' }))
    const viewport = await screen.findByLabelText('Rendered block')
    viewport.focus()
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true, bubbles: true })
    viewport.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    expect(viewport).toHaveFocus()
  })

  it('opens the selected entry with e, and k moves back', async () => {
    renderPage({
      '/api/glossary?includeRetired=true': { entries: [glossaryEntry(), glossaryEntry({ slug: 'find', term: 'find' })], invalid: [] },
    })
    await screen.findByRole('button', { name: /find/ })

    await userEvent.keyboard('jjke')

    expect(screen.getByLabelText('term')).toHaveValue('club-together')
  })

  it('types j in the search box and leaves it on Escape', async () => {
    renderPage()
    await screen.findByRole('button', { name: /club-together/ })
    const search = screen.getByRole('searchbox', { name: 'Search entries' })

    await userEvent.click(search)
    await userEvent.keyboard('j')
    expect(search).toHaveValue('j')
    await userEvent.keyboard('{Escape}')

    expect(search).not.toHaveFocus()
  })

  it('marks the keyboard selection as a solid green row', async () => {
    renderPage()
    const row = await screen.findByRole('button', { name: /club-together/ })

    await userEvent.keyboard('j')

    expect(row).toHaveAttribute('aria-current', 'true')
    expect(row).toHaveClass('bg-term-green')
  })

  const TWO = { '/api/glossary?includeRetired=true': { entries: [glossaryEntry(), glossaryEntry({ slug: 'find', term: 'find' })], invalid: [] } }

  it('opens the green row on enter after a click and a j', async () => {
    renderPage(TWO)
    await userEvent.click(await screen.findByRole('button', { name: /club-together/ }))

    await userEvent.keyboard('j{Enter}')

    expect(screen.getByLabelText('term')).toHaveValue('find')
    expect(screen.getByRole('button', { name: /find/ })).toHaveAttribute('aria-current', 'true')
  })

  it('moves focus into the term field on a keyboard open, not on a click', async () => {
    renderPage(TWO)
    await userEvent.click(await screen.findByRole('button', { name: /find/ }))
    expect(screen.getByLabelText('term')).not.toHaveFocus()

    await userEvent.keyboard('k{Enter}')

    expect(screen.getByLabelText('term')).toHaveFocus()
  })

  it('clears the green row when a new entry is started', async () => {
    renderPage(TWO)
    const row = await screen.findByRole('button', { name: /find/ })
    await userEvent.click(row)

    await userEvent.click(screen.getByRole('button', { name: 'New entry' }))

    expect(row).not.toHaveAttribute('aria-current')
  })

  it('does not focus the term field again when the entry tab is shown again', async () => {
    renderPage(TWO)
    await screen.findByRole('button', { name: /find/ })
    await userEvent.keyboard('je')
    expect(screen.getByLabelText('term')).toHaveFocus()

    await userEvent.click(screen.getByRole('tab', { name: /proposals/ }))
    await userEvent.keyboard('{ArrowLeft}')

    expect(screen.getByLabelText('term')).not.toHaveFocus()
  })

  it('says what the search box searches', async () => {
    renderPage()
    expect(await screen.findByPlaceholderText('Search slug, term, alias, name')).toBeInTheDocument()
  })

  it('opens the learning tab with the last run and a Run now button', async () => {
    renderPage({ '/api/learn': { lessons: [], lastRun: null, watermark: 0, running: false, enabled: true } })
    await userEvent.click(await screen.findByRole('tab', { name: /learning/ }))
    expect(await screen.findByRole('button', { name: 'Run now' })).toBeEnabled()
    expect(screen.getByText('No run yet. The first run reads the whole ledger; start it with Run now.')).toBeInTheDocument()
  })
})
