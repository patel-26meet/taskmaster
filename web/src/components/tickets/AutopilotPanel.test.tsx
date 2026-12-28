import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stubFetch } from '../../test/fakes'
import { testQueryClient } from '../../test/queryClient'
import { autopilotRun } from '../../test/autopilotRun'
import { AutopilotPanel } from './AutopilotPanel'

afterEach(() => vi.unstubAllGlobals())

function renderPanel(eligible = true) {
  return render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter>
        <AutopilotPanel ticketKey="AS-657" eligible={eligible} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const idle = { run: null, brief: 'Build AS-657 and stop.', holdDefault: false }
const posts = (stub: ReturnType<typeof stubFetch>) => stub.mock.calls.filter(([, init]) => init?.method === 'POST')

describe('AutopilotPanel', () => {
  it('with no run: the hold switch, Autopilot and the brief in a details', async () => {
    stubFetch({ '/api/autopilot/AS-657?hold=0': idle, '/api/autopilot/AS-657?hold=1': { ...idle, brief: 'Build AS-657, hold before push.' } })
    renderPanel()
    const hold = await screen.findByRole('switch', { name: /hold before push/i })
    expect(hold).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Autopilot' })).toBeInTheDocument()
    expect(screen.getByText('Build AS-657 and stop.')).toBeInTheDocument()
    await userEvent.click(hold)
    expect(await screen.findByText('Build AS-657, hold before push.')).toBeInTheDocument()
  })

  it('starts with the switch as the hold and shows the run', async () => {
    const stub = stubFetch({
      '/api/autopilot/AS-657?hold=0': idle,
      '/api/autopilot/AS-657?hold=1': idle,
      '/api/autopilot/AS-657/start': autopilotRun(null, { stage: 'building', hold: true }),
    })
    renderPanel()
    await userEvent.click(await screen.findByRole('switch', { name: /hold before push/i }))
    await userEvent.click(screen.getByRole('button', { name: 'Autopilot' }))
    await waitFor(() => expect(posts(stub)).toHaveLength(1))
    expect(JSON.parse(String(posts(stub)[0][1]?.body))).toEqual({ hold: true })
  })

  it('lists the failed checks of a 409', async () => {
    const checks = [{ name: 'spec', ok: false, detail: 'no spec on the branch' }, { name: 'jira', ok: true, detail: 'In Development' }]
    stubFetch({ '/api/autopilot/AS-657?hold=0': idle })
    const stub = vi.mocked(fetch)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'POST' ? Response.json({ error: 'checks failed', checks }, { status: 409 }) : stub(input, init)))
    renderPanel()
    await userEvent.click(await screen.findByRole('button', { name: 'Autopilot' }))
    expect(await screen.findByText('spec: no spec on the branch')).toBeInTheDocument()
    expect(screen.queryByText('In Development')).not.toBeInTheDocument()
  })

  it('with an active run: stage, links, brief and the open card, and no Autopilot button', async () => {
    const run = autopilotRun({ kind: 'held', text: 'ready to push' }, { reviewDispatchId: 'dsp-review' })
    stubFetch({ '/api/autopilot/AS-657?hold=0': { run, brief: 'x', holdDefault: false } })
    renderPanel()
    expect(await screen.findAllByText('Held before push')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: 'Autopilot' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /build session/i })).toHaveAttribute('href', '/dispatch/dsp-build')
    expect(screen.getByRole('link', { name: /review session/i })).toHaveAttribute('href', '/dispatch/dsp-review')
    expect(screen.getByText('build it')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Release' })).toBeInTheDocument()
  })

  it('shows nothing when the ticket is not eligible and has no run', async () => {
    stubFetch({ '/api/autopilot/AS-657?hold=0': idle })
    renderPanel(false)
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: 'Autopilot' })).not.toBeInTheDocument()
  })

  it('a new card of the same ticket starts with no ticks', async () => {
    let current = autopilotRun({ kind: 'yourCall', at: 1, findings: ['typo'] }, { stage: 'yourCall' })
    stubFetch({
      '/api/autopilot/AS-657?hold=0': () => ({ run: current, brief: 'x', holdDefault: false }),
      '/api/autopilot/AS-657/answer': () => {
        current = autopilotRun({ kind: 'yourCall', at: 2, findings: ['typo'] }, { stage: 'yourCall' })
        return current
      },
    })
    renderPanel()
    const box = await screen.findByRole('checkbox', { name: /typo/ })
    await userEvent.click(box)
    expect(box).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Fix the ticked' }))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: /typo/ })).not.toBeChecked())
  })
})
