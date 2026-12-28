import { createContext, type ReactNode, useContext } from 'react'
import { cn } from '../lib/utils'
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group'

const OnValues = createContext<ReadonlySet<string>>(new Set())

interface FilterChipsProps<T extends string> {
  /** What the chips filter by, as a screen reader says it: "Filter by kind". */
  label: string
  /** The values that are on. */
  on: ReadonlySet<T>
  /** The values that are on once a chip has been switched. */
  onChange: (on: T[]) => void
  children: ReactNode
}

/**
 * A row of filter chips, any number of them on at once (a toggle group). Every chip is a stop of its own in the tab order, as each was
 * before they were a group: the arrow keys do not move between them. That makes the row a group, not the toolbar Radix calls a
 * group of this type (a toolbar is one tab stop that the arrow keys move through).
 */
export function FilterChips<T extends string>({ label, on, onChange, children }: FilterChipsProps<T>) {
  return (
    <ToggleGroup
      type="multiple"
      role="group"
      aria-label={label}
      value={[...on]}
      onValueChange={(values) => onChange(values as T[])}
      rovingFocus={false}
      spacing={1.5}
      className="flex-wrap"
    >
      <OnValues.Provider value={on}>{children}</OnValues.Provider>
    </ToggleGroup>
  )
}

interface FilterChipProps {
  /** What the chip stands for among the values of its group. */
  value: string
  label: string
  /** How many things there are of what the chip stands for, written after the label (a count of zero is written too). */
  count?: number
}

/**
 * A chip of a `FilterChips` row, which switches one value of the filter on and off. On, it has a `✓ ` and a `--fg2` border; off, it
 * is dim. Whether it is on is the group's to say (its `on`); the look follows the `data-state` Radix sets from it, as `aria-pressed`
 * does, and the `data-[state=off]` classes outweigh the on ones.
 */
export function FilterChip({ value, label, count }: FilterChipProps) {
  const isOn = useContext(OnValues).has(value)
  return (
    <ToggleGroupItem
      value={value}
      variant="chip"
      size="sm"
      className={cn(
        'h-6 rounded-none px-2 text-xs duration-120',
        // the toggle's outline-none stays at rest; on focus only, a blue outline replaces its ring
        'focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-term-blue',
        'border-term-fg2 text-term-fg',
        'data-[state=off]:border-solid data-[state=off]:border-term-line data-[state=off]:bg-transparent data-[state=off]:text-term-dim',
        'data-[state=off]:hover:border-term-line-hi data-[state=off]:hover:text-term-fg2',
      )}
    >
      {isOn ? <span aria-hidden="true">✓ </span> : null}
      {label}
      {count === undefined ? null : (
        <>
          {' '}
          <span className="font-normal tabular-nums">{count}</span>
        </>
      )}
    </ToggleGroupItem>
  )
}
