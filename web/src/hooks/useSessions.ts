import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import type { SessionSummary } from '@taskmaster/shared'
import { useEffect } from 'react'
import { fetchSessions, subscribe } from '../api/client'

// The stream is the fast path; this refetch is the net under it, for a frame that was lost. It runs on a timer of its own and
// not on TanStack's `refetchInterval`: that one starts again from every write to the cache, a frame is a write, and so under a
// steady stream of frames it would never fire.
const REFETCH_MS = 10_000

const sessionsKey = (all: boolean) => ['sessions', all] as const

/** A session outside the workspace has the absolute path of its directory for a repo; one inside has a relative path, or ".". */
export function isOutsideWorkspace(session: SessionSummary): boolean {
  return session.repo.startsWith('/')
}

function withSession(sessions: SessionSummary[], incoming: SessionSummary): SessionSummary[] {
  const index = sessions.findIndex((session) => session.sessionId === incoming.sessionId)
  return index === -1 ? [incoming, ...sessions] : sessions.with(index, incoming)
}

function withoutSession(sessions: SessionSummary[], sessionId: string): SessionSummary[] {
  return sessions.some((session) => session.sessionId === sessionId)
    ? sessions.filter((session) => session.sessionId !== sessionId)
    : sessions
}

/**
 * A list is read at one moment and arrives at a later one, and a frame that came in between can be newer than the list's copy of
 * its session. Per session, the copy with the later `updatedAt` stays (on a tie the list's copy wins: `updatedAt` does not move
 * for every change, and the list is the fresher of the two when a frame was lost). Sessions only the cache has are dropped, so
 * that the list still corrects a `removed` frame that was lost.
 */
function keepNewer(list: SessionSummary[], cached: SessionSummary[] | undefined): SessionSummary[] {
  if (cached === undefined) return list
  const byId = new Map(cached.map((session) => [session.sessionId, session]))
  return list.map((session) => {
    const mine = byId.get(session.sessionId)
    return mine !== undefined && mine.updatedAt > session.updatedAt ? mine : session
  })
}

/**
 * The sessions of the board: the list from GET /api/sessions (with `?all=true` for all of them), kept current by the live
 * stream. A `session` frame replaces the session with that id or adds it; a `removed` frame drops it. While only the
 * workspace is shown, a frame for a session outside it is ignored. The list that was on screen stays there while the other
 * one loads. The list is read again every 10 s, and whenever the stream opens again after a failure.
 */
export function useSessions(all: boolean) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: sessionsKey(all),
    queryFn: async () => keepNewer(await fetchSessions(all), queryClient.getQueryData<SessionSummary[]>(sessionsKey(all))),
    placeholderData: keepPreviousData,
  })

  useEffect(() => {
    // `current` is undefined until the list has loaded; a frame that comes before that has nothing to merge into and changes
    // nothing, and the refetch makes up for it.
    const merge = (update: (sessions: SessionSummary[]) => SessionSummary[]) =>
      queryClient.setQueryData<SessionSummary[]>(sessionsKey(all), (current) => current && update(current))

    // `cancelRefetch: false`: a refetch that is still on its way (the last tick's, a reopen's) is left to finish, not cancelled and
    // started over by every tick, which with a slow API would keep any list from ever arriving.
    const net = setInterval(
      () => void queryClient.refetchQueries({ queryKey: sessionsKey(all), type: 'active' }, { cancelRefetch: false }),
      REFETCH_MS,
    )
    let opens = 0
    const stop = subscribe({
      // The first open is the stream starting, which the list that is loading covers; every later one follows a failure, and the
      // frames of the gap are lost.
      open: () => {
        opens += 1
        if (opens > 1) void queryClient.invalidateQueries({ queryKey: sessionsKey(all) })
      },
      session: (incoming) => {
        if (!all && isOutsideWorkspace(incoming)) return
        merge((sessions) => withSession(sessions, incoming))
      },
      removed: (sessionId) => merge((sessions) => withoutSession(sessions, sessionId)),
    })

    return () => {
      clearInterval(net)
      stop()
    }
  }, [queryClient, all])

  return query
}
