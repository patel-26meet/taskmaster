import type { GlossaryEntry, GlossaryProposal } from '@taskmaster/shared'
import { useCallback, useState } from 'react'
import { Alert } from '../components/Alert'
import { EntryEditor } from '../components/glossary/EntryEditor'
import { EntryList } from '../components/glossary/EntryList'
import { Learning } from '../components/glossary/Learning'
import { Proposals } from '../components/glossary/Proposals'
import { RenderPreview } from '../components/glossary/RenderPreview'
import { Selections } from '../components/glossary/Selections'
import { TrySentence } from '../components/glossary/TrySentence'
import { KeyHints } from '../components/term/KeyHints'
import { Prompt } from '../components/term/Prompt'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs'
import { useGlossary } from '../hooks/useGlossary'

const HINTS = [
  { key: '/', label: 'search' },
  { key: '↑ ↓ j k', label: 'move' },
  { key: 'enter e', label: 'edit' },
  { key: 'esc', label: 'leave search' },
]

// A tab reads as bracketed text when it is the open one.
const TAB = 'h-auto border-0 px-2 py-1 text-xs data-[state=active]:text-term-green data-[state=active]:before:content-["["] data-[state=active]:after:content-["]"]'

type Selection = { kind: 'none' } | { kind: 'new' } | { kind: 'entry'; slug: string } | { kind: 'proposal'; proposal: GlossaryProposal }

/** The glossary: its entries and an editor for each, the proposals waiting, what a repo's sessions are given, and a sentence to try. */
export function Glossary({ initialTab = 'entry' }: { initialTab?: string }) {
  const glossary = useGlossary()
  const [tab, setTab] = useState(initialTab)
  const [selection, setSelection] = useState<Selection>({ kind: 'none' })
  const [focusToken, setFocusToken] = useState(0)

  const entry = selection.kind === 'entry' ? glossary.entries.find((candidate) => candidate.slug === selection.slug) : undefined
  const clearFocus = useCallback(() => setFocusToken(0), [])
  const open = (next: Selection, byKeyboard = false) => {
    setFocusToken((token) => (byKeyboard ? token + 1 : 0))
    setSelection(next)
    setTab('entry')
  }
  const save = async (saved: GlossaryEntry) => {
    const stored = await glossary.save(saved)
    setSelection({ kind: 'entry', slug: stored.slug })
  }
  const approve = async (file: string, edits?: Partial<GlossaryEntry>) => {
    const stored = await glossary.approve(file, edits)
    open({ kind: 'entry', slug: stored.slug })
  }

  return (
    <div className="min-w-0 space-y-4">
      <h1 className="sr-only">Glossary</h1>
      <Prompt command="glossary" />
      <KeyHints keys={HINTS} />
      {glossary.error === null ? null : <Alert>Could not load the glossary: {glossary.error.message}</Alert>}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <EntryList
          entries={glossary.entries}
          invalid={glossary.invalid}
          selectedSlug={selection.kind === 'entry' ? selection.slug : null}
          onSelect={(slug, byKeyboard) => open({ kind: 'entry', slug }, byKeyboard)}
          onNew={() => open({ kind: 'new' })}
        />
        <Tabs value={tab} onValueChange={setTab} className="min-w-0">
          <TabsList className="border-0">
            <TabsTrigger value="entry" className={TAB}>entry</TabsTrigger>
            <TabsTrigger value="proposals" className={TAB}>
              proposals
              {glossary.proposals.length === 0 ? null : <span className="font-mono tabular-nums text-state-waiting">{glossary.proposals.length}</span>}
            </TabsTrigger>
            <TabsTrigger value="learning" className={TAB}>learning</TabsTrigger>
            <TabsTrigger value="render" className={TAB}>render</TabsTrigger>
            <TabsTrigger value="try" className={TAB}>try</TabsTrigger>
            <TabsTrigger value="selections" className={TAB}>selections</TabsTrigger>
          </TabsList>
          <TabsContent value="entry">
            {selection.kind === 'none' || (selection.kind === 'entry' && entry === undefined) ? (
              <p className="py-3 text-sm text-term-dim">{glossary.entriesLoading ? 'loading…' : 'Pick an entry, or start a new one.'}</p>
            ) : (
              <EntryEditor
                key={selection.kind === 'entry' ? selection.slug : selection.kind === 'proposal' ? selection.proposal.file : 'new'}
                source={selection.kind === 'entry' ? (entry ?? null) : selection.kind === 'proposal' ? selection.proposal : null}
                entries={glossary.entries}
                onSave={save}
                onRetire={glossary.retire}
                onApprove={approve}
                focusToken={focusToken}
                onFocused={clearFocus}
              />
            )}
          </TabsContent>
          <TabsContent value="proposals">
            <Proposals
              proposals={glossary.proposals}
              existing={glossary.entries.map((candidate) => candidate.slug)}
              onApprove={(file) => approve(file)}
              onEdit={(proposal) => open({ kind: 'proposal', proposal })}
              onReject={glossary.reject}
            />
          </TabsContent>
          <TabsContent value="learning">
            <Learning />
          </TabsContent>
          <TabsContent value="render">
            <RenderPreview />
          </TabsContent>
          <TabsContent value="try">
            <TrySentence />
          </TabsContent>
          <TabsContent value="selections">
            <Selections entries={glossary.entries} />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  )
}
