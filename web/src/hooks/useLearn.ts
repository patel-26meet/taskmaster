import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { fetchLearn, mergeLesson, rejectLesson, restoreLesson, runLearn, subscribe } from '../api/client'
import { GLOSSARY_KEY } from './useGlossary'

// Under the glossary key, so a glossary frame and the 30 s net read it again too.
const learnKey = [...GLOSSARY_KEY, 'learn'] as const
const POLL_MS = 3_000

/** The learner's lessons and last run. Queries only: `useLearnLive` keeps the Learning tab current. */
export function useLearnState() {
  const state = useQuery({ queryKey: learnKey, queryFn: fetchLearn, refetchInterval: (query) => (query.state.data?.running === true ? POLL_MS : false) })
  return { state: state.data, error: state.error, isLoading: state.isPending }
}

/** A `learn` frame, or the stream opening again, reads the state again. Mounted where the Learning tab is. */
export function useLearnLive(): void {
  const queryClient = useQueryClient()
  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: learnKey })
    let opens = 0
    return subscribe({
      open: () => {
        opens += 1
        if (opens > 1) refresh()
      },
      learn: refresh,
    })
  }, [queryClient])
}

/** The writes of a lesson; each has every glossary query (proposals included) read again before it returns. */
export function useLessonActions() {
  const queryClient = useQueryClient()
  const written = async <T,>(write: Promise<T>): Promise<T> => {
    const result = await write
    await queryClient.invalidateQueries({ queryKey: GLOSSARY_KEY })
    return result
  }
  return {
    run: () => written(runLearn()),
    notARule: (id: string) => written(rejectLesson(id)),
    restore: (id: string) => written(restoreLesson(id)),
    merge: (id: string, slug: string, meaning?: string) => written(mergeLesson(id, slug, meaning)),
  }
}
