import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { GlossaryEntry } from '@taskmaster/shared'
import { useEffect } from 'react'
import { approveProposal, fetchGlossary, fetchProposals, rejectProposal, putEntry, retireEntry, subscribe } from '../api/client'

// The stream is the fast path; this refetch is the net under it, for a frame that was lost (a timer of its own, as in useSessions).
const REFETCH_MS = 30_000

/** Every glossary query (the list, the proposals, the renders, the tries) is under this key, so one frame refreshes what is on screen. */
export const GLOSSARY_KEY = ['glossary'] as const
const entriesKey = [...GLOSSARY_KEY, 'entries'] as const
const proposalsKey = [...GLOSSARY_KEY, 'proposals'] as const

/**
 * Keeps every glossary query current: a `glossary` frame, the stream opening again after a failure, and a 30 s timer all read them
 * again. Mounted once, in App: each call opens a stream of its own.
 */
export function useGlossaryLive(): void {
  const queryClient = useQueryClient()
  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: GLOSSARY_KEY })
    const net = setInterval(
      () => void queryClient.refetchQueries({ queryKey: GLOSSARY_KEY, type: 'active' }, { cancelRefetch: false }),
      REFETCH_MS,
    )
    let opens = 0
    const stop = subscribe({
      open: () => {
        opens += 1
        if (opens > 1) refresh()
      },
      glossary: refresh,
    })
    return () => {
      clearInterval(net)
      stop()
    }
  }, [queryClient])
}

/**
 * The glossary of the board: its entries (retired ones too), the files that did not parse, and the proposals, with the writes. The
 * writes answer with what the server said (a rejected one throws its message) and have the queries read again before they return.
 * Queries only: `useGlossaryLive` keeps them current.
 */
export function useGlossary() {
  const queryClient = useQueryClient()
  const entries = useQuery({ queryKey: entriesKey, queryFn: fetchGlossary })
  const proposals = useQuery({ queryKey: proposalsKey, queryFn: fetchProposals })

  const written = async <T,>(write: Promise<T>): Promise<T> => {
    const result = await write
    await queryClient.invalidateQueries({ queryKey: GLOSSARY_KEY })
    return result
  }

  return {
    entries: entries.data?.entries ?? [],
    invalid: entries.data?.invalid ?? [],
    proposals: proposals.data ?? [],
    isLoading: entries.isPending || proposals.isPending,
    entriesLoading: entries.isPending || (entries.isFetching && (entries.data?.entries.length ?? 0) === 0),
    error: entries.error ?? proposals.error,
    save: (entry: GlossaryEntry) => written(putEntry(entry)),
    retire: (slug: string) => written(retireEntry(slug)),
    approve: (file: string, edits?: Partial<GlossaryEntry>) => written(approveProposal(file, edits)),
    reject: (file: string, reason?: string) => written(rejectProposal(file, reason)),
  }
}
