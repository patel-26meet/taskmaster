import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { latestStream, stubEventSource, stubFetch } from '../../test/fakes'
import { NOW, learnRun, lesson, observation } from '../../test/fixtures'
import { testQueryClient } from '../../test/queryClient'
import { Learning } from './Learning'

const two = [observation({ sessionId: 's1' }), observation({ sessionId: 's2' })]

function state(over: Record<string, unknown> = {}) {
  return {
    lessons: [
      lesson({ id: 'w', text: 'Seen in two sessions.', observations: two }),
      lesson({ id: 'o', text: 'Seen once.' }),
      lesson({ id: 'p', text: 'Open one.', status: 'proposed' }),
      lesson({ id: 'n', text: 'Not this.', status: 'rejected' }),
      lesson({ id: 'c', text: 'Already a rule.', status: 'covered', slug: 'no-recap', observations: two }),
    ],
    lastRun: learnRun({ at: NOW }), watermark: 0, running: false, enabled: true, ...over,
  }
}

function renderLearning(routes: Record<string, unknown> = {}) {
  const fetchStub = stubFetch({ '/api/learn': state(), ...routes })
  render(
    <QueryClientProvider client={testQueryClient()}>
      <Learning />
    </QueryClientProvider>,
  )
  return fetchStub
}

beforeEach(() => {
  stubEventSource()
})

describe('Learning tab', () => {
  it('shows the last run: counts, tokens and cost', async () => {
    renderLearning()
    const line = await screen.findByText(/12 candidates/)
    expect(line.closest('p')).toHaveTextContent('ok')
    expect(line.closest('p')).toHaveTextContent('12 candidates · 5 observed · 1 proposed · 42k in, 2k out · $0.12')
  })

  it('shows why a run failed', async () => {
    renderLearning({ '/api/learn': state({ lastRun: learnRun({ ok: false, reason: 'usage limit' }) }) })
    expect(await screen.findByText(/failed: usage limit/)).toBeInTheDocument()
  })

  it('groups the lessons by status with their counts and the rule they are covered by', async () => {
    renderLearning()
    const waiting = await screen.findByRole('region', { name: 'waiting to be proposed' })
    expect(waiting).toHaveTextContent('Seen in two sessions.')
    expect(waiting).toHaveTextContent('2 times')
    expect(screen.getByRole('region', { name: 'watching' })).toHaveTextContent('Seen once.1 time')
    expect(screen.getByRole('region', { name: 'not a rule' })).toHaveTextContent('Not this.')
    expect(screen.getByRole('region', { name: 'covered by a rule' })).toHaveTextContent('Already a rule.no-recap')
  })

  it('lets a watching lesson be marked not a rule, and no other', async () => {
    const fetchStub = renderLearning({ '/api/learn/lessons/o/reject': lesson({ id: 'o', status: 'rejected' }) })
    const watching = await screen.findByRole('region', { name: 'watching' })
    await userEvent.click(within(watching).getByRole('button', { name: 'not a rule' }))
    await waitFor(() => expect(fetchStub).toHaveBeenCalledWith('/api/learn/lessons/o/reject', expect.objectContaining({ method: 'POST' })))
    expect(within(screen.getByRole('region', { name: 'covered by a rule' })).queryByRole('button')).not.toBeInTheDocument()
  })

  it('undoes not a rule from the not a rule group', async () => {
    const fetchStub = renderLearning({ '/api/learn/lessons/n/restore': lesson({ id: 'n', status: 'watching' }) })
    const rejected = await screen.findByRole('region', { name: 'not a rule' })
    await userEvent.click(within(rejected).getByRole('button', { name: 'undo' }))
    await waitFor(() => expect(fetchStub).toHaveBeenCalledWith('/api/learn/lessons/n/restore', expect.objectContaining({ method: 'POST' })))
  })

  it('starts a run with Run now', async () => {
    const fetchStub = renderLearning({ '/api/learn/run': { started: true } })
    await userEvent.click(await screen.findByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(fetchStub).toHaveBeenCalledWith('/api/learn/run', expect.objectContaining({ method: 'POST' })))
  })

  it('is disabled with a spinner while a run is going, and live through the learn frame', async () => {
    let served = state()
    renderLearning({ '/api/learn': () => served })
    expect(await screen.findByRole('button', { name: 'Run now' })).toBeEnabled()
    served = state({ running: true })
    await act(async () => latestStream().emit('learn', { lessons: 5, running: true }))
    const running = await screen.findByRole('button', { name: 'Running…' })
    expect(running).toBeDisabled()
    expect(running.querySelector('.animate-spin')).not.toBeNull()
  })

  it('says when the learner is off', async () => {
    renderLearning({ '/api/learn': state({ enabled: false }) })
    expect(await screen.findByText('The learner is off.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled()
  })
})
