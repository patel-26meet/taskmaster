import type { TranscriptPage } from '@taskmaster/shared'
import { vi } from 'vitest'
import { fetchTranscript } from '../api/client'
import { page, rowsOf } from './fixtures'

type Listener = (event: MessageEvent<string>) => void

/** Every stream the code under test has opened since `stubEventSource`, oldest first. */
export const streams: FakeEventSource[] = []

/**
 * The browser's EventSource, which jsdom does not have: it records what is opened and lets a test send it frames and play the
 * parts of the connection (`open`, `fail`, `drop`). Like the real one it is CONNECTING until it opens, and CLOSED once
 * `close()` was called or the browser has given up on it.
 */
export class FakeEventSource {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 2

  readonly url: string
  readyState: number = FakeEventSource.CONNECTING
  private readonly listeners = new Map<string, Listener[]>()

  constructor(url: string) {
    this.url = url
    streams.push(this)
  }

  get closed(): boolean {
    return this.readyState === FakeEventSource.CLOSED
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close(): void {
    this.readyState = FakeEventSource.CLOSED
  }

  /** The names of the frames something is listening for (not the `open` and `error` of the connection itself). */
  get listeningFor(): string[] {
    return [...this.listeners.keys()].filter((type) => type !== 'open' && type !== 'error')
  }

  /** Delivers one frame as the browser does after reading it off the wire: `data` is the JSON text of `payload`. */
  emit(type: string, payload: unknown): void {
    this.emitText(type, JSON.stringify(payload))
  }

  /** Delivers one frame whose data is this text, JSON or not. */
  emitText(type: string, text: string): void {
    if (this.closed) return
    this.dispatch(type, new MessageEvent(type, { data: text }))
  }

  /** The connection is made: the stream is OPEN and the browser fires `open`. */
  open(): void {
    if (this.closed) return
    this.readyState = FakeEventSource.OPEN
    this.dispatch('open', new MessageEvent('open'))
  }

  /** The browser gives up on the stream (an answer that is not a stream, a 502 from the dev proxy for one): CLOSED, then `error`. */
  fail(): void {
    if (this.closed) return
    this.readyState = FakeEventSource.CLOSED
    this.dispatch('error', new MessageEvent('error'))
  }

  /** The connection drops and the browser will reconnect by itself: CONNECTING again, and `error`. */
  drop(): void {
    if (this.closed) return
    this.readyState = FakeEventSource.CONNECTING
    this.dispatch('error', new MessageEvent('error'))
  }

  private dispatch(type: string, event: MessageEvent<string>): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

/** Puts the fake where `new EventSource(...)` finds it. The setup file puts the real global back after each test. */
export function stubEventSource(): void {
  streams.length = 0
  vi.stubGlobal('EventSource', FakeEventSource)
}

/** The stream that was opened last. */
export function latestStream(): FakeEventSource {
  const stream = streams.at(-1)
  if (stream === undefined) throw new Error('nothing has opened an EventSource')
  return stream
}

/** A URL as a route key: its path, then its query parameters sorted, so that their order and encoding do not matter. */
function routeKey(url: string): string {
  const { pathname, searchParams } = new URL(url, 'http://localhost')
  searchParams.sort()
  const query = searchParams.toString()
  return query === '' ? pathname : `${pathname}?${query}`
}

/**
 * Replaces fetch with answers by URL (path and query); any other URL is a 404 like the server's. `routes` is read on every
 * call, so a test can change what the next request gets. An answer that is a promise is waited for, and one that is a function
 * is called for each request (so that each request can take its own time).
 */
export function stubFetch(routes: Record<string, unknown>) {
  const stub = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const key = routeKey(String(input))
    const route = Object.entries(routes).find(([url]) => routeKey(url) === key)
    if (route === undefined) return Response.json({ error: 'not found' }, { status: 404 })
    const answer = route[1]
    return Response.json(await (typeof answer === 'function' ? (answer as () => unknown)() : answer))
  })
  vi.stubGlobal('fetch', stub)
  return stub
}

/** What a test lets the server say of a transcript, and can change between two reads. */
export interface ServedTranscript {
  latest: TranscriptPage
  earlier: Record<number, TranscriptPage>
}

/**
 * Makes `fetchTranscript` answer as the server does: the latest page when it is asked without a cursor, the page `earlier[cursor]` for
 * a cursor (a 404, as the server would give it, for a cursor with no page). The test file has to have mocked `../api/client`
 * (`vi.mock`). Returns what is served; change it to change what the next read gets.
 */
export function serveTranscript(over: Partial<ServedTranscript> = {}): ServedTranscript {
  const served: ServedTranscript = { latest: page(rowsOf('latest', 3)), earlier: {}, ...over }
  vi.mocked(fetchTranscript).mockImplementation(async (id, before) => {
    if (before === undefined) return served.latest
    const found = served.earlier[before]
    if (found === undefined) throw new Error(`GET /api/sessions/${id}/transcript?before=${before} failed: 404`)
    return found
  })
  return served
}
