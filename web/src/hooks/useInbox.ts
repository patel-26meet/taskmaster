import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { DecisionAnswer } from '@taskmaster/shared'
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { answerDecision, fetchInbox, fetchRoute, markSeen, putRoute, releaseDecision, subscribe } from '../api/client'

// The stream is the fast path; this refetch is the net under it, for a frame that was lost.
const REFETCH_MS = 30_000

export const INBOX_KEY = ['inbox'] as const

/** The path and query of a notify url (the server sends an absolute one): the page never leaves its own origin. */
function localTarget(url: unknown): string | null {
  if (typeof url !== 'string') return null
  try {
    const parsed = new URL(url, window.location.href)
    return parsed.pathname + parsed.search
  } catch {
    return null
  }
}

/**
 * Keeps the inbox current from the shared stream (`decision`, `inbox`, a reopened stream, a 30 s timer) and shows a browser
 * notification for each `notify` frame once permission is granted. Mounted once, in App: each call opens a stream of its own.
 */
export function useInboxLive(): void {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: INBOX_KEY })
    const net = setInterval(() => void queryClient.refetchQueries({ queryKey: INBOX_KEY, type: 'active' }, { cancelRefetch: false }), REFETCH_MS)
    let opens = 0
    const stop = subscribe({
      open: () => {
        opens += 1
        if (opens > 1) refresh()
      },
      decision: refresh,
      inbox: refresh,
      notify: (frame) => {
        if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
        const note = new Notification('taskmaster', { body: frame.text, tag: frame.url ?? frame.kind })
        note.onclick = () => {
          window.focus()
          const target = localTarget(frame.url)
          if (target !== null) void navigate(target)
        }
      },
    })
    return () => {
      clearInterval(net)
      stop()
    }
  }, [queryClient, navigate])
}

/** What waits on Meet, with the writes. Queries and writes only: `useInboxLive` keeps them current. */
export function useInbox() {
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: INBOX_KEY, queryFn: fetchInbox })
  const refresh = () => queryClient.invalidateQueries({ queryKey: INBOX_KEY })
  const written = async (write: Promise<void>) => {
    await write
    await refresh()
  }
  return {
    items: query.data ?? [],
    isLoading: query.isPending,
    error: query.error,
    refresh,
    answer: (id: string, answer: DecisionAnswer) => written(answerDecision(id, answer)),
    release: (id: string) => written(releaseDecision(id)),
    seen: (id: string) => written(markSeen(id)),
  }
}

/** Whether a session's decisions are routed to the inbox, and the switch. */
export function useRoute(sessionId: string) {
  const queryClient = useQueryClient()
  const key = ['route', sessionId] as const
  const query = useQuery({ queryKey: key, queryFn: () => fetchRoute(sessionId) })
  const toggle = useMutation({
    mutationFn: (on: boolean) => putRoute(sessionId, on),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: key })
      await queryClient.invalidateQueries({ queryKey: INBOX_KEY })
    },
  })
  return { on: query.data ?? false, ready: query.data !== undefined, set: (on: boolean) => toggle.mutate(on), error: toggle.error }
}
