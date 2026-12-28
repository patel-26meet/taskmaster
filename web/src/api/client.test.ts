import type { ActivityEvent, LedgerRow, TranscriptPage } from '@taskmaster/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { latestStream, streams, stubEventSource, stubFetch } from '../test/fakes'
import { NOW, session } from '../test/fixtures'
import {
  fetchActivity,
  fetchBranches,
  fetchLedgerRow,
  fetchRender,
  fetchTry,
  fetchSession,
  fetchSessions,
  fetchSubagentTranscript,
  fetchTranscript,
  subscribe as subscribeToStream,
} from './client'

const page: TranscriptPage = {
  rows: [{ at: NOW, role: 'user', text: 'hello', uuid: 'u1' }],
  nextBefore: 4096,
}

const ledgerRow: LedgerRow = {
  v: 1,
  id: '01KRZ5V4Y8',
  at: NOW,
  event: 'hook.PreToolUse',
  sessionId: 's1',
  repo: 'Backend/pipelines',
  agentId: null,
  agentType: null,
  cliVersion: '2.1.308',
  payload: { tool_name: 'Bash' },
}

const activity: ActivityEvent = {
  id: 'e1',
  at: NOW,
  sessionId: 's1',
  repo: 'Backend/pipelines',
  kind: 'tool',
  summary: 'Running Bash: npm test',
  ledgerId: '01KRZ5V4Y8',
}

describe('requests', () => {
  it('fetchSessions asks for the sessions inside the workspace, or for all of them', async () => {
    const inside = [session({ sessionId: 'in' })]
    const everything = [...inside, session({ sessionId: 'out', repo: '/Users/meet/elsewhere' })]
    const stub = stubFetch({ '/api/sessions': inside, '/api/sessions?all=true': everything })

    await expect(fetchSessions(false)).resolves.toEqual(inside)
    await expect(fetchSessions(true)).resolves.toEqual(everything)
    expect(stub.mock.calls.map(([url]) => url)).toEqual(['/api/sessions', '/api/sessions?all=true'])
  })

  it('a failed read carries the status of the answer', async () => {
    stubFetch({})

    await expect(fetchSession('gone')).rejects.toMatchObject({ status: 404 })
  })

  it('fetchSession reads one session by id', async () => {
    const one = session({ sessionId: 'd0164b9c' })
    stubFetch({ '/api/sessions/d0164b9c': one })

    await expect(fetchSession('d0164b9c')).resolves.toEqual(one)
  })

  it('writes an id that needs it as a safe path segment', async () => {
    const stub = stubFetch({ '/api/sessions/a%20b%2Fc': session() })

    await fetchSession('a b/c')

    expect(stub).toHaveBeenCalledWith('/api/sessions/a%20b%2Fc')
  })

  it('fetchTranscript asks for the latest page, or for the one before a byte offset', async () => {
    const stub = stubFetch({ '/api/sessions/s1/transcript': page, '/api/sessions/s1/transcript?before=8192': page })

    await expect(fetchTranscript('s1')).resolves.toEqual(page)
    await expect(fetchTranscript('s1', 8192)).resolves.toEqual(page)
    expect(stub.mock.calls.map(([url]) => url)).toEqual(['/api/sessions/s1/transcript', '/api/sessions/s1/transcript?before=8192'])
  })

  it('fetchSubagentTranscript reads the whole transcript of one subagent', async () => {
    stubFetch({ '/api/sessions/s1/subagents/a0b1c2/transcript': page })

    await expect(fetchSubagentTranscript('s1', 'a0b1c2')).resolves.toEqual(page)
  })

  it('fetchActivity sends only the filters it is given', async () => {
    const stub = stubFetch({ '/api/activity': [activity] })

    await expect(fetchActivity({})).resolves.toEqual([activity])

    expect(stub).toHaveBeenCalledWith('/api/activity')
  })

  it('fetchActivity sends the limit, repo and kind it is given', async () => {
    stubFetch({ '/api/activity?limit=50&repo=Backend%2Fpipelines&kind=tool': [activity] })

    await expect(fetchActivity({ limit: 50, repo: 'Backend/pipelines', kind: 'tool' })).resolves.toEqual([activity])
  })

  it('fetchLedgerRow reads the row with that id, asking for the days around when it was written, or null when there is none', async () => {
    const day = 86_400_000
    const stub = stubFetch({
      [`/api/ledger?id=01KRZ5V4Y8&since=${NOW - day}&until=${NOW + day}`]: [ledgerRow],
      [`/api/ledger?id=missing&since=${NOW - day}&until=${NOW + day}`]: [],
    })

    await expect(fetchLedgerRow('01KRZ5V4Y8', NOW)).resolves.toEqual(ledgerRow)
    await expect(fetchLedgerRow('missing', NOW)).resolves.toBeNull()

    expect(stub.mock.calls.map(([url]) => String(url))).toEqual([
      `/api/ledger?id=01KRZ5V4Y8&since=${NOW - day}&until=${NOW + day}`,
      `/api/ledger?id=missing&since=${NOW - day}&until=${NOW + day}`,
    ])
  })

  it('fetchLedgerRow escapes the id', async () => {
    const day = 86_400_000
    const stub = stubFetch({})

    await fetchLedgerRow('a b&c', NOW).catch(() => undefined)

    expect(String(stub.mock.calls[0]?.[0])).toBe(`/api/ledger?id=a+b%26c&since=${NOW - day}&until=${NOW + day}`)
  })

  it('fails with the status and the path when the server does not answer 200', async () => {
    stubFetch({})

    await expect(fetchSession('nope')).rejects.toThrow('404')
    await expect(fetchSession('nope')).rejects.toThrow('/api/sessions/nope')
  })
})

