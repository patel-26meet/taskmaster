import type { ActivityEvent } from '@taskmaster/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it } from 'vitest'
import { deferred, settle } from '../test/async'
import { latestStream, streams, stubEventSource, stubFetch } from '../test/fakes'
import { activityEvent, NOW } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { type ActivityKind, eventKey, type FeedFilter, useActivity, withEvent } from './useActivity'

const FEED = '/api/activity?limit=200'

const ALL_KINDS: ActivityKind[] = [
  'prompt',
  'tool',
  'permission',
  'subagent.start',
  'subagent.stop',
  'stop',
  'notification',
  'session.start',
  'session.end',
  'glossary',
  'kb',
  'notify',
]
const everything: FeedFilter = { repo: null, kinds: new Set(ALL_KINDS) }
const only = (repo: string | null, ...kinds: ActivityKind[]): FeedFilter => ({ repo, kinds: new Set(kinds.length === 0 ? ALL_KINDS : kinds) })

/** An event of the feed that happened `secondsAgo` before the tests' "now": a larger number is an older event. */
const event = (id: string, secondsAgo: number, over: Partial<ActivityEvent> = {}) =>
  activityEvent({ id, at: NOW - secondsAgo * 1000, summary: `event ${id}`, ...over })

const ids = (events: ActivityEvent[] | undefined) => (events ?? []).map((one) => one.id)

function renderFeed(filter: FeedFilter = everything, options: { strict?: boolean } = {}) {
  const client = testQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  // `reactStrictMode` puts <StrictMode> outside the wrapper, where React double-mounts what is inside it.
  const rendered = renderHook((props: FeedFilter) => useActivity(props), { initialProps: filter, wrapper, reactStrictMode: options.strict })
  return { ...rendered, client }
}

/** Renders the feed with this list as the server's answer (to `url`, the read the filter makes), and waits until it is there. */
async function loaded(list: ActivityEvent[], filter: FeedFilter = everything, url = FEED) {
  const routes: Record<string, unknown> = { [url]: list }
  const fetchStub = stubFetch(routes)
  const rendered = renderFeed(filter)
  await waitFor(() => expect(rendered.result.current.events).toBeDefined())
  return { ...rendered, routes, fetchStub }
}

/** A list the server could have given: `count` events, the newest 100 s ago and each one 1 s older than the one before. */
const listOf = (count: number) => Array.from({ length: count }, (_, index) => event(`old-${index}`, 100 + index))

beforeEach(() => {
  stubEventSource()
})

