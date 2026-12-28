import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

// Component tests run inside act(). With `globals: false` Testing Library cannot switch this on by itself, and without it React
// stays silent about an update that was not wrapped in act().
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

// jsdom has no ResizeObserver, which the Radix primitives measure with (a tooltip's arrow, a scroll area's bars). Nothing is resized in
// a test, so an observer that never calls back is what a browser would do here.
class NoResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (!('ResizeObserver' in globalThis)) Object.assign(globalThis, { ResizeObserver: NoResizeObserver })

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