describe('subscribe', () => {
  // A subscription listens to the tab (`visibilitychange` on the document, which every test shares), so each test lets go of the ones it made.
  const stops: (() => void)[] = []
  const subscribe: typeof subscribeToStream = (handlers) => {
    const stop = subscribeToStream(handlers)
    stops.push(stop)
    return stop
  }

  beforeEach(() => {
    stubEventSource()
  })

  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
  })

  it('opens the event stream and hands each kind of frame to its handler', () => {
    const seen: string[] = []
    subscribe({
      session: (summary) => seen.push(`session ${summary.sessionId}`),
      removed: (sessionId) => seen.push(`removed ${sessionId}`),
      activity: (event) => seen.push(`activity ${event.id}`),
    })

    const stream = latestStream()
    expect(stream.url).toBe('/api/events')
    stream.emit('session', session({ sessionId: 's9' }))
    stream.emit('removed', { sessionId: 's9' })
    stream.emit('activity', activity)

    expect(seen).toEqual(['session s9', 'removed s9', 'activity e1'])
  })

  it('listens only for the frames it has a handler for, and for the ping', () => {
    const seen: string[] = []
    subscribe({ activity: (event) => seen.push(event.id) })

    const stream = latestStream()
    expect(stream.listeningFor.toSorted()).toEqual(['activity', 'ping'])   // the ping is for the watchdog: it is heard, and handed to no one
    stream.emit('session', session())
    stream.emit('activity', activity)

    expect(seen).toEqual(['e1'])
  })

  it('closes the stream when the function it returns is called', () => {
    const stop = subscribe({ session: () => undefined })
    const stream = latestStream()
    expect(stream.closed).toBe(false)

    stop()

    expect(stream.closed).toBe(true)
  })

  it('skips a frame that is not JSON, and goes on listening', () => {
    const seen: string[] = []
    subscribe({ session: (summary) => seen.push(summary.sessionId) })
    const stream = latestStream()

    expect(() => stream.emitText('session', 'not json')).not.toThrow()
    expect(() => stream.emitText('session', '{"sessionId": "cut off')).not.toThrow()
    stream.emit('session', session({ sessionId: 's9' }))

    expect(seen).toEqual(['s9'])
  })

  describe('a frame that parses but is not what its handler needs', () => {
    // Each handler gets a good frame of its own kind after the bad one, and the bad one must neither throw nor reach it.
    const good = { session: session({ sessionId: 's9' }), removed: { sessionId: 's9' }, activity }

    it.each([
      ['removed', 'null'],
      ['removed', '{}'],
      ['removed', '{"sessionId": 7}'],
      ['removed', '"s9"'],
      ['session', '42'],
      ['session', '"s9"'],
      ['session', '[]'],
      ['session', '{"name": "no id"}'],
      ['session', '{"sessionId": "s9"}'],
      ['session', '{"sessionId": "s9", "repo": 7}'],
      ['session', '{"sessionId": "s9", "repo": null}'],
      ['activity', 'null'],
      ['activity', '"a line"'],
      ['activity', '[]'],
    ] as const)('skips a frame on %s that is %s, and goes on listening', (type, text) => {
      const seen: string[] = []
      subscribe({
        session: (summary) => seen.push(`session ${summary.sessionId}`),
        removed: (sessionId) => seen.push(`removed ${sessionId}`),
        activity: (event) => seen.push(`activity ${event.id}`),
      })
      const stream = latestStream()

      expect(() => stream.emitText(type, text)).not.toThrow()
      stream.emit(type, good[type])

      expect(seen).toEqual([{ session: 'session s9', removed: 'removed s9', activity: 'activity e1' }[type]])
    })
  })

  describe('a frame of the activity feed that is not an event', () => {
    // What the page reads of an event has to be there, or it cannot show it: a time it can turn into a date, a kind, a summary, and the
    // ids and names. A field that a test sets to undefined is left out of the frame.
    const frame = (over: Record<string, unknown>) => JSON.stringify({ ...activity, ...over })

    it.each([
      ['has no time', frame({ at: undefined })],
      ['has a time that is text', frame({ at: 'yesterday' })],
      ['has a time that is a date written as text (the page compares times as numbers)', frame({ at: '2026-10-22T12:00:00Z' })],
      ['has a time that is null', frame({ at: null })],
      ['has a time that is not a number at all (1e999 reads as Infinity)', '{"id":"e1","at":1e999,"sessionId":"s1","repo":"r","kind":"tool","summary":"s","ledgerId":null}'],
      ['has a time that is not a date', frame({ at: 8.64e15 + 1 })],
      ['has no kind', frame({ kind: undefined })],
      ['has a kind that is not text', frame({ kind: 7 })],
      ['has no summary', frame({ summary: undefined })],
      ['has a summary that is not text', frame({ summary: ['a', 'b'] })],
      ['has no id', frame({ id: undefined })],
      ['has no repo', frame({ repo: undefined })],
      ['has a repo that is null', frame({ repo: null })],
      ['has no session', frame({ sessionId: undefined })],
      ['has no ledger id, not even a null one', frame({ ledgerId: undefined })],
      ['has a ledger id that is a number', frame({ ledgerId: 5 })],
    ])('skips a frame that %s, and goes on listening', (_why, text) => {
      const seen: string[] = []
      subscribe({ activity: (event) => seen.push(event.id) })
      const stream = latestStream()

      expect(() => stream.emitText('activity', text)).not.toThrow()
      stream.emit('activity', activity)

      expect(seen).toEqual(['e1'])
    })

    it('delivers an event that has no ledger row: its ledger id is null', () => {
      const seen: (string | null)[] = []
      subscribe({ activity: (event) => seen.push(event.ledgerId) })

      latestStream().emitText('activity', frame({ ledgerId: null }))

      expect(seen).toEqual([null])
    })
  })

  it('tells its open handler each time a stream opens', () => {
    vi.useFakeTimers()
    const opened = vi.fn()
    subscribe({ open: opened })

    latestStream().open()
    expect(opened).toHaveBeenCalledTimes(1)

    latestStream().fail()
    vi.advanceTimersToNextTimer()
    expect(opened).toHaveBeenCalledTimes(1)
    latestStream().open()
    expect(opened).toHaveBeenCalledTimes(2)
  })

  describe('when the browser gives up on the stream', () => {
    // A reconnect that is answered with a 502 (the dev proxy while the API restarts) closes an EventSource for good: the browser
    // fires `error` with readyState CLOSED and never tries again. The client has to open a new one.
    beforeEach(() => {
      vi.useFakeTimers()
    })

    /** Lets the failed stream fail again straight away (it never opens) and says how long it took to open the next one. */
    function waitForReopen(): number {
      const before = streams.length
      const started = Date.now()
      latestStream().fail()
      expect(streams).toHaveLength(before)
      vi.advanceTimersToNextTimer()
      expect(streams).toHaveLength(before + 1)
      return Date.now() - started
    }

    it('opens a new stream 1 s later, and hands its frames to the same handlers', () => {
      const seen: string[] = []
      subscribe({ session: (summary) => seen.push(summary.sessionId) })

      latestStream().fail()
      vi.advanceTimersByTime(999)
      expect(streams).toHaveLength(1)
      vi.advanceTimersByTime(1)

      expect(streams).toHaveLength(2)
      expect(latestStream().url).toBe('/api/events')
      latestStream().emit('session', session({ sessionId: 's9' }))
      expect(seen).toEqual(['s9'])
    })

    it('waits twice as long after each failure up to 30 s, and starts again from 1 s once a stream has opened', () => {
      subscribe({ session: () => undefined })

      const waits = Array.from({ length: 7 }, () => waitForReopen())
      expect(waits).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000])

      latestStream().open()
      expect(waitForReopen()).toBe(1_000)
      expect(waitForReopen()).toBe(2_000)
    })

    it('does nothing while the browser is reconnecting by itself', () => {
      subscribe({ session: () => undefined })

      latestStream().drop()
      vi.advanceTimersByTime(120_000)

      expect(streams).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('opens nothing once it is stopped, even with a reopen waiting', () => {
      const stop = subscribe({ session: () => undefined })
      latestStream().fail()
      expect(vi.getTimerCount()).toBe(1)

      stop()
      vi.advanceTimersByTime(120_000)

      expect(streams).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('closes the stream it has reopened, when it is stopped', () => {
      const stop = subscribe({ session: () => undefined })
      latestStream().fail()
      vi.advanceTimersToNextTimer()
      const reopened = latestStream()
      expect(reopened.closed).toBe(false)

      stop()

      expect(reopened.closed).toBe(true)
      expect(streams).toHaveLength(2)
    })
  })
  // Ruling R45: a stream costs the server a connection and a listener each, and a page nobody looks at has no use for it. A tab that is
  // hidden closes its stream, and when it is visible again the stream opens as it does after any gap: the page reads again what it missed.
  describe('subscribers share one stream', () => {
    it('opens one EventSource for two subscribers, and hands each frame to both', () => {
      const a: string[] = []
      const b: string[] = []
      subscribe({ session: (summary) => a.push(summary.sessionId) })
      subscribe({ session: (summary) => b.push(summary.sessionId), kb: () => b.push('kb') })
      expect(streams).toHaveLength(1)

      latestStream().emit('session', session({ sessionId: 's1' }))
      latestStream().emit('kb', { notes: 0, latest: null })

      expect(a).toEqual(['s1'])
      expect(b).toEqual(['s1', 'kb'])
    })

    it('closes the stream when the last subscriber stops, not before', () => {
      const stopA = subscribe({ session: () => undefined })
      const stopB = subscribe({ session: () => undefined })
      stopA()
      expect(latestStream().closed).toBe(false)
      stopB()
      expect(latestStream().closed).toBe(true)
      subscribe({ session: () => undefined })
      expect(streams).toHaveLength(2)
    })

    it('tells a late joiner of an open stream once, after subscribe returns, and then of its next real open', async () => {
      const early = vi.fn()
      const late = vi.fn()
      subscribe({ open: early })
      latestStream().open()
      subscribe({ open: late })
      expect(late).not.toHaveBeenCalled()
      await Promise.resolve()
      expect(late).toHaveBeenCalledTimes(1)
      expect(early).toHaveBeenCalledTimes(1)

      vi.useFakeTimers()
      latestStream().fail()
      vi.advanceTimersToNextTimer()
      latestStream().open()

      expect(early).toHaveBeenCalledTimes(2)
      expect(late).toHaveBeenCalledTimes(2)
    })

    it('does not tell a joiner that stopped before the open was delivered', async () => {
      subscribe({ open: () => undefined })
      latestStream().open()
      const late = vi.fn()
      const stop = subscribe({ open: late })
      stop()
      await Promise.resolve()
      expect(late).not.toHaveBeenCalled()
    })

    it('a handler that throws is reported and the others still get the frame and the open', () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const seen: string[] = []
      const opened = vi.fn()
      subscribe({ session: () => { throw new Error('boom') }, open: () => { throw new Error('boom') } })
      subscribe({ session: (summary) => seen.push(summary.sessionId), open: opened })

      latestStream().open()
      latestStream().emit('session', session({ sessionId: 's1' }))

      expect(seen).toEqual(['s1'])
      expect(opened).toHaveBeenCalledTimes(1)
      expect(error).toHaveBeenCalledTimes(2)
    })

    it('replaces the shared stream after a failure and reopens it when the tab is visible again', () => {
      vi.useFakeTimers()
      const seen: string[] = []
      subscribe({ session: (summary) => seen.push(summary.sessionId) })
      subscribe({ session: (summary) => seen.push(summary.sessionId) })
      latestStream().fail()
      vi.advanceTimersToNextTimer()
      expect(streams).toHaveLength(2)
      latestStream().emit('session', session({ sessionId: 's2' }))
      expect(seen).toEqual(['s2', 's2'])

      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      expect(latestStream().closed).toBe(true)
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      expect(streams).toHaveLength(3)
    })
  })

  describe('a browser that shows notifications', () => {
    beforeEach(() => {
      vi.useFakeTimers()
      vi.stubGlobal('Notification', { permission: 'granted' })
    })
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    const setVisibility = (state: 'visible' | 'hidden') => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
      document.dispatchEvent(new Event('visibilitychange'))
    }

    it('flags its stream with notify=1 and keeps it open while the tab is hidden', () => {
      subscribe({ notify: () => undefined })
      expect(latestStream().url).toBe('/api/events?notify=1')
      setVisibility('hidden')
      expect(latestStream().closed).toBe(false)
      expect(streams).toHaveLength(1)
    })

    it('opens its stream in a tab that starts hidden', () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      subscribe({ notify: () => undefined })
      expect(streams).toHaveLength(1)
    })

    it('replaces a stream that was opened without the flag when a notify handler joins', () => {
      subscribe({ session: () => undefined })
      expect(latestStream().url).toBe('/api/events')
      subscribe({ notify: () => undefined })
      expect(streams).toHaveLength(2)
      expect(latestStream().url).toBe('/api/events?notify=1')
    })

    it('does not flag the stream, and closes it when hidden, without permission or without a notify handler', () => {
      subscribe({ session: () => undefined })
      expect(latestStream().url).toBe('/api/events')
      setVisibility('hidden')
      expect(latestStream().closed).toBe(true)
      vi.stubGlobal('Notification', { permission: 'default' })
      setVisibility('visible')
      subscribe({ notify: () => undefined })
      expect(streams.every((stream) => stream.url === '/api/events')).toBe(true)
    })
  })

  describe('a tab that is hidden', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    /** Makes the tab visible or hidden, as the browser does: the state changes, and then `visibilitychange` is fired at the document. */
    function setVisibility(state: 'visible' | 'hidden') {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
      document.dispatchEvent(new Event('visibilitychange'))
    }

    it('closes its stream, and opens another when the tab is visible again, whose opening is told to the open handler', () => {
      const opened = vi.fn()
      const seen: string[] = []
      subscribe({ open: opened, session: (summary) => seen.push(summary.sessionId) })
      const first = latestStream()
      first.open()
      expect(opened).toHaveBeenCalledTimes(1)

      setVisibility('hidden')
      expect(first.closed).toBe(true)
      expect(streams).toHaveLength(1)

      setVisibility('visible')
      expect(streams).toHaveLength(2)
      expect(latestStream().closed).toBe(false)
      expect(latestStream().url).toBe('/api/events')
      latestStream().open()
      expect(opened).toHaveBeenCalledTimes(2)   // as after any gap: whoever listens reads again what it missed
      latestStream().emit('session', session({ sessionId: 's9' }))
      expect(seen).toEqual(['s9'])
    })

    it('has one stream at a time, however often the tab is hidden and shown', () => {
      subscribe({ session: () => undefined })

      for (let i = 0; i < 5; i += 1) {
        setVisibility('hidden')
        setVisibility('hidden')
        setVisibility('visible')
        setVisibility('visible')
      }

      expect(streams).toHaveLength(6)
      expect(streams.filter((stream) => !stream.closed)).toHaveLength(1)
    })

    it('does not open a stream when it starts in a tab that is hidden, until the tab is visible', () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      const opened = vi.fn()
      subscribe({ open: opened })
      expect(streams).toHaveLength(0)
      expect(vi.getTimerCount()).toBe(0)

      setVisibility('visible')

      expect(streams).toHaveLength(1)
      latestStream().open()
      expect(opened).toHaveBeenCalledTimes(1)
    })

    it('has nothing waiting while it is hidden: not a reopen that a failure had scheduled, not the watchdog', () => {
      subscribe({ session: () => undefined })
      latestStream().fail()
      expect(vi.getTimerCount()).toBe(1)   // the reopen, in a second

      setVisibility('hidden')
      vi.advanceTimersByTime(120_000)

      expect(vi.getTimerCount()).toBe(0)
      expect(streams).toHaveLength(1)
      setVisibility('visible')
      expect(streams).toHaveLength(2)

      latestStream().open()
      expect(vi.getTimerCount()).toBe(1)   // the watchdog of the stream that is open
      setVisibility('hidden')
      expect(vi.getTimerCount()).toBe(0)
    })

    it('opens a stream at once, and not after the wait of the failures before it, when the tab is visible again', () => {
      subscribe({ session: () => undefined })
      for (let i = 0; i < 4; i += 1) {
        latestStream().fail()
        vi.advanceTimersToNextTimer()
      }
      latestStream().fail()   // the next reopen is 16 s away

      setVisibility('hidden')
      setVisibility('visible')

      expect(streams).toHaveLength(6)
      expect(vi.getTimerCount()).toBe(1)   // the watchdog of the new stream, and no reopen waiting
    })

    it('stops listening to the tab when it is stopped: a tab shown after that opens nothing, and nothing is left on the document', () => {
      const addListener = vi.spyOn(document, 'addEventListener')
      const removeListener = vi.spyOn(document, 'removeEventListener')
      const stop = subscribe({ session: () => undefined })
      const listener = addListener.mock.calls.find(([type]) => type === 'visibilitychange')?.[1]
      expect(listener).toBeTypeOf('function')

      stop()
      setVisibility('hidden')
      setVisibility('visible')

      expect(removeListener).toHaveBeenCalledWith('visibilitychange', listener)
      expect(streams).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  // Ruling R45: a server that is killed without a word, a proxy that stops passing frames, a connection that dies on the way: the stream
  // looks open and says nothing, for ever. The server sends a ping every 15 s, so a stream that has said nothing for 45 s is dead.
  describe('a stream that has said nothing for 45 s', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    it('is replaced by a new one, and the old one closed, whose opening is told to the open handler', () => {
      const opened = vi.fn()
      subscribe({ open: opened })
      const first = latestStream()
      first.open()

      vi.advanceTimersByTime(44_999)
      expect(streams).toHaveLength(1)
      vi.advanceTimersByTime(1)

      expect(streams).toHaveLength(2)
      expect(first.closed).toBe(true)
      expect(latestStream().closed).toBe(false)
      latestStream().open()
      expect(opened).toHaveBeenCalledTimes(2)
    })

    it('is a stream that is alive for as long as a frame comes: a ping, or a frame of any kind it hands on, starts the 45 s again', () => {
      const seen: string[] = []
      subscribe({ session: (summary) => seen.push(summary.sessionId), removed: (id) => seen.push(`removed ${id}`), activity: (event) => seen.push(event.id) })
      latestStream().open()

      for (let i = 0; i < 6; i += 1) {
        vi.advanceTimersByTime(30_000)
        latestStream().emit(['ping', 'session', 'removed', 'activity', 'ping', 'session'][i] ?? 'ping', { sessionId: 's1', id: 'e1', at: NOW, repo: 'r', kind: 'tool', summary: 's', ledgerId: null })
      }

      expect(streams).toHaveLength(1)   // three minutes with a frame every 30 s
      expect(seen.length).toBeGreaterThan(0)
      vi.advanceTimersByTime(45_000)
      expect(streams).toHaveLength(2)
    })

    it('counts a frame it cannot use as a frame: the stream is alive, only what it said was not', () => {
      subscribe({ session: () => undefined })
      latestStream().open()

      for (let i = 0; i < 5; i += 1) {
        vi.advanceTimersByTime(40_000)
        latestStream().emitText('session', 'not json')
      }

      expect(streams).toHaveLength(1)
    })

    it('is looked for from the moment the stream is made, and not only once it has opened: a connection that never comes is replaced too', () => {
      subscribe({ session: () => undefined })

      vi.advanceTimersByTime(45_000)

      expect(streams).toHaveLength(2)
      expect(streams[0]?.closed).toBe(true)
    })

    it('starts again with each stream it opens, so that one that is silent is replaced every 45 s', () => {
      subscribe({ session: () => undefined })

      vi.advanceTimersByTime(45_000 * 3)

      expect(streams).toHaveLength(4)
      expect(streams.filter((stream) => !stream.closed)).toHaveLength(1)
    })

    it('does not watch a stream that has failed (the reopen has its own timer), or one the browser is reconnecting by itself', () => {
      subscribe({ session: () => undefined })
      latestStream().open()
      latestStream().drop()   // the browser is on it
      expect(vi.getTimerCount()).toBe(0)

      vi.advanceTimersByTime(300_000)
      expect(streams).toHaveLength(1)

      latestStream().open()   // it came back by itself
      expect(vi.getTimerCount()).toBe(1)
      latestStream().fail()   // and now it has given up for good: the reopen is the one timer
      expect(vi.getTimerCount()).toBe(1)
      vi.advanceTimersToNextTimer()
      expect(streams).toHaveLength(2)
    })

    it('leaves no timer behind when it is stopped', () => {
      const stop = subscribe({ session: () => undefined })
      latestStream().open()
      latestStream().emit('ping', {})
      expect(vi.getTimerCount()).toBe(1)

      stop()

      expect(vi.getTimerCount()).toBe(0)
      vi.advanceTimersByTime(300_000)
      expect(streams).toHaveLength(1)
    })
  })

})

describe('glossary reads', () => {
  it('fetchRender and fetchTry throw the message the server gave', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'repo is required' }, { status: 400 })))
    await expect(fetchRender('x')).rejects.toThrow('repo is required')
    await expect(fetchTry('x', 'a')).rejects.toThrow('repo is required')
  })
})

describe('fetchBranches', () => {
  it('encodes each segment of the repo name and keeps the slashes', async () => {
    const stub = stubFetch({ '/api/dispatch/repos/A/b%20c%23d/branches': ['main'] })
    expect(await fetchBranches('A/b c#d')).toEqual(['main'])
    expect(stub).toHaveBeenCalledWith('/api/dispatch/repos/A/b%20c%23d/branches')
  })
})
