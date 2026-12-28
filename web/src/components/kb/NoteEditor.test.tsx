import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { kbNote } from '../../test/fixtures'
import { NoteEditor } from './NoteEditor'

describe('NoteEditor', () => {
  it('saves the edited fields as a patch, a blank why as null', async () => {
    const onSave = vi.fn(async () => undefined)
    render(<NoteEditor note={kbNote()} onSave={onSave} onCancel={vi.fn()} />)
    await userEvent.clear(screen.getByLabelText('Title'))
    await userEvent.type(screen.getByLabelText('Title'), 'New title')
    await userEvent.clear(screen.getByLabelText('Why'))
    await userEvent.clear(screen.getByLabelText('Tags (comma separated)'))
    await userEvent.type(screen.getByLabelText('Tags (comma separated)'), 'a, b')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(onSave).toHaveBeenCalledWith({
      title: 'New title', kind: 'gotcha', body: 'The hydrate step retries on 429 with no cap.', why: null, verify: null, tags: ['a', 'b'],
      when: { repos: ['Backend/pipelines'], moment: null },
    })
  })

  it('shows what the server says of a save it turns down', async () => {
    const onSave = vi.fn(async () => { throw new Error('title must be a non-empty string') })
    render(<NoteEditor note={kbNote()} onSave={onSave} onCancel={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('title must be a non-empty string')
  })
})