describe('useActivity', () => {
  describe('reading the list', () => {
    it('reads the newest 200 events, and has none until they are there', async () => {
      const fetchStub = stubFetch({ [FEED]: [event('c', 10), event('b', 20), event('a', 30)] })

      const { result } = renderFeed()
      expect(result.current.events).toBeUndefined()

      await waitFor(() => expect(ids(result.current.events)).toEqual(['c', 'b', 'a']))
      expect(fetchStub).toHaveBeenCalledWith(FEED)
    })

    it('keeps the order the server gives', async () => {
      const { result } = await loaded([event('newer', 10), event('older', 20)])

      expect(ids(result.current.events)).toEqual(['newer', 'older'])
    })

    it('asks the server for the repo, and filters by it as well', async () => {
      const fetchStub = stubFetch({
        '/api/activity?limit=200&repo=Backend/pipelines': [event('b', 20, { repo: 'Backend/pipelines' }), event('x', 25, { repo: 'Frontend/storefront-web' })],
      })

      const { result } = renderFeed(only('Backend/pipelines'))

      await waitFor(() => expect(ids(result.current.events)).toEqual(['b']))
      expect(fetchStub).toHaveBeenCalledWith('/api/activity?limit=200&repo=Backend%2Fpipelines')
    })

    it('asks the server for the kind when one kind is wanted', async () => {
      const fetchStub = stubFetch({ [`${FEED}&kind=prompt`]: [event('p', 20, { kind: 'prompt' })] })

      const { result } = renderFeed(only(null, 'prompt'))

      await waitFor(() => expect(ids(result.current.events)).toEqual(['p']))
      expect(fetchStub).toHaveBeenCalledWith('/api/activity?limit=200&kind=prompt')
    })

    it('asks for the repo and the kind together', async () => {
      const fetchStub = stubFetch({ [`${FEED}&repo=Backend/pipelines&kind=tool`]: [event('t', 20, { repo: 'Backend/pipelines', kind: 'tool' })] })

      const { result } = renderFeed(only('Backend/pipelines', 'tool'))

      await waitFor(() => expect(ids(result.current.events)).toEqual(['t']))
      expect(fetchStub).toHaveBeenCalledWith('/api/activity?limit=200&repo=Backend%2Fpipelines&kind=tool')
    })

    it('filters by several kinds itself, since the server takes one: it asks for no kind', async () => {
      const fetchStub = stubFetch({ [FEED]: [event('p', 10, { kind: 'prompt' }), event('t', 20, { kind: 'tool' }), event('s', 30, { kind: 'stop' })] })

      const { result } = renderFeed(only(null, 'prompt', 'stop'))

      await waitFor(() => expect(ids(result.current.events)).toEqual(['p', 's']))
      expect(fetchStub).toHaveBeenCalledWith(FEED)
    })

    it('shows nothing when no kind is wanted', async () => {
      stubFetch({ [FEED]: [event('p', 10)] })

      const { result } = renderFeed({ repo: null, kinds: new Set() })

      await waitFor(() => expect(result.current.events).toEqual([]))
    })

    it('reports a read that fails, and has no events', async () => {
      stubFetch({})

      const { result } = renderFeed()

      await waitFor(() => expect(result.current.error).not.toBeNull())
      expect(result.current.error?.message).toContain('404')
      expect(result.current.events).toBeUndefined()
    })
  })

  describe('events from the stream', () => {
    it('puts an event at the top', async () => {
      const { result } = await loaded([event('c', 10), event('b', 20)])

      act(() => latestStream().emit('activity', event('new', 1)))

      expect(ids(result.current.events)).toEqual(['new', 'c', 'b'])
    })

    it('puts an event that is older than the top where its time says, and above the events it ties with', async () => {
      const { result } = await loaded([event('c', 10), event('b', 20), event('a', 30)])

      act(() => latestStream().emit('activity', event('between', 15)))
      expect(ids(result.current.events)).toEqual(['c', 'between', 'b', 'a'])

      // The server gives events of one time in the order the ledger has them, the last written first: a new one is that.
      act(() => latestStream().emit('activity', event('tied', 20)))
      expect(ids(result.current.events)).toEqual(['c', 'between', 'tied', 'b', 'a'])

      act(() => latestStream().emit('activity', event('oldest', 40)))
      expect(ids(result.current.events)).toEqual(['c', 'between', 'tied', 'b', 'a', 'oldest'])
    })

    it('puts the last of two events of one time first, as the server lists them', async () => {
      const { result } = await loaded([])

      act(() => {
        latestStream().emit('activity', event('first', 10))
        latestStream().emit('activity', event('second', 10))
      })

      expect(ids(result.current.events)).toEqual(['second', 'first'])
    })

    it('puts an event of the stream above the events of the list that are of its own time', async () => {
      const { result } = await loaded([event('listed', 10), event('older', 20)])

      act(() => latestStream().emit('activity', event('streamed', 10)))

      expect(ids(result.current.events)).toEqual(['streamed', 'listed', 'older'])
    })

    it('shows an event once when the stream sends one the list already has, whichever came first', async () => {
      const { result } = await loaded([event('c', 10), event('b', 20)])

      act(() => {
        latestStream().emit('activity', event('b', 20))
        latestStream().emit('activity', event('new', 1))
        latestStream().emit('activity', event('new', 1))
      })

      expect(ids(result.current.events)).toEqual(['new', 'c', 'b'])
    })

    it('counts events of one ledger row as one, and an event that has no ledger row by its id', async () => {
      const { result } = await loaded([event('c', 10, { ledgerId: 'row-c' }), event('old', 20, { ledgerId: null })])

      act(() => {
        latestStream().emit('activity', event('c-again', 10, { ledgerId: 'row-c' }))
        latestStream().emit('activity', event('old', 20, { ledgerId: null }))
        latestStream().emit('activity', event('other', 5, { ledgerId: null }))
      })

      // Which copy of an event the page holds does not matter: there is one of each.
      expect(result.current.events?.map(eventKey)).toEqual(['other', 'row-c', 'old'])
    })

    it('keeps an event that comes while the list is still being read, and shows it with the list', async () => {
      const slow = deferred<ActivityEvent[]>()
      stubFetch({ [FEED]: slow.promise })
      const { result } = renderFeed()

      // The list was read before this event happened, so it does not have it.
      act(() => latestStream().emit('activity', event('during', 1)))
      expect(result.current.events).toBeUndefined()
      slow.resolve([event('c', 10)])

      await waitFor(() => expect(ids(result.current.events)).toEqual(['during', 'c']))
    })

    it('keeps an event that came before a list that is read again, and that list does not have', async () => {
      const { result, routes, client } = await loaded([event('c', 10)])
      act(() => latestStream().emit('activity', event('new', 1)))

      routes[FEED] = [event('c', 10), event('b', 20)]
      await act(() => client.invalidateQueries({ queryKey: ['activity'] }))

      await waitFor(() => expect(ids(result.current.events)).toEqual(['new', 'c', 'b']))
    })

    it('leaves out the events of other repos and of kinds that are not wanted', async () => {
      const { result } = await loaded([event('b', 20, { repo: 'Backend/pipelines', kind: 'tool' })], only('Backend/pipelines', 'tool', 'prompt'), `${FEED}&repo=Backend/pipelines`)

      act(() => {
        latestStream().emit('activity', event('other-repo', 1, { repo: 'Frontend/storefront-web', kind: 'tool' }))
        latestStream().emit('activity', event('other-kind', 2, { repo: 'Backend/pipelines', kind: 'stop' }))
        latestStream().emit('activity', event('wanted', 3, { repo: 'Backend/pipelines', kind: 'prompt' }))
      })

      expect(ids(result.current.events)).toEqual(['wanted', 'b'])
    })

    it('does nothing for an event of another repo than the one the server is asked for: the events it gives are the same array', async () => {
      const { result } = await loaded([event('q', 20, { repo: 'Backend/quiet' })], only('Backend/quiet'), `${FEED}&repo=Backend/quiet`)
      const before = result.current.events

      act(() => latestStream().emit('activity', event('elsewhere', 1, { repo: 'Backend/busy' })))

      expect(result.current.events).toBe(before)
    })

    it('does nothing for an event of another kind than the one the server is asked for', async () => {
      const { result } = await loaded([event('p', 20, { kind: 'prompt' })], only(null, 'prompt'), `${FEED}&kind=prompt`)
      const before = result.current.events

      act(() => latestStream().emit('activity', event('t', 1, { kind: 'tool' })))

      expect(result.current.events).toBe(before)
    })

    it('skips a frame that is not an event, and goes on', async () => {
      const { result } = await loaded([event('c', 10)])

      act(() => {
        // No time: the page could not show it.
        latestStream().emitText('activity', JSON.stringify({ ...event('no-time', 1), at: undefined }))
        latestStream().emit('activity', event('good', 2))
      })

      expect(ids(result.current.events)).toEqual(['good', 'c'])
    })

    it('holds 200 events at most: the newest, with those from the stream first', async () => {
      const { result } = await loaded(listOf(200))

      act(() => {
        latestStream().emit('activity', event('new-1', 3))
        latestStream().emit('activity', event('new-2', 2))
        latestStream().emit('activity', event('new-3', 1))
      })

      expect(result.current.events).toHaveLength(200)
      expect(ids(result.current.events).slice(0, 4)).toEqual(['new-3', 'new-2', 'new-1', 'old-0'])
      expect(ids(result.current.events).at(-1)).toBe('old-196')
    })

    it('does not let events that the filter leaves out push out the ones it wants', async () => {
      const { result } = await loaded([], only('Backend/quiet'), `${FEED}&repo=Backend/quiet`)

      // 250 events of a busy repo come after the one event of the repo that is wanted: it is still the newest 200 of that repo.
      act(() => {
        latestStream().emit('activity', event('mine', 1000, { repo: 'Backend/quiet' }))
        for (let index = 0; index < 250; index += 1) latestStream().emit('activity', event(`busy-${index}`, 900 - index, { repo: 'Backend/busy' }))
      })

      expect(ids(result.current.events)).toEqual(['mine'])
    })

    it('holds 200 events at most, however many the stream sends', async () => {
      const { result } = await loaded([])

      act(() => {
        for (let index = 0; index < 250; index += 1) latestStream().emit('activity', event(`n-${index}`, 1000 - index))
      })

      expect(result.current.events).toHaveLength(200)
      expect(ids(result.current.events).at(0)).toBe('n-249')
      expect(ids(result.current.events).at(-1)).toBe('n-50')
    })
  })

  describe('switching a kind off and on', () => {
    const without = (...off: ActivityKind[]): FeedFilter => ({ repo: null, kinds: new Set(ALL_KINDS.filter((kind) => !off.includes(kind))) })

    // With two kinds or more on, the server is asked for no kind: the list is the same whichever of them are on, so switching one off and on
    // reads nothing, and the events of that kind that came meanwhile have to be there when it is on again.
    it('keeps the events that come while their kind is switched off, for when it is switched on again', async () => {
      const { result, rerender, fetchStub } = await loaded([event('old', 50, { kind: 'stop' })])
      rerender(without('tool'))

      act(() => {
        latestStream().emit('activity', event('a-tool', 2, { kind: 'tool' }))
        latestStream().emit('activity', event('a-prompt', 1, { kind: 'prompt' }))
      })
      expect(ids(result.current.events)).toEqual(['a-prompt', 'old'])

      rerender(everything)

      expect(ids(result.current.events)).toEqual(['a-prompt', 'a-tool', 'old'])
      expect(fetchStub).toHaveBeenCalledTimes(1)
    })

    it('keeps an event that is on screen when its kind is switched off, and shows it again when it is switched on', async () => {
      const { result, rerender, fetchStub } = await loaded([event('old', 50, { kind: 'stop' })])
      act(() => latestStream().emit('activity', event('shown', 3, { kind: 'tool' })))
      expect(ids(result.current.events)).toEqual(['shown', 'old'])

      rerender(without('tool'))
      expect(ids(result.current.events)).toEqual(['old'])
      // An event that the chips leave on screen comes in: it must not take the hidden one with it.
      act(() => latestStream().emit('activity', event('a-prompt', 1, { kind: 'prompt' })))
      rerender(everything)

      expect(ids(result.current.events)).toEqual(['a-prompt', 'shown', 'old'])
      expect(fetchStub).toHaveBeenCalledTimes(1)
    })
  })

  describe('events of a kind that is off, in their hundreds', () => {
    const without = (...off: ActivityKind[]): FeedFilter => ({ repo: null, kinds: new Set(ALL_KINDS.filter((kind) => !off.includes(kind))) })
    const tools = (count: number) => {
      // `count` tool events, the oldest 900 s ago and each one second newer than the one before: `tool-<count - 1>` is the newest.
      for (let index = 0; index < count; index += 1) latestStream().emit('activity', event(`tool-${index}`, 900 - index, { kind: 'tool' }))
    }

    // With one kind off and others on, the server is asked for no kind, and the list it would give is the newest 200 of all of them: the
    // events held from the stream are those. The chips narrow that, so the 200 can be all of the kind that is off, and none is shown.
    // Whatever is on screen has to stay on screen all the same.
    it('does not let events of a kind that is off push out the events that are on screen', async () => {
      const { result, rerender, fetchStub } = await loaded([event('listed', 3000, { kind: 'stop' })])
      rerender(without('tool'))
      act(() => latestStream().emit('activity', event('prompt', 1000, { kind: 'prompt' })))
      expect(ids(result.current.events)).toEqual(['prompt', 'listed'])

      // 250 events of the kind that is off, all newer than the prompt: more than the 200 that the server's list would have.
      act(() => tools(250))

      expect(ids(result.current.events)).toEqual(['prompt', 'listed'])
      expect(fetchStub).toHaveBeenCalledTimes(1)

      // With the kind on again the newest 200 are all tool events, as a reload would show them, in order.
      rerender(everything)

      expect(ids(result.current.events)).toEqual(Array.from({ length: 200 }, (_, index) => `tool-${249 - index}`))
      expect(fetchStub).toHaveBeenCalledTimes(1)
    })

    it('keeps the newest 200 of the events that are on screen, however many hidden ones come after them', async () => {
      const { result, rerender } = await loaded([])
      rerender(without('tool'))

      act(() => {
        // 250 prompts, and then 250 tool events that are newer than all of them.
        for (let index = 0; index < 250; index += 1) latestStream().emit('activity', event(`prompt-${index}`, 2000 - index, { kind: 'prompt' }))
        tools(250)
      })

      expect(ids(result.current.events)).toEqual(Array.from({ length: 200 }, (_, index) => `prompt-${249 - index}`))
    })

    it('gets back what was on screen when a chip is switched off and on again with nothing coming in between', async () => {
      const { result, rerender } = await loaded([event('listed', 3000, { kind: 'stop' })])
      rerender(without('tool'))
      act(() => latestStream().emit('activity', event('prompt', 1000, { kind: 'prompt' })))
      act(() => tools(250))
      expect(ids(result.current.events)).toEqual(['prompt', 'listed'])

      rerender(without('tool', 'prompt'))
      expect(ids(result.current.events)).toEqual(['listed'])
      rerender(without('tool'))

      expect(ids(result.current.events)).toEqual(['prompt', 'listed'])
    })

    it('lets go of an event that was held only because it was on screen, once its chip is off and another event comes in', async () => {
      const { result, rerender } = await loaded([event('listed', 3000, { kind: 'stop' })])
      rerender(without('tool'))
      act(() => latestStream().emit('activity', event('prompt', 1000, { kind: 'prompt' })))
      act(() => tools(250))

      // The prompt is neither among the newest 200 events nor on screen now.
      rerender(without('tool', 'prompt'))
      act(() => latestStream().emit('activity', event('one-more-tool', 1, { kind: 'tool' })))
      rerender(without('tool'))

      expect(ids(result.current.events)).toEqual(['listed'])
    })
  })

  describe('when the stream opens', () => {
    it('reads the list again when the stream opens after the first read failed', async () => {
      const routes: Record<string, unknown> = {}
      const fetchStub = stubFetch(routes)
      const { result } = renderFeed()
      await waitFor(() => expect(result.current.error).not.toBeNull())
      expect(result.current.events).toBeUndefined()

      // The API was down when the page came, and is up now: that is what opens the stream.
      routes[FEED] = [event('a', 30)]
      act(() => latestStream().open())

      await waitFor(() => expect(ids(result.current.events)).toEqual(['a']))
      expect(result.current.error).toBeNull()
      expect(fetchStub).toHaveBeenCalledTimes(2)
    })

    it('leaves the first read alone when the stream opens while it is on its way', async () => {
      const slow = deferred<ActivityEvent[]>()
      const fetchStub = stubFetch({ [FEED]: slow.promise })
      const { result } = renderFeed()

      act(() => latestStream().open())
      await settle()
      expect(fetchStub).toHaveBeenCalledTimes(1)
      slow.resolve([event('a', 30)])

      await waitFor(() => expect(ids(result.current.events)).toEqual(['a']))
      expect(fetchStub).toHaveBeenCalledTimes(1)
    })

    it('reads the list again when the stream opens after the list was read: what happened in between is in neither', async () => {
      const { result, routes, fetchStub } = await loaded([event('a', 30)])

      routes[FEED] = [event('between', 5), event('a', 30)]
      act(() => latestStream().open())

      await waitFor(() => expect(ids(result.current.events)).toEqual(['between', 'a']))
      expect(fetchStub).toHaveBeenCalledTimes(2)
    })

    it('leaves a read that is on its way alone when the stream opens for the first time, also when the list is already there', async () => {
      const { result, routes, fetchStub, client } = await loaded([event('a', 30)])
      const slow = deferred<ActivityEvent[]>()
      routes[FEED] = slow.promise
      // The window got the focus back, say: a read of the list is on its way when the stream opens.
      void client.refetchQueries({ queryKey: ['activity'] })
      await settle()
      expect(fetchStub).toHaveBeenCalledTimes(2)

      act(() => latestStream().open())
      await settle()
      expect(fetchStub).toHaveBeenCalledTimes(2)
      slow.resolve([event('new', 1), event('a', 30)])

      await waitFor(() => expect(ids(result.current.events)).toEqual(['new', 'a']))
      expect(fetchStub).toHaveBeenCalledTimes(2)
    })

    it('starts over a read that is on its way when the stream opens again after a failure: the newest list is the one wanted', async () => {
      const { result, routes, fetchStub, client } = await loaded([event('a', 30)])
      act(() => latestStream().open())
      await settle()
      expect(fetchStub).toHaveBeenCalledTimes(2)
      const slow = deferred<ActivityEvent[]>()
      routes[FEED] = slow.promise
      void client.refetchQueries({ queryKey: ['activity'] })
      await settle()
      expect(fetchStub).toHaveBeenCalledTimes(3)

      routes[FEED] = [event('newest', 1), event('a', 30)]
      act(() => latestStream().drop())
      act(() => latestStream().open())

      await waitFor(() => expect(ids(result.current.events)).toEqual(['newest', 'a']))
      expect(fetchStub).toHaveBeenCalledTimes(4)
      // What the read that was started over would have said, if it ever comes, is not the list.
      slow.resolve([event('stale', 40)])
      await settle()
      expect(ids(result.current.events)).toEqual(['newest', 'a'])
    })

    it('reads the list again each time the stream opens again after a failure', async () => {
      const { result, routes, fetchStub } = await loaded([event('a', 30)])
      act(() => latestStream().open())
      await settle()
      expect(fetchStub).toHaveBeenCalledTimes(2)

      // The stream is lost, and an event happens while it is: the list has it, the stream never did.
      routes[FEED] = [event('missed', 5), event('a', 30)]
      act(() => latestStream().drop())
      act(() => latestStream().open())

      await waitFor(() => expect(ids(result.current.events)).toEqual(['missed', 'a']))
      expect(fetchStub).toHaveBeenCalledTimes(3)
    })

    it('reads the list of the filter that is on', async () => {
      const routes = { '/api/activity?limit=200&repo=Backend/pipelines': [event('b', 20, { repo: 'Backend/pipelines' })] }
      const fetchStub = stubFetch(routes)
      const { result } = renderFeed(only('Backend/pipelines'))
      await waitFor(() => expect(ids(result.current.events)).toEqual(['b']))

      act(() => latestStream().open())
      act(() => latestStream().drop())
      act(() => latestStream().open())
      await settle()

      expect(fetchStub).toHaveBeenCalledTimes(3)
      expect(fetchStub).toHaveBeenLastCalledWith('/api/activity?limit=200&repo=Backend%2Fpipelines')
    })
  })

  describe('changing the filter', () => {
    it('keeps the list on screen, narrowed to the new filter, while the list for it is read, and says so', async () => {
      const slow = deferred<ActivityEvent[]>()
      const { result, rerender, routes } = await loaded([event('p', 10, { repo: 'Backend/pipelines' }), event('f', 20, { repo: 'Frontend/storefront-web' })])
      expect(result.current.loading).toBe(false)
      routes['/api/activity?limit=200&repo=Backend/pipelines'] = slow.promise

      rerender(only('Backend/pipelines'))

      expect(ids(result.current.events)).toEqual(['p'])
      expect(result.current.loading).toBe(true)

      slow.resolve([event('p', 10, { repo: 'Backend/pipelines' }), event('p-old', 500, { repo: 'Backend/pipelines' })])

      await waitFor(() => expect(ids(result.current.events)).toEqual(['p', 'p-old']))
      expect(result.current.loading).toBe(false)
    })

    it('does not mix in the answer to an earlier filter, however late it comes', async () => {
      const early = deferred<ActivityEvent[]>()
      stubFetch({
        [FEED]: early.promise,
        '/api/activity?limit=200&repo=Backend/pipelines': [event('b1', 10, { repo: 'Backend/pipelines' })],
      })
      const { result, rerender } = renderFeed()

      rerender(only('Backend/pipelines'))
      await waitFor(() => expect(ids(result.current.events)).toEqual(['b1']))
      early.resolve([event('a1', 5, { repo: 'Frontend/storefront-web' }), event('b-stale', 15, { repo: 'Backend/pipelines' })])
      await settle()

      expect(ids(result.current.events)).toEqual(['b1'])
    })

    it('lets go of the events kept for the filter before, so that they do not push out the events of this one', async () => {
      const { result, rerender, routes } = await loaded([], only('Backend/a'), `${FEED}&repo=Backend/a`)
      act(() => {
        for (let index = 0; index < 200; index += 1) latestStream().emit('activity', event(`a-${index}`, 10 + index, { repo: 'Backend/a' }))
      })
      routes[`${FEED}&repo=Backend/b`] = []
      rerender(only('Backend/b'))
      await waitFor(() => expect(result.current.events).toEqual([]))

      // Older than every event held for the filter before: held with them, it would be the one to be pushed out.
      act(() => latestStream().emit('activity', event('b-old', 5000, { repo: 'Backend/b' })))

      expect(ids(result.current.events)).toEqual(['b-old'])
    })

    it('lets go of the events kept for the filter before also when the events of this one are hidden by a chip', async () => {
      const { result, rerender, routes } = await loaded([], only('Backend/a'), `${FEED}&repo=Backend/a`)
      act(() => {
        for (let index = 0; index < 200; index += 1) latestStream().emit('activity', event(`a-${index}`, 10 + index, { repo: 'Backend/a' }))
      })
      routes[`${FEED}&repo=Backend/b`] = []
      rerender({ repo: 'Backend/b', kinds: new Set(ALL_KINDS.filter((kind) => kind !== 'tool')) })
      await waitFor(() => expect(result.current.events).toEqual([]))

      // Older than every event kept for the repo before, and hidden by the chip: held with them, it would be pushed out.
      act(() => latestStream().emit('activity', event('b-tool', 5000, { repo: 'Backend/b', kind: 'tool' })))
      rerender(only('Backend/b'))

      expect(ids(result.current.events)).toEqual(['b-tool'])
    })

    it('applies the new filter to the events that come over the stream after it changes', async () => {
      const { result, rerender, routes } = await loaded([event('p', 10, { repo: 'Backend/pipelines' })])
      routes['/api/activity?limit=200&repo=Frontend/storefront-web'] = []
      rerender(only('Frontend/storefront-web'))
      await waitFor(() => expect(result.current.events).toEqual([]))

      act(() => {
        latestStream().emit('activity', event('before', 2, { repo: 'Backend/pipelines' }))
        latestStream().emit('activity', event('wanted', 1, { repo: 'Frontend/storefront-web' }))
      })

      expect(ids(result.current.events)).toEqual(['wanted'])
    })

    it('shows the events of the stream under a new filter, among the list that is read for it', async () => {
      const { result, rerender, routes } = await loaded([event('p', 10, { repo: 'Backend/pipelines' })])
      act(() => latestStream().emit('activity', event('live', 1, { repo: 'Backend/pipelines' })))
      routes['/api/activity?limit=200&repo=Backend/pipelines'] = [event('p', 10, { repo: 'Backend/pipelines' }), event('p-old', 900, { repo: 'Backend/pipelines' })]

      rerender(only('Backend/pipelines'))

      await waitFor(() => expect(ids(result.current.events)).toEqual(['live', 'p', 'p-old']))
    })
  })

  describe('the repos to choose from', () => {
    it('lists the repos of the list and of the stream, in order, and not an empty one', async () => {
      const { result } = await loaded([
        event('1', 10, { repo: 'Frontend/storefront-web' }),
        event('2', 20, { repo: '' }),
        event('3', 30, { repo: 'Backend/pipelines' }),
        event('4', 40, { repo: 'Frontend/storefront-web' }),
      ])

      expect(result.current.repos).toEqual(['Backend/pipelines', 'Frontend/storefront-web'])

      act(() => latestStream().emit('activity', event('5', 1, { repo: 'Backend/storefront-server' })))

      expect(result.current.repos).toEqual(['Backend/pipelines', 'Backend/storefront-server', 'Frontend/storefront-web'])
    })

    it('goes on listing the repos once the list is narrowed to one of them', async () => {
      const { result, rerender, routes } = await loaded([event('1', 10, { repo: 'Frontend/storefront-web' }), event('2', 20, { repo: 'Backend/pipelines' })])
      routes['/api/activity?limit=200&repo=Backend/pipelines'] = [event('2', 20, { repo: 'Backend/pipelines' })]

      rerender(only('Backend/pipelines'))
      await waitFor(() => expect(ids(result.current.events)).toEqual(['2']))
      await settle()

      expect(result.current.repos).toEqual(['Backend/pipelines', 'Frontend/storefront-web'])
    })

    it('lists a repo that turns up on the stream, although the filter leaves its events out', async () => {
      const { result } = await loaded([event('q', 10, { repo: 'Backend/quiet' })], only('Backend/quiet'), `${FEED}&repo=Backend/quiet`)

      act(() => latestStream().emit('activity', event('n', 1, { repo: 'Backend/new' })))

      expect(result.current.events?.map((one) => one.id)).toEqual(['q'])
      expect(result.current.repos).toEqual(['Backend/new', 'Backend/quiet'])
    })

    it('lists the repo that is chosen, even when no event has it', async () => {
      stubFetch({ '/api/activity?limit=200&repo=Backend/quiet': [] })

      const { result } = renderFeed(only('Backend/quiet'))
      await waitFor(() => expect(result.current.events).toEqual([]))

      expect(result.current.repos).toEqual(['Backend/quiet'])
    })
  })

  describe('the stream', () => {
    it('opens one stream and listens for activity only (and for the ping, which tells that the stream is alive)', async () => {
      await loaded([])

      expect(streams).toHaveLength(1)
      expect(streams[0].url).toBe('/api/events')
      expect(streams[0].listeningFor.toSorted()).toEqual(['activity', 'ping'])
    })

    it('keeps the one stream when the filter changes', async () => {
      const { rerender, routes } = await loaded([])
      routes['/api/activity?limit=200&repo=Backend/pipelines'] = []

      rerender(only('Backend/pipelines'))
      await settle()

      expect(streams).toHaveLength(1)
      expect(streams[0].closed).toBe(false)
    })

    it('leaves exactly one stream open after a StrictMode double mount', async () => {
      stubFetch({ [FEED]: [] })

      const { result } = renderFeed(everything, { strict: true })
      await waitFor(() => expect(result.current.events).toBeDefined())

      // React mounted the hook, unmounted it and mounted it again: two streams were opened, and the first one was closed.
      expect(streams).toHaveLength(2)
      expect(streams.filter((stream) => !stream.closed)).toEqual([latestStream()])
    })

    it('closes the stream when the page goes away', async () => {
      const { unmount } = await loaded([])

      unmount()

      expect(latestStream().closed).toBe(true)
    })
  })
})

