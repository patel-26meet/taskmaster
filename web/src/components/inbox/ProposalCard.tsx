import type { GlossaryProposal } from '@taskmaster/shared'
import { useEffect, useRef } from 'react'
import { cn } from '../../lib/utils'
import { Proposals } from '../glossary/Proposals'
import { HIGHLIGHT } from './parts'

interface ProposalCardProps {
  proposal: GlossaryProposal
  existing: string[]
  highlighted: boolean
  selected?: boolean
  id: string
  onApprove: (file: string) => Promise<unknown>
  onEdit: (proposal: GlossaryProposal) => void
  onReject: (file: string, reason: string) => Promise<unknown>
}

/** A glossary proposal, answered with the same actions as on the Glossary page. */
export function ProposalCard({ proposal, existing, highlighted, selected, id, onApprove, onEdit, onReject }: ProposalCardProps) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView?.({ block: 'center' })
  }, [highlighted])
  return (
    <div ref={ref} data-item={id} tabIndex={-1} data-highlighted={highlighted} aria-current={selected ? 'true' : undefined} className={cn('border border-transparent [--fade-to:transparent]', highlighted && HIGHLIGHT, selected && 'outline-2 outline-offset-2 outline-term-blue')}>
      <Proposals proposals={[proposal]} existing={existing} onApprove={onApprove} onEdit={onEdit} onReject={onReject} />
    </div>
  )
}
