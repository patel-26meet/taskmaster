import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { moveLine, SplitGrid } from './SplitGrid'

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0)

describe('moveLine', () => {
  it('moves one line and keeps the total', () => {
    const next = moveLine([0.5, 0.5], 0, 0.7)
    expect(next[0]).toBeCloseTo(0.7)
    expect(sum(next)).toBeCloseTo(1)
  })

  it('never makes a track thinner than the minimum', () => {
    expect(moveLine([0.5, 0.5], 0, 0.01)[0]).toBeCloseTo(0.15)
    expect(moveLine([0.5, 0.5], 0, 0.99)[1]).toBeCloseTo(0.15)
  })

  it('moves only the two tracks beside the line', () => {
    const next = moveLine([0.3, 0.3, 0.4], 1, 0.8)
    expect(next[0]).toBeCloseTo(0.3)
    expect(next[1]).toBeCloseTo(0.5)
    expect(next[2]).toBeCloseTo(0.2)
  })
})

describe('SplitGrid', () => {
  beforeEach(() => localStorage.clear())

  it('has one line each way and one crossing for four tiles', () => {
    render(<SplitGrid cols={2}>{[1, 2, 3, 4].map((n) => <div key={n}>tile {n}</div>)}</SplitGrid>)
    expect(screen.getAllByRole('separator')).toHaveLength(3)
  })

  it('has no line for one tile', () => {
    render(<SplitGrid cols={1}>{[<div key="1">tile</div>]}</SplitGrid>)
    expect(screen.queryByRole('separator')).not.toBeInTheDocument()
  })

  it('uses the saved sizes, and a double click on a line makes that way equal again', async () => {
    localStorage.setItem('taskmaster.terminals.split', JSON.stringify({ '2x2': { cols: [0.7, 0.3], rows: [0.6, 0.4] } }))
    const { container } = render(<SplitGrid cols={2}>{[1, 2, 3, 4].map((n) => <div key={n}>tile {n}</div>)}</SplitGrid>)
    const grid = container.querySelector('.grid') as HTMLElement
    expect(grid.style.gridTemplateColumns).toBe('minmax(0, 0.7fr) minmax(0, 0.3fr)')
    await userEvent.dblClick(screen.getByRole('separator', { name: 'resize columns 1 and 2' }))
    expect(grid.style.gridTemplateColumns).toBe('minmax(0, 0.5fr) minmax(0, 0.5fr)')
    expect(grid.style.gridTemplateRows).toBe('minmax(0, 0.6fr) minmax(0, 0.4fr)')
    expect(JSON.parse(localStorage.getItem('taskmaster.terminals.split')!)['2x2'].cols).toEqual([0.5, 0.5])
  })
})
