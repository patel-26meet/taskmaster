import { useEffect, useRef, useState } from 'react'

export interface ListSelection {
  /** The key of the selected item; null when none is. */
  selected: string | null
  select(key: string | null): void
  /** Moves down one, clamped at the last; from no selection it takes the first. */
  next(): void
  /** Moves up one, clamped at the first; from no selection it takes the first. */
  prev(): void
}

/** A selection that follows its item by key: it survives a reorder, and when its item leaves it moves to the item that took its place. */
export function useListSelection<T>(items: readonly T[], keyOf: (item: T) => string): ListSelection {
  const [key, setKey] = useState<string | null>(null)
  const lastIndex = useRef(0)

  const index = key === null ? -1 : items.findIndex((item) => keyOf(item) === key)
  let selected: string | null = null
  if (key !== null && items.length > 0) {
    selected = index >= 0 ? key : keyOf(items[Math.min(lastIndex.current, items.length - 1)])
  }

  useEffect(() => {
    if (index >= 0) lastIndex.current = index
    if (selected !== key) setKey(selected)
  }, [index, selected, key])

  const move = (step: 1 | -1) => {
    if (items.length === 0) return
    const at = selected === null ? -1 : items.findIndex((item) => keyOf(item) === selected)
    const to = at < 0 ? 0 : Math.min(Math.max(at + step, 0), items.length - 1)
    setKey(keyOf(items[to]))
  }

  return { selected, select: setKey, next: () => move(1), prev: () => move(-1) }
}
