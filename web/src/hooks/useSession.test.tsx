import type { SessionSummary } from '@taskmaster/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchSession } from '../api/client'
import { deferred, settle } from '../test/async'
import { latestStream, streams, stubEventSource } from '../test/fakes'
import { session } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { useSession } from './useSession'

// The client's fetch is mocked (what the hook asks the server for is the point); its `subscribe` is the real one, over the fake
// EventSource, so that frames reach the hook the way they do in the browser.
vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  fetchSession: vi.fn(),
}))

const base = session({ sessionId: 's1', name: 'storefront-server-e7', activity: 'Waiting for the next prompt', updatedAt: 1_000_000 })

function renderSession(id = 's1') {
  const client = testQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const rendered = renderHook((current: { id: string }) => useSession(current.id), { initialProps: { id }, wrapper })
  return { ...rendered, client }
}

function sendFrame(frame: SessionSummary) {
  act(() => latestStream().emit('session', frame))
}

function sendRemoved(sessionId: string) {
  act(() => latestStream().emit('removed', { sessionId }))
}

beforeEach(() => {
  stubEventSource()
  vi.mocked(fetchSession).mockReset()
  vi.mocked(fetchSession).mockImplementation(async (id) => ({ ...base, sessionId: id }))
})

describe('useSession', () => {
  describe('reading the session', () => {
    it('reads the session of the id, and has none until it arrives', async () => {
      const arriving = deferred<SessionSummary>()
      vi.mocked(fetchSession).mockImplementationOnce(() => arriving.promise)
      const { result } = renderSession()

      expect(result.current.session).toBeUndefined()
      expect(result.current.error).toBeNull()

      arriving.resolve(base)

      await waitFor(() => expect(result.current.session).toEqual(base))
      expect(fetchSession).toHaveBeenCalledWith('s1')
      expect(fetchSession).toHaveBeenCalledTimes(1)
    })

    it('says why when the session cannot be read, and has none', async () => {
      vi.mocked(fetchSession).mockRejectedValue(new Error('GET /api/sessions/s1 failed: 404'))
      const { result } = renderSession()

      await waitFor(() => expect(result.current.error?.message).toBe('GET /api/sessions/s1 failed: 404'))
      expect(result.current.session).toBeUndefined()
    })

    it('keeps the session, and says why, when it cannot be read again', async () => {
      const { result } = renderSession()
      await waitFor(() => expect(result.current.session).toEqual(base))
      vi.mocked(fetchSession).mockRejectedValue(new Error('GET /api/sessions/s1 failed: 500'))

      act(() => latestStream().open())
      act(() => latestStream().open()) // open again after a failure: it reads the session again

      await waitFor(() => expect(result.current.error?.message).toBe('GET /api/sessions/s1 failed: 500'))
      expect(result.current.session).toEqual(base)
    })
  })

  describe('frames', () => {
    it('takes a frame for its session in place of what it has, and none for another session', async () => {
      const { result } = renderSession()
      await waitFor(() => expect(result.current.session).toEqual(base))

      sendFrame({ ...base, sessionId: 'other', activity: 'Not this one', updatedAt: base.updatedAt + 5_000 })
      await settle()
      expect(result.current.session?.activity).toBe('Waiting for the next prompt')

      sendFrame({ ...base, state: 'working', activity: 'Running Bash: npm test', updatedAt: base.updatedAt + 1_000 })

      await waitFor(() => expect(result.current.session?.activity).toBe('Running Bash: npm test'))
      expect(result.current.session?.state).toBe('working')
    })

    it('keeps a frame that is newer than the answer that arrives after it, and takes an answer that is as new as the frame', async () => {
      const answering = deferred<SessionSummary>()
      vi.mocked(fetchSession).mockImplementationOnce(() => answering.promise)
      const { result } = renderSession()
      sendFrame({ ...base, activity: 'From the frame', updatedAt: base.updatedAt + 10_000 })
      await waitFor(() => expect(result.current.session?.activity).toBe('From the frame'))

      answering.resolve({ ...base, activity: 'From the answer, read before the frame', updatedAt: base.updatedAt })
      await settle()
      expect(result.current.session?.activity).toBe('From the frame')

      // `updatedAt` does not move for every change (a subagent's own progress leaves it), and a read after the stream was lost is the
      // fresher copy of the two when it says the same time
      vi.mocked(fetchSession).mockResolvedValue({ ...base, activity: 'From a read at the same time', updatedAt: base.updatedAt + 10_000 })
      act(() => latestStream().open())
      act(() => latestStream().open())

      await waitFor(() => expect(result.current.session?.activity).toBe('From a read at the same time'))
    })

    it('listens for session and removed frames, on one stream that closes with the hook', async () => {
      const { result, unmount } = renderSession()
      await waitFor(() => expect(result.current.session).toEqual(base))

      expect(streams).toHaveLength(1)
      expect(latestStream().listeningFor.toSorted()).toEqual(['ping', 'removed', 'session'])

      unmount()

      expect(latestStream().closed).toBe(true)
    })
  })

  describe('the stream opening again', () => {
    it('reads the session again, and counts it, each time after the first opening', async () => {
      const { result } = renderSession()
      await waitFor(() => expect(result.current.session).toEqual(base))
      const stream = latestStream()

      act(() => stream.open()) // the stream opening for the first time: what was read is current
      await settle()
      expect(fetchSession).toHaveBeenCalledTimes(1)
      expect(result.current.reconnects).toBe(0)

      act(() => stream.open()) // connected again after losing the connection: the frames of the gap are lost
      await waitFor(() => expect(fetchSession).toHaveBeenCalledTimes(2))
      expect(result.current.reconnects).toBe(1)

      act(() => stream.open())
      await waitFor(() => expect(fetchSession).toHaveBeenCalledTimes(3))
      expect(result.current.reconnects).toBe(2)
    })
  })

  describe('when the session is removed', () => {
    it('says so when the frame for its session comes, and keeps the session as it was', async () => {
      const { result } = renderSession()
      await waitFor(() => expect(result.current.session).toEqual(base))
      expect(result.current.removed).toBe(false)

      sendRemoved('s1')

      await waitFor(() => expect(result.current.removed).toBe(true))
      expect(result.current.session).toEqual(base)
    })

    it('ignores the removal of another session', async () => {
      const { result } = renderSession()
      await waitFor(() => expect(result.current.session).toEqual(base))

      sendRemoved('other')
      await settle()

      expect(result.current.removed).toBe(false)
    })

    it('takes no more frames of the session, and writes none to the cache: the session does not come back', async () => {
      const { result, client } = renderSession()
      await waitFor(() => expect(result.current.session).toEqual(base))
      sendRemoved('s1')
      await waitFor(() => expect(result.current.removed).toBe(true))

      sendFrame({ ...base, activity: 'A frame after the removal', updatedAt: base.updatedAt + 1_000 })
      await settle()

      expect(result.current.session).toEqual(base)
      expect(client.getQueryData<SessionSummary>(['session', 's1'])).toEqual(base)
      expect(result.current.removed).toBe(true)
    })

    it('reads nothing when the stream opens again, and does not count it', async () => {
      const { result } = renderSession()
      await waitFor(() => expect(result.current.session).toEqual(base))
      sendRemoved('s1')
      await waitFor(() => expect(result.current.removed).toBe(true))
      vi.mocked(fetchSession).mockRejectedValue(new Error('GET /api/sessions/s1 failed: 404')) // what the server says of it now
      const stream = latestStream()

      act(() => stream.open())
      act(() => stream.open())
      await settle()

      expect(fetchSession).toHaveBeenCalledTimes(1)
      expect(result.current.reconnects).toBe(0)
      expect(result.current.error).toBeNull()
    })
  })

  describe('when the session is removed and the window gets the focus back', () => {
    // TanStack Query reads a query that is stale again when the window is visible once more: not one that is switched off
    it('reads the session again while it is tracked, and not once it is removed', async () => {
      const { result } = renderSession()
      await waitFor(() => expect(result.current.session).toEqual(base))
      const showAgain = () => act(() => void window.dispatchEvent(new Event('visibilitychange')))

      showAgain()
      await waitFor(() => expect(fetchSession).toHaveBeenCalledTimes(2))
      sendRemoved('s1')
      await waitFor(() => expect(result.current.removed).toBe(true))
      vi.mocked(fetchSession).mockRejectedValue(new Error('GET /api/sessions/s1 failed: 404')) // what the server says of it now
      showAgain()
      await settle()

      expect(fetchSession).toHaveBeenCalledTimes(2)
      expect(result.current.error).toBeNull()
      expect(result.current.session).toEqual(base)
    })
  })

  describe('when it is given another id', () => {
    it('reads the other session, and has nothing of the first: not the session, not its removal, not its reconnects', async () => {
      const { result, rerender } = renderSession('s1')
      await waitFor(() => expect(result.current.session?.sessionId).toBe('s1'))
      act(() => latestStream().open())
      act(() => latestStream().open())
      sendRemoved('s1')
      await waitFor(() => expect(result.current.removed).toBe(true))
      const first = latestStream()

      rerender({ id: 's2' })

      // not the render in which the id changes either
      expect(result.current.session).toBeUndefined()
      expect(result.current.removed).toBe(false)
      expect(result.current.reconnects).toBe(0)
      await waitFor(() => expect(result.current.session?.sessionId).toBe('s2'))
      expect(fetchSession).toHaveBeenLastCalledWith('s2')
      expect(first.closed).toBe(true)
      expect(streams).toHaveLength(2)
    })

    it('takes the frames of the new session, and none of the one it left', async () => {
      const { result, rerender } = renderSession('s1')
      await waitFor(() => expect(result.current.session?.sessionId).toBe('s1'))
      rerender({ id: 's2' })
      await waitFor(() => expect(result.current.session?.sessionId).toBe('s2'))

      sendFrame({ ...base, sessionId: 's1', activity: 'The first session', updatedAt: base.updatedAt + 1_000 })
      sendFrame({ ...base, sessionId: 's2', activity: 'The second session', updatedAt: base.updatedAt + 1_000 })

      await waitFor(() => expect(result.current.session?.activity).toBe('The second session'))
    })
  })
})
