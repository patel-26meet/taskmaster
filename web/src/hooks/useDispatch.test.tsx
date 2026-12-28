import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { latestStream, stubEventSource, stubFetch } from '../test/fakes'
import { dispatch } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { startDispatch, useDispatch, useDispatchLive, useDispatches, useRepos } from './useDispatch'

function wrapperOf(client = testQueryClient()) {
  return ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => stubEventSource())

describe('useDispatches', () => {
  it('is undefined until the list is read, then the list', async () => {
    stubFetch({ '/api/dispatch': [dispatch()] })
    const { result } = renderHook(() => useDispatches(), { wrapper: wrapperOf() })
    expect(result.current).toBeUndefined()
    await waitFor(() => expect(result.current).toHaveLength(1))
  })

  it('useDispatch picks one by id', async () => {
    stubFetch({ '/api/dispatch': [dispatch(), dispatch({ id: 'dsp2' })] })
    const { result } = renderHook(() => useDispatch('dsp2'), { wrapper: wrapperOf() })
    await waitFor(() => expect(result.current?.id).toBe('dsp2'))
  })

  it('useRepos reads the repo picker', async () => {
    stubFetch({ '/api/dispatch/repos': [{ repo: 'Backend/x', dir: '/w/Backend/x', base: 'main' }] })
    const { result } = renderHook(() => useRepos(), { wrapper: wrapperOf() })
    await waitFor(() => expect(result.current).toEqual([{ repo: 'Backend/x', dir: '/w/Backend/x', base: 'main' }]))
  })
})

describe('useDispatchLive', () => {
  it('replaces the list with each dispatch frame', async () => {
    stubFetch({ '/api/dispatch': [dispatch()] })
    const client = testQueryClient()
    function Live() {
      useDispatchLive()
      return null
    }
    render(<QueryClientProvider client={client}><Live /></QueryClientProvider>)
    const { result } = renderHook(() => useDispatches(), { wrapper: wrapperOf(client) })
    await waitFor(() => expect(result.current).toHaveLength(1))
    act(() => latestStream().emit('dispatch', [dispatch({ status: 'failed' }), dispatch({ id: 'dsp2' })]))
    await waitFor(() => expect(result.current).toHaveLength(2))
    expect(result.current?.[0].status).toBe('failed')
  })
})

describe('startDispatch', () => {
  it('posts the body and returns the dispatch', async () => {
    const fetchStub = stubFetch({ '/api/dispatch': dispatch() })
    const body = { title: 't', repo: 'Backend/x', brief: 'b', route: 'auto' as const }
    expect((await startDispatch(body)).id).toBe('dsp1')
    const [, init] = fetchStub.mock.calls[0]
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual(body)
  })
})
