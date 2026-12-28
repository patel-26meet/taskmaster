import type { SessionSummary } from '@taskmaster/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { latestStream, streams, stubEventSource, stubFetch } from '../test/fakes'
import { NOW, session } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { useSessions } from './useSessions'

const inside = (sessionId: string, over: Partial<SessionSummary> = {}) => session({ sessionId, name: sessionId, ...over })
const outside = (sessionId: string) => inside(sessionId, { repo: '/Users/meet/elsewhere', cwd: '/Users/meet/elsewhere' })

function renderSessions(all: boolean, options: { strict?: boolean } = {}) {
  const client = testQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  // `reactStrictMode` puts <StrictMode> outside the wrapper, which is where it has to be: React mounts, unmounts and mounts again
  // only what is inside a StrictMode that was there from the start, and skips a subtree that starts outside it (a <StrictMode>
  // in the wrapper would leave the hook mounted once).
  const rendered = renderHook((props: { all: boolean }) => useSessions(props.all), {
    initialProps: { all },
    wrapper,
    reactStrictMode: options.strict,
  })
  return { ...rendered, client }
}

/** The sessions the hook holds, as "id state" so that a replaced session shows. */
function held(data: SessionSummary[] | undefined): string[] {
  return (data ?? []).map((s) => `${s.sessionId} ${s.state}`)
}

