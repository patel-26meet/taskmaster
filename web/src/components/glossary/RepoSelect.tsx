import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId } from 'react'
import { fetchRenderAll } from '../../api/client'
import { GLOSSARY_KEY } from '../../hooks/useGlossary'
import { repoName } from '../../lib/glossary'
import { Alert } from '../Alert'

interface RepoSelectProps {
  /** The repo chosen, as the render names it ("." for the workspace root, "" for outside); the first repo until one is chosen. */
  value: string | null
  onChange: (repo: string) => void
  children: (repo: string | null) => ReactNode
}

/** A select of the repos the glossary names (from `render/all`), and what to show for the one chosen (nothing before the list is in). */
export function RepoSelect({ value, onChange, children }: RepoSelectProps) {
  const id = useId()
  const all = useQuery({ queryKey: [...GLOSSARY_KEY, 'render-all'], queryFn: fetchRenderAll })
  const repos = all.data?.map((render) => render.repo) ?? []
  const chosen = value ?? repos[0] ?? null

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <label htmlFor={id} className="text-xs font-medium text-secondary-foreground">
          Repo
        </label>
        <select
          id={id}
          value={chosen ?? ''}
          onChange={(event) => onChange(event.target.value)}
          className="h-7 border border-term-line bg-term-panel px-2 font-mono text-xs text-term-fg transition-colors duration-120 ease-out focus-visible:border-term-line-hi"
        >
          {repos.map((repo) => (
            <option key={repo} value={repo}>
              {repoName(repo)}
            </option>
          ))}
        </select>
      </div>
      {all.isError ? <Alert>Could not load the repos: {all.error.message}</Alert> : null}
      {chosen === null ? null : children(chosen)}
    </div>
  )
}
