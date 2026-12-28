import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { NOW, kbNote } from '../../test/fixtures'
import type { KbScore } from '@taskmaster/shared'
import { NoteFeed, sortNotes } from './NoteFeed'

const DAY = 86_400_000
const stale = kbNote({ id: 'old', title: 'Old note', lastConfirmedAt: NOW - 61 * DAY })
const fresh = kbNote({ id: 'new', title: 'Fresh note', lastConfirmedAt: NOW - DAY })

const score = (over: Partial<KbScore>): KbScore => ({ id: 'new', shown: 0, opened: 0, confirmed: 0, lastOpenedAt: null, flags: [], ...over })

function feed(rows: { note: ReturnType<typeof kbNote>; score?: number }[], onOpen = vi.fn(), scores: KbScore[] = []) {
  render(<NoteFeed rows={rows} scores={new Map(scores.map((item) => [item.id, item]))} now={NOW} selectedId={null} onOpen={onOpen} />)
  return onOpen
}

describe('NoteFeed', () => {
  it('shows the counts and the flags of each note, and no stale flag', () => {
    feed([{ note: stale }, { note: fresh }], vi.fn(), [score({ id: 'old', shown: 58, opened: 1, confirmed: 0, flags: ['noise'] }), score({ id: 'new', shown: 22, opened: 9, confirmed: 2, flags: ['used'] })])
    const [, oldRow, freshRow] = screen.getAllByRole('row')
    expect(within(oldRow).getByText('shown 58 · opened 1 · confirmed 0')).toBeInTheDocument()
    expect(within(oldRow).getByText('noise')).toBeInTheDocument()
    expect(within(freshRow).getByText('shown 22 · opened 9 · confirmed 2')).toBeInTheDocument()
    expect(within(freshRow).getByText('used')).toBeInTheDocument()
    expect(screen.queryByText('stale')).not.toBeInTheDocument()
  })

  it('flags a fact with no why, and one with a blank why', () => {
    feed([{ note: kbNote({ id: 'a', kind: 'fact', why: null }) }, { note: kbNote({ id: 'b', why: '  ' }) }, { note: fresh }])
    expect(screen.getAllByText('no why')).toHaveLength(2)
  })

  it('shows the repo, the creator and the relative time of a row', () => {
    feed([{ note: fresh }])
    const row = screen.getAllByRole('row')[1]
    expect(within(row).getByText('Backend/pipelines · general-purpose · claude-opus-4-7')).toBeInTheDocument()
    expect(within(row).getByText('1 d ago')).toBeInTheDocument()
  })

  it('shows scores for search hits only', () => {
    feed([{ note: fresh, score: 3.5 }])
    expect(screen.getByRole('columnheader', { name: 'Score' })).toBeInTheDocument()
    expect(screen.getByText('3.50')).toBeInTheDocument()
  })

  it('writes the kind as a coloured word', () => {
    feed([
      { note: kbNote({ id: 'g', kind: 'gotcha' }) },
      { note: kbNote({ id: 'f', kind: 'fact' }) },
      { note: kbNote({ id: 'd', kind: 'decision' }) },
      { note: kbNote({ id: 't', kind: 'temp' }) },
    ])
    expect(screen.getByText('gotcha')).toHaveClass('text-term-amber')
    expect(screen.getByText('fact')).toHaveClass('text-term-blue')
    expect(screen.getByText('decision')).toHaveClass('text-term-green')
    expect(screen.getByText('temp')).toHaveClass('text-term-dim')
  })

  it('leaves no row without the global keyboard focus outline', () => {
    feed([{ note: fresh }])
    expect(screen.getAllByRole('row')[1].className).not.toContain('outline-none')
  })

  it('draws the row outline inside the row, and lets a repo wrap after each slash', () => {
    feed([{ note: fresh }])
    const row = screen.getAllByRole('row')[1]
    expect(row).toHaveClass('focus-visible:-outline-offset-2')
    expect(row.querySelector('wbr')).not.toBeNull()
    expect(row.querySelector('wbr')?.parentElement?.textContent).toBe('Backend/pipelines')
  })

  it('lets a header wrap so that none runs into the next', () => {
    feed([{ note: fresh }])
    expect(screen.getByRole('columnheader', { name: 'Last confirmed' })).toHaveClass('whitespace-normal')
  })

  it('opens a note on click', async () => {
    const onOpen = feed([{ note: fresh }])
    await userEvent.click(screen.getByText('Fresh note'))
    expect(onOpen).toHaveBeenCalledWith('new')
  })
})

describe('sortNotes', () => {
  it('puts the longest unconfirmed first by last confirmed, the newest created first by newest', () => {
    const notes = [fresh, stale]
    expect(sortNotes(notes, 'confirmed').map((note) => note.id)).toEqual(['old', 'new'])
    const newer = kbNote({ id: 'newer', createdAt: NOW })
    expect(sortNotes([stale, newer], 'newest').map((note) => note.id)).toEqual(['newer', 'old'])
  })
})
