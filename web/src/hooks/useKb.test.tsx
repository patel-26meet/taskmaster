import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { subscribe } from '../api/client'
import { latestStream, stubEventSource, stubFetch } from '../test/fakes'
import { kbNote } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { useKb, useKbLive } from './useKb'

function renderKb() {
  const client = testQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook(
    () => {
      useKbLive()
      return useKb()
    },
    { wrapper },
  )
}

const calls = (stub: ReturnType<typeof stubFetch>, path: string) => stub.mock.calls.filter(([url]) => String(url) === path).length
const ID = '01JZ0000000000000000000KB1'

beforeEach(() => stubEventSource())

describe('useKb', () => {
  it('loads the scorecard by note id', async () => {
    const score = { id: 'n1', shown: 3, opened: 1, confirmed: 0, lastOpenedAt: null, flags: [] }
    stubFetch({ '/api/kb': { notes: [kbNote()], invalid: [], staleBefore: 5 }, '/api/kb/scorecard': { scores: [score] } })
    const { result } = renderKb()
    await waitFor(() => expect(result.current.scores.get('n1')).toEqual(score))
  })

  it('loads the notes, the invalid files and staleBefore', async () => {
    stubFetch({ '/api/kb': { notes: [kbNote()], invalid: [{ file: 'bad.json', error: 'no title' }], staleBefore: 5 } })
    const { result } = renderKb()
    expect(result.current.isLoading).toBe(true)
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.notes).toHaveLength(1)
    expect(result.current.invalid).toEqual([{ file: 'bad.json', error: 'no title' }])
    expect(result.current.staleBefore).toBe(5)
  })

  it('reads again when a kb frame arrives', async () => {
    const routes: Record<string, unknown> = { '/api/kb': { notes: [], invalid: [], staleBefore: 5 } }
    const fetchStub = stubFetch(routes)
    const { result } = renderKb()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(latestStream().listeningFor.toSorted()).toEqual(['kb', 'ping'])

    routes['/api/kb'] = { notes: [kbNote()], invalid: [], staleBefore: 5 }
    act(() => latestStream().emit('kb', { notes: 1, latest: null }))

    await waitFor(() => expect(result.current.notes).toHaveLength(1))
    expect(calls(fetchStub, '/api/kb')).toBe(2)
  })

  it('confirm and retire post to the routes and read again', async () => {
    const fetchStub = stubFetch({
      '/api/kb': { notes: [kbNote()], invalid: [], staleBefore: 5 },
      [`/api/kb/${ID}/confirm`]: kbNote(),
      [`/api/kb/${ID}/retire`]: kbNote({ status: 'retired' }),
    })
    const { result } = renderKb()
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(() => result.current.confirm(ID))
    await act(() => result.current.retire(ID))

    const posts = fetchStub.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url))
    expect(posts).toEqual([`/api/kb/${ID}/confirm`, `/api/kb/${ID}/retire`])
    expect(calls(fetchStub, '/api/kb')).toBe(3)
  })

  it('a promote the server turns down throws its message', async () => {
    stubFetch({ '/api/kb': { notes: [], invalid: [], staleBefore: 5 } })
    const { result } = renderKb()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: `note ${ID} is retired, not active` }, { status: 409 })))

    await expect(result.current.promote(ID)).rejects.toThrow('is retired, not active')
  })

  it('refetches every 30 s as a net under the stream', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const fetchStub = stubFetch({ '/api/kb': { notes: [], invalid: [], staleBefore: 5 } })
    renderKb()
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(calls(fetchStub, '/api/kb')).toBe(1)
    await act(() => vi.advanceTimersByTimeAsync(30_000))
    expect(calls(fetchStub, '/api/kb')).toBe(2)
  })

  it('a page hook mounted while another subscription holds the stream open refetches on the next reopen', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const fetchStub = stubFetch({ '/api/kb': { notes: [], invalid: [], staleBefore: 5 } })
    const client = testQueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const stop = subscribe({ session: () => undefined })
    act(() => latestStream().open())
    renderHook(() => { useKbLive(); return useKb() }, { wrapper })
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(calls(fetchStub, '/api/kb')).toBe(1)

    act(() => latestStream().fail())
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    act(() => latestStream().open())
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(calls(fetchStub, '/api/kb')).toBe(2)
    stop()
  })
})
