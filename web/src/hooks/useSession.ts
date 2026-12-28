import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SessionSummary } from '@taskmaster/shared'
import { useEffect, useState } from 'react'
import { fetchSession, subscribe } from '../api/client'

const sessionKey = (id: string) => ['session', id] as const

export interface LiveSession {
  /** The session as last read or sent over the stream; undefined until the first read has finished. */
  session: SessionSummary | undefined
  /** Why reading the session failed, when it did (a copy that was read before stays in `session`). */
  error: Error | null
  /** The server has dropped the session: `session` is how it was, and nothing more is read of it, or taken from the stream. */
  removed: boolean
  /** How many times the stream has opened again after a failure. The frames of the gap are lost, so whoever holds more than the session reads it again. */
  reconnects: number
}

/**
 * Session `id`, live: read from GET /api/sessions/:id, and kept current by the `session` frames of the event stream. The copy with
 * the later `updatedAt` stays when a frame and an answer meet (on a tie the answer wins: `updatedAt` does not move for every change,
 * and a read is the fresher of the two after the stream was lost). The session is read again whenever the stream opens again after a
 * failure. When the server drops the session (a `removed` frame) the session stays as it was, the query stops, and the stream is let
 * go: a frame for it can no longer bring it back. Given another id it starts over.
 */
export function useSession(id: string): LiveSession {
  const queryClient = useQueryClient()
  // Each is the state of one id, and is taken for nothing of any other.
  const [droppedId, setDroppedId] = useState<string | null>(null)
  const [reopened, setReopened] = useState({ id, count: 0 })
  const removed = droppedId === id

  const query = useQuery({
    queryKey: sessionKey(id),
    enabled: !removed,
    queryFn: async () => {
      const read = await fetchSession(id)
      const held = queryClient.getQueryData<SessionSummary>(sessionKey(id))
      return held !== undefined && held.updatedAt > read.updatedAt ? held : read
    },
  })

  useEffect(() => {
    if (removed) return // the session is gone: nothing more is wanted of the stream
    let opens = 0
    return subscribe({
      open: () => {
        opens += 1
        if (opens === 1) return // the first time is the stream starting, which what is being read covers
        void queryClient.invalidateQueries({ queryKey: sessionKey(id) })
        setReopened((current) => ({ id, count: (current.id === id ? current.count : 0) + 1 }))
      },
      session: (frame) => {
        if (frame.sessionId === id) queryClient.setQueryData(sessionKey(id), frame)
      },
      removed: (sessionId) => {
        if (sessionId === id) setDroppedId(id)
      },
    })
  }, [id, queryClient, removed])

  return { session: query.data, error: query.error, removed, reconnects: reopened.id === id ? reopened.count : 0 }
}
