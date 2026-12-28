import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { stubEventSource, stubFetch } from '../../test/fakes'
import { glossaryEntry, glossarySelection, session } from '../../test/fixtures'
import { testQueryClient } from '../../test/queryClient'
import { Selections } from './Selections'

const entries = ['club-together', 'replica', 'stage', 'queue'].map((slug) => glossaryEntry({ slug, term: slug }))

function renderSelections(rows = [glossarySelection()], routes: Record<string, unknown> = {}) {
  const fetchStub = stubFetch({
    '/api/glossary/selections?limit=100': rows,
    '/api/sessions?all=true': [session({ sessionId: 's1', name: 'storefront-server-e7' })],
    ...routes,
  })
  render(
    <QueryClientProvider client={testQueryClient()}>
      <Selections entries={entries} />
    </QueryClientProvider>,
  )
  return fetchStub
}

beforeEach(() => {
  stubEventSource()
})

describe('Selections', () => {
  it('shows the row: session name, repo, source, picked, ms and tokens', async () => {
    renderSelections()

    const row = (await screen.findByText('storefront-server-e7')).closest('li') as HTMLElement
    expect(row).toBeInTheDocument()
    expect(within(row).getByText('Backend/storefront-server')).toBeInTheDocument()
    expect(within(row).getByText('jev')).toBeInTheDocument()
    expect(within(row).getByText('club-together')).toBeInTheDocument()
    expect(within(row).getByText('412 ms')).toBeInTheDocument()
    expect(within(row).getByText('1,830 tokens')).toBeInTheDocument()
  })

  it('falls back to the short session id when the session is not listed', async () => {
    renderSelections([glossarySelection({ sessionId: '0123456789abcdef' })], { '/api/sessions?all=true': [] })

    expect(await screen.findByText('01234567')).toBeInTheDocument()
  })

  it('shows near misses from 0.25 up to, not including, 0.4, and none of the picked', async () => {
    renderSelections()

    const near = within(await screen.findByLabelText('Near misses'))
    expect(near.getByText('replica')).toBeInTheDocument()
    expect(near.getByText('0.30')).toBeInTheDocument()
    expect(near.queryByText('stage')).not.toBeInTheDocument()
    expect(near.queryByText('queue')).not.toBeInTheDocument()
    expect(near.queryByText('club-together')).not.toBeInTheDocument()
  })

  it('reads the band from the selection, not from a constant', async () => {
    renderSelections([glossarySelection({ threshold: 0.5, nearMiss: 0.35 })])

    const near = within(await screen.findByLabelText('Near misses'))
    expect(near.getByText('queue')).toBeInTheDocument()
    expect(near.queryByText('replica')).not.toBeInTheDocument()
  })

  it('says so on a row whose terms the session never got', async () => {
    renderSelections([glossarySelection({ delivered: false }), glossarySelection({ id: 'sel2' })])

    await screen.findAllByText('club-together')
    expect(screen.getAllByText('not delivered')).toHaveLength(1)
  })

  it('posts the term picked for should have had, and shows it on the row', async () => {
    let rows = [glossarySelection()]
    const fetchStub = renderSelections(rows, { '/api/glossary/selections?limit=100': () => rows, '/api/glossary/selections/sel1/missed': null })
    await userEvent.click(await screen.findByRole('button', { name: 'Should have had…' }))
    await userEvent.type(screen.getByLabelText('Search terms'), 'sta')
    expect(screen.queryByRole('button', { name: 'club-together' })).not.toBeInTheDocument()
    rows = [glossarySelection({ missed: ['stage'] })]
    await userEvent.click(screen.getByRole('button', { name: 'stage' }))

    expect(fetchStub).toHaveBeenCalledWith('/api/glossary/selections/sel1/missed', expect.objectContaining({ method: 'POST', body: JSON.stringify({ slug: 'stage' }) }))
    expect(await screen.findByLabelText('Missed')).toHaveTextContent('stage')
  })

  it('does not offer a term already picked', async () => {
    renderSelections()
    await userEvent.click(await screen.findByRole('button', { name: 'Should have had…' }))

    expect(screen.queryByRole('button', { name: 'club-together' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'replica' })).toBeInTheDocument()
  })
})
