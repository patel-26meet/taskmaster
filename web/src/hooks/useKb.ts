import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { KbSearchHit } from '@taskmaster/shared'
import { useEffect } from 'react'
import {
  confirmKbNote,
  fetchKb,
  fetchKbScorecard,
  fetchKbSearch,
  type KbFilter,
  type KbPatch,
  patchKbNote,
  promoteKbNote,
  retireKbNote,
  subscribe,
} from '../api/client'

// The stream is the fast path; this refetch is the net under it, for a frame that was lost.
const REFETCH_MS = 30_000

/** Every knowledge-base query (the list, the searches) is under this key, so one frame refreshes what is on screen. */
export const KB_KEY = ['kb'] as const

/** Keeps every knowledge-base query current: a `kb` frame, a stream that opens again, and a 30 s timer read them again. Mounted once, in App. */
export function useKbLive(): void {
  const queryClient = useQueryClient()
  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: KB_KEY })
    const net = setInterval(() => void queryClient.refetchQueries({ queryKey: KB_KEY, type: 'active' }, { cancelRefetch: false }), REFETCH_MS)
    let opens = 0
    const stop = subscribe({
      open: () => {
        opens += 1
        if (opens > 1) refresh()
      },
      kb: refresh,
    })
    return () => {
      clearInterval(net)
      stop()
    }
  }, [queryClient])
}

/** The notes that answer `q` (best first, with scores); nothing is asked while `q` is blank. */
export function useKbSearch(q: string, repo?: string) {
  const text = q.trim()
  return useQuery({ queryKey: [...KB_KEY, 'search', text, repo ?? null], queryFn: () => fetchKbSearch(text, repo), enabled: text !== '' })
}

/**
 * The notes of the knowledge base under a filter, with the writes. A write answers with what the server said (a rejected one throws its
 * message) and has the queries read again before it returns. Queries only: `useKbLive` keeps them current.
 */
export function useKb(filter: KbFilter = {}) {
  const queryClient = useQueryClient()
  const list = useQuery({ queryKey: [...KB_KEY, 'list', filter], queryFn: () => fetchKb(filter) })
  const scorecard = useQuery({ queryKey: [...KB_KEY, 'scorecard'], queryFn: fetchKbScorecard })

  const written = async <T,>(write: Promise<T>): Promise<T> => {
    const result = await write
    await queryClient.invalidateQueries({ queryKey: KB_KEY })
    return result
  }

  return {
    notes: list.data?.notes ?? [],
    invalid: list.data?.invalid ?? [],
    staleBefore: list.data?.staleBefore ?? null,
    scores: new Map((scorecard.data ?? []).map((score) => [score.id, score])),
    isLoading: list.isPending,
    error: list.error,
    search: (q: string, repo?: string): Promise<KbSearchHit[]> => fetchKbSearch(q, repo),
    update: (id: string, patch: KbPatch) => written(patchKbNote(id, patch)),
    confirm: (id: string) => written(confirmKbNote(id)),
    retire: (id: string) => written(retireKbNote(id)),
    promote: (id: string) => written(promoteKbNote(id)),
  }
}