/** A promise and the function that settles it, for an answer a test wants to hold back. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open: () => void = () => undefined
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

beforeEach(() => {
  stubEventSource()
})

describe('useSessions', () => {
  it('loads the sessions inside the workspace', async () => {
    stubFetch({ '/api/sessions': [inside('s1'), inside('s2', { state: 'working' })] })

    const { result } = renderSessions(false)

    await waitFor(() => expect(held(result.current.data)).toEqual(['s1 idle', 's2 working']))
  })

  it('loads every session when all is true', async () => {
    const fetchStub = stubFetch({ '/api/sessions?all=true': [inside('s1'), outside('s2')] })

    const { result } = renderSessions(true)

    await waitFor(() => expect(held(result.current.data)).toEqual(['s1 idle', 's2 idle']))
    expect(fetchStub).toHaveBeenCalledWith('/api/sessions?all=true')
  })

  it('opens one event stream for the sessions and listens for session and removed frames only', async () => {
    stubFetch({ '/api/sessions': [inside('s1')] })

    const { result } = renderSessions(false)
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    expect(streams).toHaveLength(1)
    expect(streams[0].url).toBe('/api/events')
    expect(streams[0].listeningFor.toSorted()).toEqual(['ping', 'removed', 'session'])   // the ping tells that the stream is alive
  })

  it('leaves exactly one stream open after a StrictMode double mount', async () => {
    stubFetch({ '/api/sessions': [inside('s1')] })

    const { result } = renderSessions(false, { strict: true })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    // React mounted the hook, unmounted it and mounted it again: two streams were opened, and the first one was closed.
    expect(streams).toHaveLength(2)
    expect(streams.filter((stream) => !stream.closed)).toEqual([latestStream()])
  })

  describe('merging frames from the stream', () => {
    async function loaded(sessions: SessionSummary[], all = false) {
      stubFetch({ '/api/sessions': sessions, '/api/sessions?all=true': sessions })
      const rendered = renderSessions(all)
      await waitFor(() => expect(rendered.result.current.data).toHaveLength(sessions.length))
      return rendered
    }

    // Frames are merged in the order they arrive, so a frame that is let through after the one under test shows that the
    // one under test has been dealt with.

    it('replaces a session by its id when a session frame arrives for it', async () => {
      const { result } = await loaded([inside('s1'), inside('s2')])

      act(() => latestStream().emit('session', inside('s1', { state: 'working', activity: 'Running Bash: ls' })))

      await waitFor(() => expect(held(result.current.data)).toEqual(['s1 working', 's2 idle']))
      expect(result.current.data?.[0].activity).toBe('Running Bash: ls')
    })

    it('inserts a session it has not seen', async () => {
      const { result } = await loaded([inside('s1')])

      act(() => latestStream().emit('session', inside('s2', { state: 'waiting' })))

      await waitFor(() => expect(held(result.current.data).toSorted()).toEqual(['s1 idle', 's2 waiting']))
    })

    it('drops a session when a removed frame arrives for it', async () => {
      const { result } = await loaded([inside('s1'), inside('s2')])

      act(() => latestStream().emit('removed', { sessionId: 's1' }))

      await waitFor(() => expect(held(result.current.data)).toEqual(['s2 idle']))
    })

    it('leaves the sessions as they are when a removed frame names one it does not know', async () => {
      const { result } = await loaded([inside('s1'), inside('s2')])

      act(() => {
        latestStream().emit('removed', { sessionId: 'never-seen' })
        latestStream().emit('session', inside('s3'))
      })

      await waitFor(() => expect(held(result.current.data).toSorted()).toEqual(['s1 idle', 's2 idle', 's3 idle']))
    })

    it('ignores a session outside the workspace while only the workspace is shown', async () => {
      const { result } = await loaded([inside('s1')], false)

      act(() => {
        latestStream().emit('session', outside('far'))
        latestStream().emit('session', inside('s2'))
      })

      await waitFor(() => expect(held(result.current.data).toSorted()).toEqual(['s1 idle', 's2 idle']))
    })

    it('takes in a session outside the workspace when all sessions are shown', async () => {
      const { result } = await loaded([inside('s1')], true)

      act(() => latestStream().emit('session', outside('far')))

      await waitFor(() => expect(held(result.current.data).toSorted()).toEqual(['far idle', 's1 idle']))
    })

    it('counts the workspace root as inside the workspace', async () => {
      const { result } = await loaded([inside('s1')], false)

      act(() => latestStream().emit('session', inside('root', { repo: '.', cwd: '/Users/meet/workspace' })))

      await waitFor(() => expect(held(result.current.data).toSorted()).toEqual(['root idle', 's1 idle']))
    })

    it('does nothing with a frame that arrives before the first list has loaded', async () => {
      const slow = gate()
      stubFetch({ '/api/sessions': slow.opened.then(() => [inside('s1')]) })
      const { result, client } = renderSessions(false)

      act(() => latestStream().emit('session', inside('early')))

      expect(client.getQueryData(['sessions', false])).toBeUndefined()
      expect(result.current.isPending).toBe(true)

      slow.open()
      await waitFor(() => expect(held(result.current.data)).toEqual(['s1 idle']))
    })

    it('keeps the copy that a frame made newer when an older list arrives after it, and takes what is newer in the list', async () => {
      const routes: Record<string, unknown> = { '/api/sessions': [inside('s1', { updatedAt: NOW }), inside('s2', { updatedAt: NOW })] }
      stubFetch(routes)
      const { result, client } = renderSessions(false)
      await waitFor(() => expect(result.current.data).toHaveLength(2))

      // The next list is read before the frame happens and arrives after it: its copy of s1 is older than the frame's.
      const slow = gate()
      routes['/api/sessions'] = slow.opened.then(() => [
        inside('s1', { updatedAt: NOW, state: 'idle' }),
        inside('s2', { updatedAt: NOW + 10_000, state: 'working' }),
      ])
      void client.refetchQueries({ queryKey: ['sessions', false] })
      act(() => latestStream().emit('session', inside('s1', { updatedAt: NOW + 5_000, state: 'waiting' })))
      slow.open()

      await waitFor(() => expect(held(result.current.data)).toEqual(['s1 waiting', 's2 working']))
    })
  })

  describe('when all changes', () => {
    it('closes the stream it had, opens another, and loads the other list', async () => {
      const fetchStub = stubFetch({
        '/api/sessions': [inside('s1')],
        '/api/sessions?all=true': [inside('s1'), outside('far')],
      })
      const { result, rerender } = renderSessions(false)
      await waitFor(() => expect(result.current.data).toHaveLength(1))
      const first = latestStream()

      rerender({ all: true })

      await waitFor(() => expect(held(result.current.data).toSorted()).toEqual(['far idle', 's1 idle']))
      expect(fetchStub).toHaveBeenCalledWith('/api/sessions?all=true')
      expect(first.closed).toBe(true)
      expect(streams).toHaveLength(2)
      expect(latestStream().closed).toBe(false)
    })

    it('keeps showing the list it had until the other one has loaded', async () => {
      const slow = gate()
      stubFetch({
        '/api/sessions': [inside('s1')],
        '/api/sessions?all=true': slow.opened.then(() => [inside('s1'), outside('far')]),
      })
      const { result, rerender } = renderSessions(false)
      await waitFor(() => expect(result.current.data).toHaveLength(1))

      rerender({ all: true })

      expect(held(result.current.data)).toEqual(['s1 idle'])
      expect(result.current.isPlaceholderData).toBe(true)

      slow.open()
      await waitFor(() => expect(result.current.data).toHaveLength(2))
      expect(result.current.isPlaceholderData).toBe(false)
    })
  })

  it('closes the stream when the component goes away', async () => {
    stubFetch({ '/api/sessions': [inside('s1')] })
    const { result, unmount } = renderSessions(false)
    await waitFor(() => expect(result.current.data).toHaveLength(1))
    const stream = latestStream()

    unmount()

    expect(stream.closed).toBe(true)
  })

  describe('with a clock that stands still until the test moves it', () => {
    beforeEach(() => {
      // Only the timers: TanStack Query and the hook use these, and the response bodies of the fetch stub use nothing else.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    })

    /** Moves the clock and lets everything that is due, and everything it sets going, run. */
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })

    function renderLoaded() {
      const fetchStub = stubFetch({ '/api/sessions': [inside('s1')] })
      return { fetchStub, ...renderSessions(false) }
    }

    it('refetches the list every 10 s even while frames keep arriving every 5 s', async () => {
      const { fetchStub } = renderLoaded()
      await advance(0)
      const requests: number[] = [fetchStub.mock.calls.length]

      for (let second = 5; second <= 30; second += 5) {
        await advance(5_000)
        requests.push(fetchStub.mock.calls.length)
        act(() => latestStream().emit('session', inside('s1', { activity: `frame at ${String(second)} s` })))
      }

      // The first load at 0 s, then a refetch at 10, 20 and 30 s.
      expect(requests).toEqual([1, 1, 2, 2, 3, 3, 4])
    })

    it('lets a refetch that is still on its way finish when the next tick comes', async () => {
      const routes: Record<string, unknown> = { '/api/sessions': [inside('s1')] }
      const fetchStub = stubFetch(routes)
      const { result } = renderSessions(false)
      await advance(0)

      // From now on the API takes 12 s to answer each request, and by then it has a second session.
      routes['/api/sessions'] = () => new Promise((resolve) => setTimeout(() => resolve([inside('s1'), inside('s2')]), 12_000))
      await advance(10_000) // the first tick starts a refetch, due at 22 s
      await advance(10_000) // the second tick, at 20 s, must leave it alone and not start it again
      expect(fetchStub).toHaveBeenCalledTimes(2)

      await advance(3_000)

      expect(held(result.current.data)).toEqual(['s1 idle', 's2 idle'])
      expect(fetchStub).toHaveBeenCalledTimes(2)
    })

    it('stops refetching when the component goes away', async () => {
      const { fetchStub, unmount } = renderLoaded()
      await advance(10_000)
      expect(fetchStub).toHaveBeenCalledTimes(2)

      unmount()
      await advance(60_000)

      expect(fetchStub).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('does not fetch again when the stream first opens', async () => {
      const { fetchStub } = renderLoaded()
      await advance(0)

      latestStream().open()
      await advance(0)

      expect(fetchStub).toHaveBeenCalledTimes(1)
    })

    it('fetches the list again when the stream opens after a failure, to make up for the frames it missed', async () => {
      const routes: Record<string, unknown> = { '/api/sessions': [inside('s1')] }
      const fetchStub = stubFetch(routes)
      const { result } = renderSessions(false)
      await advance(0)
      latestStream().open()

      routes['/api/sessions'] = [inside('s1'), inside('s2')] // it appeared while the stream was down
      latestStream().fail()
      await advance(1_000)
      expect(streams).toHaveLength(2)
      expect(fetchStub).toHaveBeenCalledTimes(1)
      latestStream().open()
      await advance(0)

      expect(fetchStub).toHaveBeenCalledTimes(2)
      expect(held(result.current.data)).toEqual(['s1 idle', 's2 idle'])
    })
  })
})
