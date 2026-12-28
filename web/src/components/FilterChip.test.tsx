import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { FilterChip, FilterChips } from './FilterChip'

interface ChipsProps {
  pressed: boolean
  label?: string
  count?: number
  onChange?: (on: string[]) => void
}

/** One chip in its row, as the board and the activity feed have them: the row holds the values that are on (here, the chip's or none). */
function Chips({ pressed, label = 'tool', count, onChange = () => undefined }: ChipsProps) {
  return (
    <FilterChips label="Filter by kind" on={new Set(pressed ? [label] : [])} onChange={onChange}>
      <FilterChip value={label} label={label} count={count} />
    </FilterChips>
  )
}

describe('FilterChip', () => {
  it('is a button that says whether it is pressed', () => {
    const { rerender } = render(<Chips pressed />)
    expect(screen.getByRole('button', { name: 'tool' })).toHaveAttribute('aria-pressed', 'true')

    rerender(<Chips pressed={false} />)

    expect(screen.getByRole('button', { name: 'tool' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('asks to be switched when it is clicked', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const { rerender } = render(<Chips pressed onChange={onChange} />)

    await user.click(screen.getByRole('button', { name: 'tool' }))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenLastCalledWith([])

    rerender(<Chips pressed={false} onChange={onChange} />)
    await user.click(screen.getByRole('button', { name: 'tool' }))

    expect(onChange).toHaveBeenCalledTimes(2)
    expect(onChange).toHaveBeenLastCalledWith(['tool'])
  })

  // The look follows the state the group sets (`data-state`, from the same value as `aria-pressed`).
  it('has the pressed look while it is on, and the plain off look while it is not', () => {
    const { rerender } = render(<Chips pressed />)
    const chip = screen.getByRole('button')
    expect(chip).toHaveAttribute('data-state', 'on')
    expect(chip).toHaveAttribute('aria-pressed', 'true')
    expect(chip).toHaveClass('text-term-fg', 'border-term-fg2')

    rerender(<Chips pressed={false} />)

    expect(chip).toHaveAttribute('data-state', 'off')
    expect(chip).toHaveAttribute('aria-pressed', 'false')
    expect(chip).toHaveClass('data-[state=off]:text-term-dim', 'data-[state=off]:border-term-line', 'data-[state=off]:bg-transparent')
  })

  it('says its label alone, or its label and the count after it', () => {
    const { rerender } = render(<Chips pressed />)
    expect(screen.getByRole('button').textContent).toBe('✓ tool')

    rerender(<Chips pressed label="waiting" count={3} />)

    expect(screen.getByRole('button').textContent).toBe('✓ waiting 3')
  })

  it('shows a check mark while it is on, hidden from a screen reader, and none while it is off', () => {
    const { rerender } = render(<Chips pressed />)
    const chip = screen.getByRole('button', { name: 'tool' })
    expect(chip.textContent).toBe('✓ tool')
    expect(chip.querySelector('[aria-hidden="true"]')?.textContent).toBe('✓ ')

    rerender(<Chips pressed={false} />)

    expect(screen.getByRole('button', { name: 'tool' }).textContent).toBe('tool')
  })

  it('has no outline style of its own at rest (the toggle keeps outline-none) and draws the blue outline on keyboard focus only', () => {
    render(<Chips pressed />)

    const chip = screen.getByRole('button')
    expect(chip).toHaveClass('outline-none')
    expect(chip).not.toHaveClass('outline-solid')
    expect(chip).toHaveClass('focus-visible:outline-2', 'focus-visible:outline-solid', 'focus-visible:outline-term-blue')
  })

  it('says a count of zero', () => {
    render(<Chips pressed label="stale" count={0} />)

    expect(screen.getByRole('button').textContent).toBe('✓ stale 0')
  })
})

describe('FilterChips', () => {
  it('is a group named for what it filters by', () => {
    render(<Chips pressed />)

    expect(screen.getByRole('group', { name: 'Filter by kind' })).toContainElement(screen.getByRole('button', { name: 'tool' }))
  })

  it('keeps every chip a stop of its own in the tab order, as the chips were before they were a group', async () => {
    const user = userEvent.setup()
    render(
      <FilterChips label="Filter by kind" on={new Set(['tool'])} onChange={() => undefined}>
        <FilterChip value="tool" label="tool" />
        <FilterChip value="prompt" label="prompt" />
      </FilterChips>,
    )

    await user.tab()
    expect(screen.getByRole('button', { name: 'tool' })).toHaveFocus()

    await user.tab()
    expect(screen.getByRole('button', { name: 'prompt' })).toHaveFocus()
  })
})
