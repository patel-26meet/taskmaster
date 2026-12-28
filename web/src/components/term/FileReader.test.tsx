import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stubFetch } from '../../test/fakes'
import { testQueryClient } from '../../test/queryClient'
import { FileReader } from './FileReader'
import { FilesPanel } from './FilesPanel'

const NOW = Date.now()
const file = (over: Record<string, unknown> = {}) => ({ path: '/r/docs/plan.md', name: 'plan.md', shown: 'r/docs/plan.md', writes: 2, lastAt: NOW - 120_000, exists: true, ...over })
const text = (over: Record<string, unknown> = {}) => ({ path: '/r/docs/plan.md', text: '# Plan\n\nhello', mtime: 1, truncated: false, ...over })

function Harness() {
  const [open, setOpen] = useState<string | null>(null)
  return (
    <>
      <FilesPanel id="t1" now={NOW}openPath={open} onOpen={setOpen} />
      {open === null ? null : <FileReader id="t1" path={open} shown="r/docs/plan.md" onClose={() => setOpen(null)} />}
    </>
  )
}

function renderHarness(routes: Record<string, unknown>) {
  stubFetch(routes)
  render(<QueryClientProvider client={testQueryClient()}><Harness /></QueryClientProvider>)
}

beforeEach(() => {
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } })
})

describe('FilesPanel', () => {
  it('lists the files with name, shown path, age and a gone mark', async () => {
    renderHarness({ '/api/terminals/t1/files': [file(), file({ path: '/r/old.md', name: 'old.md', shown: 'r/old.md', exists: false })] })
    expect(await screen.findByText('plan.md')).toHaveClass('font-bold')
    expect(screen.getByText('r/docs/plan.md')).toHaveAttribute('title', '/r/docs/plan.md')
    expect(screen.getAllByText('2 m ago')).toHaveLength(2)
    expect(screen.getAllByText('gone')).toHaveLength(1)
  })

  it('renders nothing for an empty list', async () => {
    renderHarness({ '/api/terminals/t1/files': [] })
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  })
})

describe('FileReader', () => {
  const md = '# Big\n\n## Mid\n\n- [x] done\n- [ ] todo\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n`inline` and [link](http://x.test)\n\n<b>html</b>'
  const routes = (body = text({ text: md })) => ({ '/api/terminals/t1/files': [file()], '/api/terminals/t1/file?path=/r/docs/plan.md': body })

  it('opens on click and renders the table, task list and links without raw html', async () => {
    renderHarness(routes())
    await userEvent.click(await screen.findByRole('button', { name: /plan\.md/ }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Big' })).toBeInTheDocument()
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'a' })).toBeInTheDocument()
    const boxes = screen.getAllByRole('checkbox')
    expect(boxes.map((b) => (b as HTMLInputElement).checked)).toEqual([true, false])
    expect(screen.getByRole('link', { name: 'link' })).toHaveAttribute('target', '_blank')
    expect(document.querySelector('b')).toBeNull()
  })

  it('toggles to raw text and back', async () => {
    renderHarness(routes())
    await userEvent.click(await screen.findByRole('button', { name: /plan\.md/ }))
    await screen.findByRole('heading', { name: 'Big' })
    await userEvent.click(screen.getByRole('button', { name: 'raw' }))
    expect(screen.queryByRole('heading', { name: 'Big' })).not.toBeInTheDocument()
    expect(screen.getByText(/^# Big/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'rendered' }))
    expect(screen.getByRole('heading', { name: 'Big' })).toBeInTheDocument()
  })

  it('copies the absolute path', async () => {
    renderHarness(routes())
    await userEvent.click(await screen.findByRole('button', { name: /plan\.md/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'copy path' }))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('/r/docs/plan.md')
  })

  it('closes on Escape and on the close button', async () => {
    renderHarness(routes())
    await userEvent.click(await screen.findByRole('button', { name: /plan\.md/ }))
    await screen.findByRole('dialog')
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /plan\.md/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'close file' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('says the file is gone on a 404', async () => {
    renderHarness({ '/api/terminals/t1/files': [file()] })
    await userEvent.click(await screen.findByRole('button', { name: /plan\.md/ }))
    expect(await screen.findByText('file is gone')).toBeInTheDocument()
  })

  it('notes a truncated file', async () => {
    renderHarness(routes(text({ truncated: true })))
    await userEvent.click(await screen.findByRole('button', { name: /plan\.md/ }))
    expect(await screen.findByText('truncated at 2 MB')).toBeInTheDocument()
  })
})
