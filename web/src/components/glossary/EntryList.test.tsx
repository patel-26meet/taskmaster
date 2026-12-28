import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { glossaryEntry } from '../../test/fixtures'
import { EntryList } from './EntryList'

const entries = [
  glossaryEntry(),
  glossaryEntry({ slug: 'lane', term: 'lane', aliases: [], names: [{ repo: 'Backend/pipelines', name: 'track' }] }),
  glossaryEntry({ slug: 'never-guess-paths', term: 'Never guess paths', kind: 'rule', aliases: [], scope: ['*'] }),
  glossaryEntry({ slug: 'old-term', term: 'old term', aliases: [], status: 'retired' }),
]

function renderList(over: Partial<Parameters<typeof EntryList>[0]> = {}) {
  const props = { entries, invalid: [], selectedSlug: null, onSelect: vi.fn(), onNew: vi.fn(), ...over }
  render(<EntryList {...props} />)
  return props
}

const shown = () => within(screen.getByRole('list')).getAllByRole('button').map((button) => button.querySelector('span.font-mono')?.textContent)

describe('EntryList', () => {
  it('lists the active entries and hides the retired ones', () => {
    renderList()
    expect(shown()).toEqual(['club-together', 'lane', 'never-guess-paths'])
  })

  it('shows the retired entries behind the toggle', async () => {
    renderList()
    await userEvent.click(screen.getByRole('button', { name: 'Show retired (1)' }))
    expect(shown()).toContain('old-term')
  })

  it('filters by slug, term, alias and name', async () => {
    renderList()
    const search = screen.getByRole('searchbox', { name: 'Search entries' })

    await userEvent.type(search, 'clubbing')
    expect(shown()).toEqual(['club-together'])

    await userEvent.clear(search)
    await userEvent.type(search, 'track')
    expect(shown()).toEqual(['lane'])

    await userEvent.clear(search)
    await userEvent.type(search, 'guess')
    expect(shown()).toEqual(['never-guess-paths'])
  })

  it('filters by kind with the chips', async () => {
    renderList()
    await userEvent.click(screen.getByRole('button', { name: /^term/ }))
    expect(shown()).toEqual(['never-guess-paths'])
  })

  it('draws the kind chips in the plain pressed colours, with no kind tone', () => {
    renderList()
    expect(screen.getByRole('button', { name: /^term/ }).className).not.toMatch(/state-working|state-waiting/)
    expect(screen.getByRole('button', { name: /^rule/ }).className).not.toMatch(/state-working|state-waiting/)
  })

  it('selects an entry and asks for a new one', async () => {
    const props = renderList()
    await userEvent.click(screen.getByRole('button', { name: /lane/ }))
    await userEvent.click(screen.getByRole('button', { name: 'New entry' }))
    expect(props.onSelect).toHaveBeenCalledWith('lane')
    expect(props.onNew).toHaveBeenCalled()
  })

  it('lists the invalid files at the end with their error', () => {
    renderList({ invalid: [{ file: 'bad.json', error: 'missing term' }] })
    expect(screen.getByText('bad.json')).toBeInTheDocument()
    expect(screen.getByText(/missing term/)).toHaveClass('text-destructive')
  })

  it('says so when there are no entries', () => {
    renderList({ entries: [] })
    expect(screen.getByText('no entries yet')).toBeInTheDocument()
  })

  it('says no entry matches for a search with no hit', async () => {
    renderList()
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search entries' }), 'zzz')
    expect(screen.getByText('no entry matches')).toBeInTheDocument()
  })
})
