import { useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { Alert } from '../components/Alert'
import { CardList } from '../components/inbox/CardList'
import { ProposalCard } from '../components/inbox/ProposalCard'
import { Bracket } from '../components/term/Bracket'
import { Prompt } from '../components/term/Prompt'
import { Button } from '../components/ui/button'
import { useGlossary } from '../hooks/useGlossary'
import { useInbox } from '../hooks/useInbox'
import { useNow } from '../hooks/useNow'

const CLOCK_MS = 1_000

/** Everything that waits on Meet or finished: answer it here, mark it seen, or go to its terminal. Route `/inbox?item=<id>`. */
export function Inbox() {
  const inbox = useInbox()
  const glossary = useGlossary()
  const now = useNow(CLOCK_MS)
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const target = params.get('item')
  const [permission, setPermission] = useState(() => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission))
  const existing = glossary.entries.map((entry) => entry.slug)

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="sr-only">Inbox</h1>
        <Prompt command="inbox" />
        {permission === 'default' ? (
          <Button size="sm" variant="outline" className="ml-auto" onClick={() => void Notification.requestPermission().then(setPermission)}>
            enable desktop notifications
          </Button>
        ) : null}
      </div>
      {inbox.error === null ? null : <Alert>Could not load the inbox: {inbox.error.message}</Alert>}
      {inbox.isLoading ? <p className="text-sm text-term-dim">loading…</p> : null}
      {!inbox.isLoading && inbox.error === null && inbox.items.length === 0 ? (
        <p className="text-sm text-term-dim">
          <Bracket count={0} label="waiting" tone="dim" /> nothing needs you
        </p>
      ) : null}
      <CardList
        items={inbox.items}
        inbox={inbox}
        now={now}
        target={target}
        renderProposal={(item, { highlighted, selected }) =>
          item.proposal === null ? null : (
            <ProposalCard
              key={item.id}
              id={item.id}
              proposal={item.proposal}
              existing={existing}
              highlighted={highlighted}
              selected={selected}
              onApprove={async (file) => {
                await glossary.approve(file)
                await inbox.refresh()
              }}
              onEdit={() => void navigate('/glossary?tab=proposals')}
              onReject={async (file, reason) => {
                await glossary.reject(file, reason)
                await inbox.refresh()
              }}
            />
          )
        }
      />
    </div>
  )
}