describe('withEvent', () => {
  const wantedExceptTools = (one: ActivityEvent) => one.kind !== 'tool'

  /** Puts the events in one after the other, as the stream does, and gives what is held. */
  function holding(events: ActivityEvent[]): readonly ActivityEvent[] {
    let held: readonly ActivityEvent[] = []
    for (const one of events) held = withEvent(held, one, wantedExceptTools)
    return held
  }

  it('holds the newest 200 events and the newest 200 of those that are wanted: 400 at the most', () => {
    // From the oldest: 300 stops, 300 prompts, and then 200 events of which 150 are tool events (not wanted) and 50 are prompts.
    const stops = Array.from({ length: 300 }, (_, index) => event(`stop-${index}`, 5000 - index, { kind: 'stop' }))
    const prompts = Array.from({ length: 300 }, (_, index) => event(`prompt-${index}`, 4000 - index, { kind: 'prompt' }))
    const recent = Array.from({ length: 200 }, (_, index) => event(`recent-${index}`, 1000 - index, { kind: index % 4 === 0 ? 'prompt' : 'tool' }))

    const held = holding([...stops, ...prompts, ...recent])

    // The newest 200 are the recent ones. The newest 200 that are wanted are the 50 prompts among them and the 150 newest of the other prompts.
    expect(ids([...held])).toEqual([
      ...Array.from({ length: 200 }, (_, index) => `recent-${199 - index}`),
      ...Array.from({ length: 150 }, (_, index) => `prompt-${299 - index}`),
    ])
  })

  it('holds 400 at the most: 200 that are not wanted, and 200 that are', () => {
    const prompts = Array.from({ length: 300 }, (_, index) => event(`prompt-${index}`, 4000 - index, { kind: 'prompt' }))
    const tools = Array.from({ length: 300 }, (_, index) => event(`tool-${index}`, 1000 - index, { kind: 'tool' }))

    const held = holding([...prompts, ...tools])

    expect(held).toHaveLength(400)
    expect(ids([...held]).slice(0, 200)).toEqual(Array.from({ length: 200 }, (_, index) => `tool-${299 - index}`))
    expect(ids([...held]).slice(200)).toEqual(Array.from({ length: 200 }, (_, index) => `prompt-${299 - index}`))
  })

  it('holds what is wanted and what is not alike while there are fewer than 200', () => {
    const held = holding([event('a', 30, { kind: 'tool' }), event('b', 20, { kind: 'prompt' }), event('c', 10, { kind: 'stop' })])

    expect(ids([...held])).toEqual(['c', 'b', 'a'])
  })

  it('changes nothing for an event it already holds', () => {
    const held = holding([event('a', 30), event('b', 20)])

    expect(withEvent(held, event('a', 30), wantedExceptTools)).toBe(held)
  })
})
