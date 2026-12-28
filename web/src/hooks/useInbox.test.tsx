import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { latestStream, streams, stubEventSource, stubFetch } from '../test/fakes'
import { inboxItem } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { useInbox, useInboxLive } from './useInbox'

function Live() {
  useInboxLive()
  return <p>{useLocation().pathname}</p>
}

function mount() {
  return render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter>
        <Live />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => stubEventSource())

describe('useInbox', () => {
  it('lists the inbox and writes only (no stream of its own)', async () => {
    stubFetch({ '/api/inbox': [inboxItem()] })
    const client = testQueryClient()
    const { result } = renderHook(() => useInbox(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>
          <MemoryRouter>{children}</MemoryRouter>
        </QueryClientProvider>
      ),
    })

    await waitFor(() => expect(result.current.items).toHaveLength(1))
    expect(streams).toHaveLength(0)
  })
})

describe('useInboxLive', () => {
  it('reads the inbox again on a decision frame and an inbox frame', async () => {
    const fetchStub = stubFetch({ '/api/inbox': [] })
    const client = testQueryClient()
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Live />
          <Reader />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    const reads = () => fetchStub.mock.calls.filter(([url]) => String(url) === '/api/inbox').length
    await waitFor(() => expect(reads()).toBe(1))

    act(() => latestStream().emit('decision', { pending: 1 }))
    await waitFor(() => expect(reads()).toBe(2))
    act(() => latestStream().emit('inbox', { count: 2 }))
    await waitFor(() => expect(reads()).toBe(3))
    expect(streams).toHaveLength(1)
  })

  it('shows a browser notification for a notify frame once permission is granted, and its click goes to the url', async () => {
    stubFetch({ '/api/inbox': [] })
    const made: { title: string; options: NotificationOptions; onclick: (() => void) | null }[] = []
    class FakeNotification {
      static permission = 'granted'
      onclick: (() => void) | null = null
      constructor(title: string, options: NotificationOptions) {
        made.push(Object.assign(this, { title, options }))
      }
    }
    vi.stubGlobal('Notification', FakeNotification)
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {})
    mount()

    act(() => latestStream().emit('notify', { kind: 'permission', text: 'Allow Bash?', at: 1, url: '/inbox?item=d1' }))

    expect(made).toHaveLength(1)
    expect(made[0].options.body).toBe('Allow Bash?')
    expect(made[0].options.tag).toBe('/inbox?item=d1')
    act(() => made[0].onclick?.())
    expect(focus).toHaveBeenCalled()
    expect(await screen.findByText('/inbox')).toBeInTheDocument()
  })

  it('tags a notification with its kind when the frame has no url', () => {
    stubFetch({ '/api/inbox': [] })
    const made: NotificationOptions[] = []
    class FakeNotification {
      static permission = 'granted'
      constructor(_title: string, options: NotificationOptions) {
        made.push(options)
      }
    }
    vi.stubGlobal('Notification', FakeNotification)
    mount()
    act(() => latestStream().emit('notify', { kind: 'usageLimit', text: 'x', at: 1 }))
    expect(made[0].tag).toBe('usageLimit')
  })

  it('opens the path of an absolute url, and ignores one that is garbage', async () => {
    stubFetch({ '/api/inbox': [] })
    const made: { onclick: (() => void) | null }[] = []
    class FakeNotification {
      static permission = 'granted'
      onclick: (() => void) | null = null
      constructor() {
        made.push(this)
      }
    }
    vi.stubGlobal('Notification', FakeNotification)
    vi.spyOn(window, 'focus').mockImplementation(() => {})
    mount()

    act(() => latestStream().emit('notify', { kind: 'permission', text: 'a', at: 1, url: 'http://localhost:5173/inbox?item=d1' }))
    act(() => made[0].onclick?.())
    expect(await screen.findByText('/inbox')).toBeInTheDocument()

    act(() => latestStream().emit('notify', { kind: 'permission', text: 'b', at: 2, url: 'http://[bad' }))
    expect(() => act(() => made[1].onclick?.())).not.toThrow()
    expect(screen.getByText('/inbox')).toBeInTheDocument()
  })

  it('shows nothing when permission is not granted', () => {
    stubFetch({ '/api/inbox': [] })
    const ctor = vi.fn()
    vi.stubGlobal('Notification', Object.assign(ctor, { permission: 'default' }))
    mount()
    act(() => latestStream().emit('notify', { kind: 'permission', text: 'x', at: 1, url: '/inbox' }))
    expect(ctor).not.toHaveBeenCalled()
  })
})

function Reader() {
  useInbox()
  return null
}
