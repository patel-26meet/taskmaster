import { useQuery } from '@tanstack/react-query'
import type { GlossaryRender } from '@taskmaster/shared'
import { useState } from 'react'
import { fetchRender, fetchRules } from '../../api/client'
import { GLOSSARY_KEY } from '../../hooks/useGlossary'
import { cn } from '../../lib/utils'
import { Alert } from '../Alert'
import { ScrollArea } from '../ui/scroll-area'
import { RepoSelect } from './RepoSelect'

const CAP = 9_500
const WARN_AT = 8_000

/** The size of a block against the cap: amber from 8,000, red when something was cut. */
export function RenderSize({ render }: { render: GlossaryRender }) {
  const tone = render.overCap ? 'red' : render.bytes >= WARN_AT ? 'amber' : 'ok'
  return (
    <div className="flex flex-col gap-1.5">
      <p
        data-tone={tone}
        className={cn('font-mono text-xs tabular-nums', tone === 'red' && 'text-destructive', tone === 'amber' && 'text-state-waiting', tone === 'ok' && 'text-muted-foreground')}
      >
        {render.bytes.toLocaleString('en-US')} / {CAP.toLocaleString('en-US')}
      </p>
      {render.overCap ? (
        <p role="alert" className="text-xs text-destructive">
          Over the cap: {render.omitted.length} omitted
          {render.omitted.length === 0 ? null : (
            <>
              {': '}
              <span className="font-mono">{render.omitted.join(', ')}</span>
            </>
          )}
        </p>
      ) : null}
    </div>
  )
}

/** The rules of the repo's block, longest first: a rule is never cut, so these are what a new rule has to fit beside. */
export function RuleSizes({ repo }: { repo: string }) {
  const rules = useQuery({ queryKey: [...GLOSSARY_KEY, 'rules', repo], queryFn: () => fetchRules(repo) })
  if (rules.data === undefined || rules.data.length === 0) return null
  return (
    <section aria-label="Rules by size">
      <h3 className="mb-1 text-xs font-semibold">Rules, longest first</h3>
      <ul className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 font-mono text-xs tabular-nums">
        {rules.data.map((rule) => (
          <li key={rule.slug} className="contents">
            <span className="break-words">{rule.slug}</span>
            <span className="text-right text-muted-foreground">{rule.chars.toLocaleString('en-US')} chars</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function Preview({ repo }: { repo: string }) {
  const render = useQuery({ queryKey: [...GLOSSARY_KEY, 'render', repo], queryFn: () => fetchRender(repo) })
  if (render.isError) return <Alert>Could not load the render: {render.error.message}</Alert>
  if (render.data === undefined) return <p className="text-sm text-muted-foreground">Loading render…</p>
  return (
    <>
      <p className="text-xs text-muted-foreground">start block; prompts add their own terms</p>
      <RenderSize render={render.data} />
      <RuleSizes repo={repo} />
      <ScrollArea className="h-[28rem] rounded-md border bg-card" viewportProps={{ tabIndex: 0, 'data-keys-scroll': '', 'aria-label': 'Rendered block' }}>
        <pre className="p-3 font-mono text-xs/relaxed break-words whitespace-pre-wrap">{render.data.block}</pre>
      </ScrollArea>
    </>
  )
}

/** The block a session in a repo is given, as the server renders it. */
export function RenderPreview() {
  const [repo, setRepo] = useState<string | null>(null)
  return <RepoSelect value={repo} onChange={setRepo}>{(chosen) => <Preview repo={chosen ?? ''} />}</RepoSelect>
}
