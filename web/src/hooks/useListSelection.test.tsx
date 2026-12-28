import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useListSelection } from './useListSelection'

const keyOf = (item: { id: string }) => item.id
const list = (...ids: string[]) => ids.map((id) => ({ id }))

describe('useListSelection', () => {
  it('starts with nothing selected and selects the first item on next', () => {
    const { result } = renderHook(() => useListSelection(list('a', 'b', 'c'), keyOf))
    expect(result.current.selected).toBeNull()
    act(() => result.current.next())
    expect(result.current.selected).toBe('a')
  })

  it('moves down and up, and clamps at both ends', () => {
    const { result } = renderHook(() => useListSelection(list('a', 'b', 'c'), keyOf))
    act(() => result.current.select('b'))
    act(() => result.current.next())
    act(() => result.current.next())
    expect(result.current.selected).toBe('c')
    act(() => result.current.prev())
    act(() => result.current.prev())
    act(() => result.current.prev())
    expect(result.current.selected).toBe('a')
  })

  it('keeps the selection on the same key when items reorder', () => {
    const { result, rerender } = renderHook(({ items }) => useListSelection(items, keyOf), {
      initialProps: { items: list('a', 'b', 'c') },
    })
    act(() => result.current.select('b'))
    rerender({ items: list('c', 'b', 'a') })
    expect(result.current.selected).toBe('b')
    act(() => result.current.next())
    expect(result.current.selected).toBe('a')
  })

  it('falls to the neighbour when the selected item leaves, and to the last at the end', () => {
    const { result, rerender } = renderHook(({ items }) => useListSelection(items, keyOf), {
      initialProps: { items: list('a', 'b', 'c') },
    })
    act(() => result.current.select('b'))
    rerender({ items: list('a', 'c') })
    expect(result.current.selected).toBe('c')
    rerender({ items: list('a') })
    expect(result.current.selected).toBe('a')
  })

  it('selects nothing when the list empties, and select(null) clears', () => {
    const { result, rerender } = renderHook(({ items }) => useListSelection(items, keyOf), {
      initialProps: { items: list('a') },
    })
    act(() => result.current.select('a'))
    act(() => result.current.select(null))
    expect(result.current.selected).toBeNull()
    act(() => result.current.select('a'))
    rerender({ items: [] })
    expect(result.current.selected).toBeNull()
  })
})
