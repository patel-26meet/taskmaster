import { useQuery } from '@tanstack/react-query'
import type { GlossaryMatch } from '@taskmaster/shared'
import { type ReactNode, useEffect, useState } from 'react'
import { fetchTry } from '../../api/client'
import { GLOSSARY_KEY } from '../../hooks/useGlossary'
import { groupBySpan } from '../../lib/glossary'
import { Alert } from '../Alert'
import { Textarea } from '../ui/textarea'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { RepoSelect } from './RepoSelect'

const DEBOUNCE_MS = 300

function Highlighted({ text, matches }: { text: string; matches: GlossaryMatch[] }) {
  const parts: ReactNode[] = []
  let cursor = 0
  for (const group of groupBySpan(matches)) {
    if (group.start < cursor) continue
    if (group.start > cursor) parts.push(text.slice(cursor, group.start))
    parts.push(
      <Tooltip key={`${group.start}-${group.end}`}>
        <TooltipTrigger asChild>
          <mark tabIndex={0} className="bg-state-working/25 px-0.5 text-foreground">
            {text.slice(group.start, group.end)}
          </mark>
        </TooltipTrigger>
        <TooltipContent className="flex-col items-start">
          {group.matches.map((match) => (
            <span key={match.slug}>
              {match.term}: {match.infer}
            </span>
          ))}
        </TooltipContent>
      </Tooltip>,
    )
    cursor = group.end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return <p className="rounded-md border bg-card px-3 py-2 text-sm/relaxed whitespace-pre-wrap">{parts}</p>
}

function Result({ repo, text }: { repo: string; text: string }) {
  const found = useQuery({ queryKey: [...GLOSSARY_KEY, 'try', repo, text], queryFn: () => fetchTry(repo, text) })
  if (found.isError) return <Alert>Could not try the sentence: {found.error.message}</Alert>
  if (found.data === undefined) return <p className="text-sm text-muted-foreground">Looking…</p>
  return (
    <>
      <Highlighted text={text} matches={found.data} />
      {found.data.length === 0 ? (
        <p className="text-sm text-muted-foreground">The glossary knows none of these words.</p>
      ) : (
        <ul aria-label="Matches" className="flex flex-col gap-1">
          {found.data.map((match) => (
            <li key={`${match.slug}-${match.start}`} className="flex flex-wrap items-baseline gap-x-2 text-sm">
              <span className="font-medium">{match.term}</span>
              <span className="font-mono text-2xs text-muted-foreground">{match.slug}</span>
              <span className="text-secondary-foreground">{match.infer}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

/** A sentence typed in, with the words the glossary knows marked, as a session in the chosen repo would be given them. */
export function TrySentence() {
  const [repo, setRepo] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [settled, setSettled] = useState('')

  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [text])

  return (
    <RepoSelect value={repo} onChange={setRepo}>
      {(chosen) => (
        <>
          <Textarea aria-label="Sentence to try" placeholder="Type a sentence, as you would to a session" value={text} onChange={(event) => setText(event.target.value)} />
          {settled.trim() === '' ? null : <Result repo={chosen ?? ''} text={settled} />}
        </>
      )}
    </RepoSelect>
  )
}
