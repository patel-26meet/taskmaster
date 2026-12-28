import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { stubFetch } from '../../test/fakes'
import { NOW, glossaryEntry, glossaryProposal, lesson, observation } from '../../test/fixtures'
import { testQueryClient } from '../../test/queryClient'
import { Proposals } from './Proposals'

function renderProposals(proposals = [glossaryProposal()], existing: string[] = [], costs: Record<string, unknown> = {}, routes: Record<string, unknown> = {}) {
  const fetchStub = stubFetch({ '/api/glossary/proposals/costs': costs, ...routes })
  const props = { proposals, existing, onApprove: vi.fn(async () => undefined), onEdit: vi.fn(), onReject: vi.fn(async () => undefined) }
  render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter>
        <Proposals {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { ...props, fetchStub }
}

const cost = (over: Record<string, unknown> = {}) => ({ repo: 'Backend/pipelines', before: 9217, after: 9331, cap: 9500, fits: true, inBlock: true, pushedOut: [], alreadyCut: 0, ...over })

describe('Proposals', () => {
  it('shows the block cost per repo: fits, pushes out a term, or over the cap', async () => {
    renderProposals([glossaryProposal({ file: 'a-01' })], [], {
      'a-01': [cost(), cost({ repo: 'Backend/storefront-server', pushedOut: ['submit', 'stage'] }), cost({ repo: '.', fits: false }), cost({ repo: '', inBlock: false })],
    })
    const list = await screen.findByRole('list', { name: 'Block cost' })
    const [fits, pushes, over, hidden] = within(list).getAllByRole('listitem')
    expect(fits).toHaveTextContent('Backend/pipelines9,217 → 9,331 fits')
    expect(pushes).toHaveTextContent('9,217 → 9,331 pushes out "submit", "stage"')
    expect(over).toHaveTextContent('workspace root9,217 → 9,331 over the cap')
    expect(hidden).toHaveTextContent('outside the workspace9,217 → 9,331 not in the start block')
    expect(screen.getByText(/cap 9,500/)).toBeInTheDocument()
  })

  it('shows no cost for a proposal the server has none for', () => {
    renderProposals()
    expect(screen.queryByRole('list', { name: 'Block cost' })).not.toBeInTheDocument()
  })

  it('shows who proposed, the evidence and the line', () => {
    renderProposals()
    expect(screen.getByRole('heading', { name: 'replica' })).toBeInTheDocument()
    expect(screen.getByText('Backend/pipelines')).toBeInTheDocument()
    expect(screen.getByText('general-purpose')).toBeInTheDocument()
    expect(screen.getByText('Meet said: spin up two replicas.')).toBeInTheDocument()
    expect(screen.getByText('- **replica**: One parallel copy of a worker.')).toBeInTheDocument()
  })

  it('says "updates <slug>" for a proposal whose slug is already an entry, and only then', () => {
    renderProposals([glossaryProposal({ file: 'a-01', slug: 'replica' }), glossaryProposal({ file: 'b-01', slug: 'stage', term: 'stage' })], ['replica'])
    expect(screen.getAllByText('updates replica')).toHaveLength(1)
    expect(screen.queryByText('updates stage')).not.toBeInTheDocument()
  })

  it('lists the oldest first', () => {
    renderProposals([
      glossaryProposal({ file: 'b-01', term: 'newer', proposedAt: NOW }),
      glossaryProposal({ file: 'a-01', term: 'older', proposedAt: NOW - 5_000 }),
    ])
    expect(screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['older', 'newer'])
  })

  it('approves, and opens the editor for edit then approve', async () => {
    const props = renderProposals()
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit then approve' }))
    expect(props.onApprove).toHaveBeenCalledWith('replica-01JZ0000000000000000000000')
    expect(props.onEdit).toHaveBeenCalledWith(props.proposals[0])
  })

  it('rejects with the reason typed in the dialog', async () => {
    const props = renderProposals()
    await userEvent.click(screen.getByRole('button', { name: 'Reject' }))
    const dialog = await screen.findByRole('dialog')
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'too vague')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject proposal' }))
    expect(props.onReject).toHaveBeenCalledWith('replica-01JZ0000000000000000000000', 'too vague')
  })

  it('shows what the server says when an approval fails', async () => {
    const props = renderProposals()
    props.onApprove.mockRejectedValueOnce(new Error('slug "replica" is taken'))
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('slug "replica" is taken')
  })

  it('says so when the queue is empty', () => {
    renderProposals([])
    expect(screen.getByText('No proposals waiting.')).toBeInTheDocument()
  })

  it('keeps the dialog open and shows the failure inside it when a rejection fails; cancel clears the reason', async () => {
    const props = renderProposals()
    props.onReject.mockRejectedValueOnce(new Error('already gone'))
    await userEvent.click(screen.getByRole('button', { name: 'Reject' }))
    const dialog = await screen.findByRole('dialog')
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'nope')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject proposal' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('already gone')

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await userEvent.click(screen.getByRole('button', { name: 'Reject' }))
    expect(within(await screen.findByRole('dialog')).getByLabelText('Reason')).toHaveValue('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('says how many terms the block had already cut, next to fits', async () => {
    renderProposals([glossaryProposal({ file: 'a-01' })], [], { 'a-01': [cost({ alreadyCut: 2 }), cost({ repo: '.', alreadyCut: 1 })] })
    const [many, one] = within(await screen.findByRole('list', { name: 'Block cost' })).getAllByRole('listitem')
    expect(many).toHaveTextContent('fits · 2 terms already cut')
    expect(one).toHaveTextContent('fits · 1 term already cut')
  })
})

