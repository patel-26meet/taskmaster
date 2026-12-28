import type { GlossaryEntry } from '@taskmaster/shared'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { glossaryEntry, glossaryProposal } from '../../test/fixtures'
import { EntryEditor } from './EntryEditor'

const CLUB_LINE = '- **club-together** (club together, clubbing): Merge small tasks into one request. Not: a git merge e.g. "club these three" → merge the three tasks into one request'

function renderEditor(source: Parameters<typeof EntryEditor>[0]['source'], entries: GlossaryEntry[] = []) {
  const props = { source, entries, onSave: vi.fn(async () => undefined), onRetire: vi.fn(async () => undefined), onApprove: vi.fn(async () => undefined) }
  render(<EntryEditor {...props} />)
  return props
}

describe('EntryEditor', () => {
  it('draws the injected line of the fixture entry, with its length', () => {
    renderEditor(glossaryEntry())
    expect(screen.getByLabelText('Injected line')).toHaveTextContent(CLUB_LINE)
    expect(screen.getByText(`${CLUB_LINE.length} chars`)).toBeInTheDocument()
  })

  it('redraws the line as the form is typed', async () => {
    renderEditor(glossaryEntry())
    await userEvent.clear(screen.getByLabelText('means'))
    await userEvent.type(screen.getByLabelText('means'), 'Join tasks.')
    expect(screen.getByLabelText('Injected line')).toHaveTextContent('Join tasks. Not: a git merge')
  })

  it('keeps the slug of an existing entry read only', () => {
    renderEditor(glossaryEntry())
    expect(screen.getByLabelText('slug')).toHaveAttribute('readonly')
  })

  it('shows the validation message for an empty meaning and does not save', async () => {
    const { onSave } = renderEditor(null)
    await userEvent.type(screen.getByLabelText('term'), 'lane')

    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('meaning must be a non-empty string')
    expect(onSave).not.toHaveBeenCalled()
  })

  it('derives the slug of a new entry from its term and saves the entry', async () => {
    const { onSave } = renderEditor(null)
    await userEvent.type(screen.getByLabelText('term'), 'Club Together')
    await userEvent.type(screen.getByLabelText('means'), 'Merge tasks.')
    await userEvent.click(screen.getByRole('button', { name: 'workspace' }))

    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ slug: 'club-together', term: 'Club Together', meaning: 'Merge tasks.', scope: ['workspace'], kind: 'term' }))
  })

  it('adds a repo path to the scope', async () => {
    const { onSave } = renderEditor(glossaryEntry())
    await userEvent.type(screen.getByLabelText('Add a repo path to the scope'), 'Backend/pipelines{Enter}')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ scope: ['workspace', 'Backend/pipelines'] }))
  })

  it('shows what the server answers when it turns the save down', async () => {
    const { onSave } = renderEditor(glossaryEntry())
    onSave.mockRejectedValueOnce(new Error('scope item "/abs" is absolute'))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('scope item "/abs" is absolute')
  })

  it('retires an existing entry', async () => {
    const { onRetire } = renderEditor(glossaryEntry())
    await userEvent.click(screen.getByRole('button', { name: 'Retire' }))
    expect(onRetire).toHaveBeenCalledWith('club-together')
  })

  it('approves a proposal with the edits of the form', async () => {
    const { onApprove, onSave } = renderEditor(glossaryProposal())
    await userEvent.clear(screen.getByLabelText('means'))
    await userEvent.type(screen.getByLabelText('means'), 'A copy.')

    await userEvent.click(screen.getByRole('button', { name: 'Approve with edits' }))

    expect(onApprove).toHaveBeenCalledWith('replica-01JZ0000000000000000000000', expect.objectContaining({ meaning: 'A copy.', term: 'replica' }))
    expect(onSave).not.toHaveBeenCalled()
  })

  it('starts the edit of a proposal for an existing slug from that entry, the proposal over it', async () => {
    const existing = glossaryEntry({ slug: 'replica', term: 'replica', not: 'a read replica', detail: 'long form', related: ['stage'], sources: ['a.md'] })
    const { onApprove } = renderEditor(glossaryProposal({ not: null, detail: null }), [existing])
    await userEvent.clear(screen.getByLabelText('means'))
    await userEvent.type(screen.getByLabelText('means'), 'A copy.')

    await userEvent.click(screen.getByRole('button', { name: 'Approve with edits' }))

    expect(onApprove).toHaveBeenCalledWith('replica-01JZ0000000000000000000000', expect.objectContaining({ meaning: 'A copy.', not: 'a read replica', detail: 'long form', related: ['stage'], sources: ['a.md'] }))
  })

  it('does not save when Enter is pressed in an input, and saves with Ctrl+Enter once', async () => {
    const { onSave } = renderEditor(glossaryEntry())
    await userEvent.type(screen.getByLabelText(/^aka/), '{Enter}')
    expect(onSave).not.toHaveBeenCalled()

    await userEvent.type(screen.getByLabelText(/^aka/), '{Control>}{Enter}{/Control}')
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it('carries the spec labels, with each hint apart from its label', () => {
    renderEditor(glossaryEntry())

    const aka = screen.getByText('aka')
    expect(aka).toHaveClass('uppercase')
    expect(aka.nextElementSibling).toHaveClass('normal-case')
    expect(aka.nextElementSibling).toHaveTextContent('· comma separated')
    expect(screen.getByText('means')).toBeInTheDocument()
    expect(screen.getByText('example')).toBeInTheDocument()
    expect(screen.getByText('not').closest('label')).toHaveClass('text-term-amber')
    expect(screen.getByText('not').nextElementSibling).toHaveTextContent('· what it is not')
  })
})
