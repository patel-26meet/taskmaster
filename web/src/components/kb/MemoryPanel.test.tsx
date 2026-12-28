import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { stubFetch } from '../../test/fakes'
import { testQueryClient } from '../../test/queryClient'
import { MemoryFileView, MemoryPanel } from './MemoryPanel'

const file = (project: string, name: string) => ({ project, name, path: `/h/projects/${project}/memory/${name}`, bytes: 120, updatedAt: 1 })

describe('MemoryPanel', () => {
  it('lists the files grouped by project and opens one', async () => {
    const onOpen = vi.fn()
    const files = [file('-Users-meet-a', 'x.md'), file('-Users-meet-b', 'y.md'), file('-Users-meet-a', 'MEMORY.md')]
    render(<MemoryPanel files={files} selectedPath={null} onOpen={onOpen} />)

    expect(screen.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['-Users-meet-a', '-Users-meet-b'])
    const groups = screen.getAllByRole('list')
    expect(within(groups[0]).getAllByRole('button').map((button) => button.textContent)).toEqual(['MEMORY.md120 B', 'x.md120 B'])
    await userEvent.click(screen.getByRole('button', { name: /y\.md/ }))
    expect(onOpen).toHaveBeenCalledWith(files[1])
  })
})

describe('MemoryFileView', () => {
  it('shows the text of a file', async () => {
    stubFetch({ '/api/memory/file?path=%2Fh%2Fa.md': { path: '/h/a.md', text: '# remember this' } })
    render(<QueryClientProvider client={testQueryClient()}><MemoryFileView path="/h/a.md" /></QueryClientProvider>)
    expect(await screen.findByText('# remember this')).toBeInTheDocument()
  })

  it('shows the message of a path the server turns down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'forbidden path' }, { status: 403 })))
    render(<QueryClientProvider client={testQueryClient()}><MemoryFileView path="/etc/passwd" /></QueryClientProvider>)
    expect(await screen.findByRole('alert')).toHaveTextContent('forbidden path')
  })
})