describe('Proposals, a learned card', () => {
  const learned = glossaryProposal({ file: 'a-01', lesson: 'l1', proposedBy: { sessionId: null, repo: null, agentType: 'learner', model: null } })
  const observations = [
    observation({ at: Date.UTC(2026, 10, 2), sessionId: 's1', quote: 'no summary at the end', source: 'prompt' }),
    observation({ at: Date.UTC(2026, 10, 9), sessionId: 's2', repo: 'Backend/x', quote: 'again, skip the recap', source: 'deny' }),
    observation({ at: Date.UTC(2026, 10, 20), sessionId: null, repo: null, source: 'memory', ref: 'memory/feedback-no-summary.md', quote: 'Never end with a recap.' }),
  ]
  const routes = () => ({
    '/api/learn': { lessons: [lesson({ id: 'l1', observations })], lastRun: null, watermark: 0, running: false, enabled: true },
    '/api/glossary?includeRetired=true': { entries: [glossaryEntry({ slug: 'no-recap', kind: 'rule', status: 'active' }), glossaryEntry({ slug: 'a-term' })], invalid: [] },
  })

  it('shows the counts, the quotes with their sessions, and a memory file by name', async () => {
    renderProposals([learned], [], {}, routes())
    expect(await screen.findByText('learned from 3 corrections · 2 sessions · 2 repos · 2026-11-02 to 2026-11-20')).toBeInTheDocument()
    const quotes = within(screen.getByRole('list', { name: 'Quotes' })).getAllByRole('listitem')
    expect(quotes[0]).toHaveTextContent('no summary at the end')
    expect(within(quotes[0]!).getByRole('link', { name: 'session' })).toHaveAttribute('href', '/terminals/s1')
    expect(quotes[1]).toHaveTextContent('deny')
    expect(quotes[2]).toHaveTextContent('feedback-no-summary.md')
    expect(within(quotes[2]!).queryByRole('link')).not.toBeInTheDocument()
  })

  it('swaps Reject for Merge into and Not a rule, and says it will not come back', () => {
    renderProposals([learned], [], {}, routes())
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Edit then approve' })).toBeInTheDocument()
    expect(screen.getByText('Not a rule: this correction will not be proposed again.')).toBeInTheDocument()
  })

  it('calls the lesson reject route for Not a rule', async () => {
    const { fetchStub } = renderProposals([learned], [], {}, { ...routes(), '/api/learn/lessons/l1/reject': lesson({ status: 'rejected' }) })
    await userEvent.click(screen.getByRole('button', { name: 'Not a rule' }))
    await vi.waitFor(() => expect(fetchStub).toHaveBeenCalledWith('/api/learn/lessons/l1/reject', expect.objectContaining({ method: 'POST' })))
  })

  it('merges into a chosen active rule with an optional meaning', async () => {
    const { fetchStub } = renderProposals([learned], [], {}, { ...routes(), '/api/learn/lessons/l1/merge': glossaryProposal() })
    await userEvent.click(screen.getByRole('button', { name: 'Merge into…' }))
    const dialog = await screen.findByRole('dialog')
    await vi.waitFor(() => expect(within(dialog).getAllByRole('option').map((option) => option.textContent)).toEqual(['pick a rule', 'no-recap']))
    expect(within(dialog).getByRole('button', { name: 'Merge' })).toBeDisabled()
    await userEvent.selectOptions(within(dialog).getByRole('combobox'), 'no-recap')
    await userEvent.type(within(dialog).getByLabelText('Merged meaning'), 'No recap at the end.')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Merge' }))
    await vi.waitFor(() => {
      const call = fetchStub.mock.calls.find(([url]) => String(url) === '/api/learn/lessons/l1/merge')
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ slug: 'no-recap', meaning: 'No recap at the end.' })
    })
  })

  it('keeps a plain proposal as it was: Reject, no learned lines', () => {
    renderProposals()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Not a rule' })).not.toBeInTheDocument()
  })
})
