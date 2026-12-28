import { act } from '@testing-library/react'

/** A promise and the way to settle it, for an answer a test holds back. */
export function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (reason: Error) => void = () => {}
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

/**
 * Lets what was just started get where it goes (a timer of 0 ms, TanStack Query handing a change to the page, an answer that is
 * ready), inside act(), for a test that shows that something did not happen.
 */
export async function settle() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
}

/** Waits this long (inside act()), for what needs frames: a list that scrolls to its end takes a few before it has come to rest. */
export async function wait(ms: number) {
  await act(() => new Promise((resolve) => setTimeout(resolve, ms)))
}
