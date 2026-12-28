import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { stubEventSource } from '../../test/fakes'
import { dispatchRun } from '../../test/fixtures'
import { stubLayout } from '../../test/layout'
import { testQueryClient } from '../../test/queryClient'
import { RunView } from './RunView'

beforeEach(() => {
  stubEventSource()
  stubLayout()
})

describe('RunView', () => {
  it('I4: a Cursor run reads its rows once more when endedAt changes, so the final rows show', async () => {
    let rows = [{ at: 1, role: 'assistant', text: 'halfway', uuid: null }]
    const stub = vi.fn(async (_input: RequestInfo | URL) => Response.json(rows))
    vi.stubGlobal('fetch', stub)
    const client = testQueryClient()
    const run = dispatchRun({ n: 2, engine: 'cursor', sessionId: null, agentsId: null, chatId: 'c1', endedAt: null })
    const view = render(<QueryClientProvider client={client}><RunView dispatchId="dsp1" run={run} /></QueryClientProvider>)
    expect(await screen.findByText('halfway')).toBeInTheDocument()
    const before = stub.mock.calls.length
    rows = [...rows, { at: 2, role: 'assistant', text: 'all done', uuid: null }]
    view.rerender(<QueryClientProvider client={client}><RunView dispatchId="dsp1" run={{ ...run, endedAt: 99 }} /></QueryClientProvider>)
    expect(await screen.findByText('all done')).toBeInTheDocument()
    expect(stub.mock.calls.length).toBe(before + 1)
  })
})
