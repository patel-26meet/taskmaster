import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { AwayState } from '@taskmaster/shared'
import { useEffect } from 'react'
import { fetchAway, putAway, subscribe } from '../api/client'

export const AWAY_KEY = ['away'] as const

/** The Away switch: whether it is on, and the flip. An `away` frame (a flip made elsewhere) and a reopened stream keep it current. */
export function useAway() {
  const queryClient = useQueryClient()
  const query = useQuery({ queryKey: AWAY_KEY, queryFn: fetchAway })
  useEffect(
    () =>
      subscribe({
        open: () => void queryClient.invalidateQueries({ queryKey: AWAY_KEY }),
        away: (state: AwayState) => queryClient.setQueryData(AWAY_KEY, state),
      }),
    [queryClient],
  )
  const flip = useMutation({
    mutationFn: (on: boolean) => putAway(on),
    // A read still in flight would put the old state back over the answer of this write.
    onMutate: () => queryClient.cancelQueries({ queryKey: AWAY_KEY }),
    onSuccess: (state) => queryClient.setQueryData(AWAY_KEY, state),
  })
  return { on: query.data?.on ?? false, ready: query.data !== undefined, busy: flip.isPending, failed: flip.isError, set: (on: boolean) => flip.mutate(on) }
}
