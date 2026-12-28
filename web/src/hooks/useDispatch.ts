import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Dispatch, RepoGroup, RepoSuggestRequest, RepoSuggestions } from '@taskmaster/shared'
import { useEffect, useState } from 'react'
import { deleteGroup, fetchBranches, fetchDispatches, fetchGroups, fetchRepos, putBase, saveGroup, subscribe, suggestRepos, type RepoChoice } from '../api/client'

export { replyDispatch, startDispatch, stopDispatch } from '../api/client'

export const DISPATCH_KEY = ['dispatch'] as const
export const REPOS_KEY = ['dispatch', 'repos'] as const
export const GROUPS_KEY = ['dispatch', 'groups'] as const

/** Keeps the list current from the `dispatch` frame, and reads it again when the stream reopens. Mounted once, in App. */
export function useDispatchLive(): void {
  const queryClient = useQueryClient()
  useEffect(() => {
    let opens = 0
    return subscribe({
      open: () => {
        opens += 1
        if (opens > 1) void queryClient.invalidateQueries({ queryKey: DISPATCH_KEY })
      },
      dispatch: (all) => queryClient.setQueryData<Dispatch[]>(DISPATCH_KEY, all),
    })
  }, [queryClient])
}

/** Every started piece of work, newest first as the server sends it; undefined until the first read. */
export function useDispatches(): Dispatch[] | undefined {
  return useQuery({ queryKey: DISPATCH_KEY, queryFn: fetchDispatches }).data
}

export function useDispatch(id: string): Dispatch | undefined {
  return useDispatches()?.find((dispatch) => dispatch.id === id)
}

export function useRepos(): RepoChoice[] | undefined {
  return useQuery({ queryKey: REPOS_KEY, queryFn: fetchRepos, staleTime: 60_000 }).data
}

const SUGGEST_DELAY_MS = 500

/** The repos the server suggests for what is typed so far, asked once typing rests; null while off, empty or not answered yet. */
export function useRepoSuggestions(request: RepoSuggestRequest, enabled: boolean): RepoSuggestions | null {
  const { title = '', brief = '', ticket } = request
  const [found, setFound] = useState<RepoSuggestions | null>(null)
  const asking = enabled && (title.trim() !== '' || brief.trim() !== '' || ticket !== undefined)
  useEffect(() => {
    if (!asking) return
    let live = true
    const timer = setTimeout(() => {
      suggestRepos({ title, brief, ...(ticket === undefined ? {} : { ticket }) }).then((out) => { if (live) setFound(out) }, () => { if (live) setFound(null) })
    }, SUGGEST_DELAY_MS)
    return () => { live = false; clearTimeout(timer) }
  }, [asking, title, brief, ticket])
  return asking ? found : null
}

export function useGroups(): RepoGroup[] | undefined {
  return useQuery({ queryKey: GROUPS_KEY, queryFn: fetchGroups }).data
}

/** The branches a repo's prod branch can be picked from; read only while a pick is needed. */
export function useBranches(repo: string, enabled: boolean): string[] | undefined {
  return useQuery({ queryKey: [...REPOS_KEY, repo, 'branches'], queryFn: () => fetchBranches(repo), enabled }).data
}

export function useGroupActions() {
  const queryClient = useQueryClient()
  const refresh = () => queryClient.invalidateQueries({ queryKey: GROUPS_KEY })
  return {
    save: async (name: string, repos: string[]) => { await saveGroup(name, repos); await refresh() },
    remove: async (slug: string) => { await deleteGroup(slug); await refresh() },
  }
}

export function useSetBase() {
  const queryClient = useQueryClient()
  return async (repo: string, branch: string) => {
    await putBase(repo, branch)
    await queryClient.invalidateQueries({ queryKey: REPOS_KEY, exact: true })
  }
}
