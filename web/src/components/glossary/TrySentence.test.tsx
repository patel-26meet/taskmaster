import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { stubFetch } from '../../test/fakes'
import { glossaryRender } from '../../test/fixtures'
import { testQueryClient } from '../../test/queryClient'
import { TrySentence } from './TrySentence'

const SENTENCE = 'club these tasks and add a replica'
const match = (slug: string, word: string, start: number, infer: string, term = slug) => ({ slug, term, word, start, end: start + word.length, infer })

function renderTry(routes: Record<string, unknown>) {
  const fetchStub = stubFetch({ '/api/glossary/render/all': [glossaryRender({ repo: '.' })], ...routes })
  render(
    <QueryClientProvider client={testQueryClient()}>
      <TrySentence />
    </QueryClientProvider>,
  )
  return fetchStub
}

describe('TrySentence', () => {
  it('highlights club-together and replica in the fixture sentence and lists the matches', async () => {
    const matches = [match('club-together', 'club', 0, 'merge the three tasks into one request'), match('replica', 'replica', 27, 'One parallel copy of a worker.')]
    renderTry({ [`/api/glossary/try?repo=workspace&text=${encodeURIComponent(SENTENCE)}`]: matches })
    await userEvent.type(await screen.findByLabelText('Sentence to try'), SENTENCE)

    const marks = await waitFor(() => {
      const found = document.querySelectorAll('mark')
      expect(found).toHaveLength(2)
      return [...found].map((mark) => mark.textContent)
    })

    expect(marks).toEqual(['club', 'replica'])
    const list = screen.getByRole('list', { name: 'Matches' })
    expect(within(list).getByText('merge the three tasks into one request')).toBeInTheDocument()
    expect(within(list).getByText('One parallel copy of a worker.')).toBeInTheDocument()
  })

  it('highlights a span once and lists every entry that claims it', async () => {
    const matches = [match('lane', 'lane', 4, 'track in this repo'), match('lane-root', 'lane', 4, 'the root meaning')]
    renderTry({ '/api/glossary/try?repo=workspace&text=the+lane': matches })
    await userEvent.type(await screen.findByLabelText('Sentence to try'), 'the lane')

    await waitFor(() => expect(screen.getByRole('list', { name: 'Matches' })).toBeInTheDocument())

    expect(document.querySelectorAll('mark')).toHaveLength(1)
    expect(within(screen.getByRole('list', { name: 'Matches' })).getAllByRole('listitem')).toHaveLength(2)
    await userEvent.hover(document.querySelector('mark') as HTMLElement)
    expect(await screen.findAllByText('lane: track in this repo')).not.toHaveLength(0)
    expect((await screen.findAllByText('lane-root: the root meaning')).length).toBeGreaterThan(0)
  })

  it('waits 300 ms after the last key before it asks', async () => {
    const fetchStub = renderTry({ '/api/glossary/try?repo=workspace&text=ab': [] })
    const box = await screen.findByLabelText('Sentence to try')
    await userEvent.type(box, 'a')
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)))
    await userEvent.type(box, 'b')
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)))

    expect(fetchStub.mock.calls.filter(([url]) => String(url).includes('/try'))).toHaveLength(0)

    await waitFor(() => expect(fetchStub.mock.calls.filter(([url]) => String(url).includes('/try'))).toHaveLength(1))
  })
})
