import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { latestStream, stubEventSource, stubFetch } from '../test/fakes'
import { glossaryEntry, glossaryProposal } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { useGlossary, useGlossaryLive } from './useGlossary'

function renderGlossary() {
  const client = testQueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook(
    () => {
      useGlossaryLive()
      return useGlossary()
    },
    { wrapper },
  )
}

const calls = (stub: ReturnType<typeof stubFetch>, path: string) => stub.mock.calls.filter(([url]) => String(url).startsWith(path)).length

beforeEach(() => {
  stubEventSource()
})

describe('useGlossary', () => {
  it('loads the entries, the invalid files and the proposals', async () => {
    const fetchStub = stubFetch({
      '/api/glossary?includeRetired=true': { entries: [glossaryEntry()], invalid: [{ file: 'bad.json', error: 'missing term' }] },
      '/api/glossary/proposals': [glossaryProposal()],
    })

    const { result } = renderGlossary()

    expect(result.current.isLoading).toBe(true)
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.entries.map((entry) => entry.slug)).toEqual(['club-together'])
    expect(result.current.invalid).toEqual([{ file: 'bad.json', error: 'missing term' }])
    expect(result.current.proposals.map((proposal) => proposal.slug)).toEqual(['replica'])
    expect(fetchStub).toHaveBeenCalledWith('/api/glossary?includeRetired=true')
  })

  it('reads again when a glossary frame arrives', async () => {
    const routes: Record<string, unknown> = { '/api/glossary?includeRetired=true': { entries: [], invalid: [] }, '/api/glossary/proposals': [] }
    const fetchStub = stubFetch(routes)
    const { result } = renderGlossary()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(latestStream().listeningFor.toSorted()).toEqual(['glossary', 'ping'])

    routes['/api/glossary/proposals'] = [glossaryProposal()]
    act(() => latestStream().emit('glossary', { entries: 0, proposals: 1 }))

    await waitFor(() => expect(result.current.proposals).toHaveLength(1))
    expect(calls(fetchStub, '/api/glossary/proposals')).toBe(2)
  })

  it('approve posts to the route of the file and reads again', async () => {
    const routes: Record<string, unknown> = {
      '/api/glossary?includeRetired=true': { entries: [], invalid: [] },
      '/api/glossary/proposals': [glossaryProposal()],
      '/api/glossary/proposals/replica-01JZ0000000000000000000000/approve': glossaryEntry({ slug: 'replica' }),
    }
    const fetchStub = stubFetch(routes)
    const { result } = renderGlossary()
    await waitFor(() => expect(result.current.proposals).toHaveLength(1))
    routes['/api/glossary/proposals'] = []

    await act(() => result.current.approve('replica-01JZ0000000000000000000000', { meaning: 'edited' }))

    const post = fetchStub.mock.calls.find(([url]) => String(url).endsWith('/approve'))
    expect(post?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ edits: { meaning: 'edited' } }) })
    await waitFor(() => expect(result.current.proposals).toHaveLength(0))
  })

  it('a save the server turns down throws its message', async () => {
    stubFetch({ '/api/glossary?includeRetired=true': { entries: [], invalid: [] }, '/api/glossary/proposals': [] })
    const { result } = renderGlossary()
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'meaning must be a non-empty string' }, { status: 400 })))

    await expect(result.current.save(glossaryEntry())).rejects.toThrow('meaning must be a non-empty string')
  })

  it('refetches every 30 s as a net under the stream', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const fetchStub = stubFetch({ '/api/glossary?includeRetired=true': { entries: [], invalid: [] }, '/api/glossary/proposals': [] })
    renderGlossary()
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(calls(fetchStub, '/api/glossary/proposals')).toBe(1)

    await act(() => vi.advanceTimersByTimeAsync(30_000))

    expect(calls(fetchStub, '/api/glossary/proposals')).toBe(2)
  })
})
