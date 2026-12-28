import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { NOW } from '../test/fixtures'
import { useNow } from './useNow'

describe('useNow', () => {
  it('gives the time, and the time again after each interval', () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const { result } = renderHook(() => useNow(5_000))
    expect(result.current).toBe(NOW)

    act(() => {
      vi.advanceTimersByTime(5_000)
    })
    expect(result.current).toBe(NOW + 5_000)

    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    expect(result.current).toBe(NOW + 15_000)
  })

  it('stops its timer when the component goes away', () => {
    vi.useFakeTimers()
    const { unmount } = renderHook(() => useNow(5_000))
    expect(vi.getTimerCount()).toBe(1)

    unmount()

    expect(vi.getTimerCount()).toBe(0)
  })
})
