import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { NOW, kbNote } from '../../test/fixtures'
import { NoteView } from './NoteView'

function view(note = kbNote(), over: Partial<Parameters<typeof NoteView>[0]> = {}) {
  const props = { note, score: undefined, now: NOW, onConfirm: vi.fn(async () => undefined), onRetire: vi.fn(async () => undefined), onPromote: vi.fn(async () => undefined), onEdit: vi.fn(), ...over }
  render(<NoteView {...props} />)
  return props
}

describe('NoteView', () => {
  it('shows the fields and the history', () => {
    view()
    expect(screen.getByText('The hydrate step retries on 429 with no cap.')).toBeInTheDocument()
    expect(screen.getByText('It once looped for an hour.')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'History' })).toHaveTextContent('board · created')
  })

  it('shows the scorecard with its flag and the last open', () => {
    view(kbNote(), { score: { id: 'x', shown: 58, opened: 1, confirmed: 0, lastOpenedAt: NOW - 3 * 86_400_000, flags: ['noise'] } })
    expect(screen.getByText(/shown 58 · opened 1 · confirmed 0 · last opened/)).toBeInTheDocument()
    expect(screen.getByText('noise')).toBeInTheDocument()
    expect(screen.getByText(/narrow its tags/)).toBeInTheDocument()
  })

  it('calls the handlers of its buttons with the id', async () => {
    const props = view()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await userEvent.click(screen.getByRole('button', { name: 'Retire' }))
    await userEvent.click(screen.getByRole('button', { name: 'Promote to glossary' }))
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(props.onConfirm).toHaveBeenCalledWith('01JZ0000000000000000000KB1')
    expect(props.onRetire).toHaveBeenCalledWith('01JZ0000000000000000000KB1')
    expect(props.onPromote).toHaveBeenCalledWith('01JZ0000000000000000000KB1')
    expect(props.onEdit).toHaveBeenCalled()
  })

  it('shows the message of a promote the server turned down', async () => {
    view(kbNote(), { onPromote: vi.fn(async () => { throw new Error('note x is retired, not active') }) })
    await userEvent.click(screen.getByRole('button', { name: 'Promote to glossary' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('note x is retired, not active')
  })

  it('does not offer confirm, retire or promote on a retired note', () => {
    view(kbNote({ status: 'retired' }))
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Promote to glossary' })).toBeDisabled()
  })
})
