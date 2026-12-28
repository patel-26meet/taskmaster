import type { SubagentSummary } from '@taskmaster/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'
import { deferred, settle, wait } from '../test/async'
import { stubFetch } from '../test/fakes'
import { NOW, page, row, rowsOf, subagent, tokens, toolCall } from '../test/fixtures'
import { stubLayout } from '../test/layout'
import { testQueryClient } from '../test/queryClient'
import { SubagentPanel } from './SubagentPanel'

const TRANSCRIPT_URL = '/api/sessions/s1/subagents/a1/transcript'

const scaffold = subagent({
  toolUseId: 't1',
  agentId: 'a1',
  type: 'general-purpose',
  description: 'Implement Task 1: repo scaffold',
  model: 'claude-sonnet-5-5',
  effort: 'max',
  transcriptPath: '/t/agent-a1.jsonl',
  transcriptBytes: 4_096,
})

/** The panel, and the ways to change what it is given: the subagents (the session's frames bring new ones), and whether the session is gone. */
function renderPanel(subagents: SubagentSummary[], removed = false) {
  const client = testQueryClient()
  const element = (list: SubagentSummary[], gone: boolean) => (
    <QueryClientProvider client={client}>
      <SubagentPanel sessionId="s1" subagents={list} now={NOW} removed={gone} />
    </QueryClientProvider>
  )
  const view = render(element(subagents, removed))
  let current = { subagents, removed }
  return {
    ...view,
    setSubagents: (list: SubagentSummary[]) => {
      current = { ...current, subagents: list }
      view.rerender(element(current.subagents, current.removed))
    },
    setRemoved: (gone: boolean) => {
      current = { ...current, removed: gone }
      view.rerender(element(current.subagents, current.removed))
    },
  }
}

/** The subagent as a frame says it when its transcript has grown to `bytes`. */
const wrote = (bytes: number, over: Partial<SubagentSummary> = {}): SubagentSummary => ({ ...scaffold, transcriptBytes: bytes, ...over })

async function openTranscript(user: ReturnType<typeof userEvent.setup>, name: RegExp | string) {
  await user.click(screen.getByRole('button', { name }))
  return screen.findByRole('dialog')
}

beforeEach(() => {
  stubLayout()
  stubFetch({}) // a request nobody planned for is answered with a 404, as the server would, and does not go to the network
})

describe('SubagentPanel', () => {
  describe('the list', () => {
    it('shows each subagent with its type, description, status, duration and what it is doing', () => {
      renderPanel([
        subagent({
          toolUseId: 't2',
          type: 'Explore',
          description: 'Scout transcript row shapes',
          status: 'running',
          startedAt: NOW - 192_000,
          finishedAt: null,
          activity: 'Running Bash: npm test',
          transcriptPath: null,
        }),
      ])

      expect(screen.getByText('Explore')).toBeInTheDocument()
      expect(screen.getByText('Scout transcript row shapes')).toBeInTheDocument()
      expect(screen.getByText('running')).toBeInTheDocument()
      expect(screen.getByText('3 m 12 s')).toBeInTheDocument()
      expect(screen.getByText('Running Bash: npm test')).toBeInTheDocument()
    })

    it('shows the exact model id, the effort and the context against its window for each subagent', () => {
      renderPanel([
        subagent({
          toolUseId: 't1',
          model: 'claude-haiku-4-5-20251001',
          effort: 'low',
          tokens: tokens({ context: 62_000, windowSize: 200_000, windowSource: 'default' }),
        }),
        subagent({ toolUseId: 't2', model: 'claude-opus-5-5', effort: 'max', tokens: tokens({ context: 98_000, windowSize: 1_000_000, windowSource: 'model' }) }),
        subagent({ toolUseId: 't3', model: null, effort: null, tokens: null }),
      ])

      expect(screen.getByText('claude-haiku-4-5-20251001 · low')).toBeInTheDocument()
      expect(screen.getByText('62k / 200k (31%)')).toBeInTheDocument()
      expect(screen.getByText('default window')).toBeInTheDocument()
      expect(screen.getByText('claude-opus-5-5 · max')).toBeInTheDocument()
      expect(screen.getByText('98k / 1,000k (10%)')).toBeInTheDocument()
      expect(screen.getByText('model unknown')).toBeInTheDocument()
    })

    it('shows how many subagents there are', () => {
      renderPanel([subagent({ toolUseId: 't1' }), subagent({ toolUseId: 't2' }), subagent({ toolUseId: 't3' })])

      expect(screen.getByRole('heading', { name: 'Subagents 3' })).toBeInTheDocument()
    })

    it('shows the newest subagent first', () => {
      renderPanel([
        subagent({ toolUseId: 't1', description: 'oldest', startedAt: NOW - 300_000 }),
        subagent({ toolUseId: 't3', description: 'newest', startedAt: NOW - 10_000 }),
        subagent({ toolUseId: 't2', description: 'middle', startedAt: NOW - 100_000 }),
      ])

      const rows = screen.getAllByRole('listitem')
      expect(rows.map((each) => within(each).getByText(/oldest|middle|newest/).textContent)).toEqual(['newest', 'middle', 'oldest'])
    })

    it('shows the running subagents before the others, and each group newest first', () => {
      renderPanel([
        subagent({ toolUseId: 't1', description: 'old done', status: 'done', startedAt: NOW - 300_000 }),
        subagent({ toolUseId: 't2', description: 'old running', status: 'running', finishedAt: null, startedAt: NOW - 200_000 }),
        subagent({ toolUseId: 't3', description: 'new done', status: 'done', startedAt: NOW - 10_000 }),
        subagent({ toolUseId: 't4', description: 'new running', status: 'running', finishedAt: null, startedAt: NOW - 100_000 }),
        subagent({ toolUseId: 't5', description: 'new unknown', status: 'unknown', finishedAt: null, startedAt: NOW - 5_000 }),
      ])

      const rows = screen.getAllByRole('listitem')
      expect(rows.map((each) => within(each).getByText(/^(old|new) (done|running|unknown)$/).textContent)).toEqual([
        'new running',
        'old running',
        'new unknown',
        'new done',
        'old done',
      ])
    })

    it('says so when the session has no subagents', () => {
      renderPanel([])

      expect(screen.getByText('no subagents')).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Subagents 0' })).toBeInTheDocument()
    })

    it('has no button for a subagent without a transcript path', () => {
      renderPanel([subagent({ transcriptPath: null })])

      expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })
  })

  describe('the transcript drawer', () => {
    it('fetches nothing until a transcript is opened', () => {
      const fetchStub = stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      renderPanel([scaffold])

      expect(fetchStub).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('opens the transcript of a subagent with a transcript path in a drawer, and shows its rows', async () => {
      const user = userEvent.setup()
      const fetchStub = stubFetch({ [TRANSCRIPT_URL]: page([row({ role: 'user', text: 'Implement Task 1' }), row({ uuid: 'u2', text: 'I read the scaffold files.' }), toolCall('t9')]) })
      renderPanel([scaffold])

      const drawer = await openTranscript(user, /Transcript of general-purpose/)

      expect(await within(drawer).findByText('I read the scaffold files.')).toBeInTheDocument()
      expect(within(drawer).getByText('Implement Task 1')).toBeInTheDocument()
      expect(within(drawer).getByRole('button', { name: /Bash\(Run the tests\)/ })).toBeInTheDocument()
      expect(fetchStub).toHaveBeenCalledWith(TRANSCRIPT_URL)
    })

    it('puts the type, the exact model id and the effort of the subagent in the title', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      renderPanel([{ ...scaffold, model: 'claude-haiku-4-5-20251001', effort: 'low' }])

      await openTranscript(user, /Transcript of general-purpose/)

      expect(screen.getByRole('dialog', { name: 'general-purpose · claude-haiku-4-5-20251001 · low' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { level: 2, name: 'general-purpose · claude-haiku-4-5-20251001 · low' })).toBeInTheDocument()
    })

    it('labels the rows the parent agent wrote to the subagent "parent", not "you"', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([row({ role: 'user', text: 'Implement Task 1' }), row({ uuid: 'u2', text: 'I read the scaffold files.' })]) })
      renderPanel([scaffold])

      const drawer = await openTranscript(user, /Transcript of general-purpose/)

      expect(await within(drawer).findByText('Implement Task 1')).toBeInTheDocument()
      expect(within(drawer).getByText('parent')).toBeInTheDocument()
      expect(within(drawer).queryByText('you')).not.toBeInTheDocument()
    })

    it('says in the title that the model is not known when it is not', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      renderPanel([{ ...scaffold, model: null, effort: null }])

      await openTranscript(user, /Transcript of general-purpose/)

      expect(screen.getByRole('dialog', { name: 'general-purpose · model unknown' })).toBeInTheDocument()
    })

    it('shows the description of the subagent in the drawer', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      renderPanel([scaffold])

      const drawer = await openTranscript(user, /Transcript of general-purpose/)

      expect(within(drawer).getByText('Implement Task 1: repo scaffold')).toBeInTheDocument()
    })

    it('keeps the title current while the drawer is open: the model is learnt from the subagent’s own transcript as it runs', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      const { setSubagents } = renderPanel([{ ...scaffold, model: null, effort: null }])
      await openTranscript(user, /Transcript of general-purpose/)

      setSubagents([{ ...scaffold, model: 'claude-sonnet-5-5', effort: 'max' }])

      expect(screen.getByRole('dialog', { name: 'general-purpose · claude-sonnet-5-5 · max' })).toBeInTheDocument()
    })

    describe('as the subagent goes on', () => {
      const rowsItHad = page([row({ text: 'The rows it had.' })])
      const rowsNow = page([row({ text: 'The rows it had.' }), row({ uuid: 'u2', text: 'A row it wrote since.' })])

      /** An open drawer on `scaffold` that has read `rowsItHad`, and the way to say what the subagent is now. */
      async function openDrawer(subagents: SubagentSummary[] = [scaffold]) {
        const user = userEvent.setup()
        const routes: Record<string, unknown> = { [TRANSCRIPT_URL]: rowsItHad }
        const fetchStub = stubFetch(routes)
        const panel = renderPanel(subagents)
        const drawer = await openTranscript(user, /Transcript of general-purpose: Implement Task 1/)
        await within(drawer).findByText('The rows it had.')
        expect(fetchStub).toHaveBeenCalledTimes(1)
        routes[TRANSCRIPT_URL] = rowsNow // what it has written by the time it is read again
        return { ...panel, drawer, fetchStub, routes }
      }

      // Ruling R48: what says that the subagent's transcript has more in it is the number of bytes the server has read of it.
      it('reads its transcript again when it has grown, and shows the new rows', async () => {
        const { setSubagents, drawer, fetchStub } = await openDrawer()

        setSubagents([wrote(5_000)])

        expect(await within(drawer).findByText('A row it wrote since.')).toBeInTheDocument()
        expect(fetchStub).toHaveBeenCalledTimes(2)
        expect(fetchStub).toHaveBeenLastCalledWith(TRANSCRIPT_URL)
      })

      it('reads its transcript again when the server has read its first bytes of it: from none (null) to some', async () => {
        const { setSubagents, drawer, fetchStub } = await openDrawer([{ ...scaffold, transcriptBytes: null }])

        setSubagents([wrote(4_000)])

        expect(await within(drawer).findByText('A row it wrote since.')).toBeInTheDocument()
        expect(fetchStub).toHaveBeenCalledTimes(2)
      })

      it('keeps the rows it has, and says why, when the transcript cannot be read again, and shows the rows of the next read', async () => {
        const { setSubagents, drawer, routes } = await openDrawer()
        delete routes[TRANSCRIPT_URL]

        setSubagents([wrote(5_000)])

        expect(await within(drawer).findByRole('alert')).toHaveTextContent(`Could not refresh the transcript: GET ${TRANSCRIPT_URL} failed: 404 (showing the last copy)`)
        expect(within(drawer).getByText('The rows it had.')).toBeInTheDocument()

        routes[TRANSCRIPT_URL] = rowsNow
        setSubagents([wrote(6_000)])

        expect(await within(drawer).findByText('A row it wrote since.')).toBeInTheDocument()
        expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument()
      })

      it('reads its transcript again for each change, not only the first', async () => {
        const { setSubagents, drawer, fetchStub } = await openDrawer()

        setSubagents([wrote(5_000)])
        await within(drawer).findByText('A row it wrote since.')
        setSubagents([wrote(6_000)])

        await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(3))
      })

      it('reads its transcript once each time the drawer is opened, also when the rows of the last time are still held', async () => {
        const user = userEvent.setup()
        const fetchStub = stubFetch({ [TRANSCRIPT_URL]: rowsItHad })
        renderPanel([scaffold])
        const first = await openTranscript(user, /Transcript of general-purpose/)
        await within(first).findByText('The rows it had.')
        await user.click(within(first).getByRole('button', { name: 'Close transcript' }))
        expect(fetchStub).toHaveBeenCalledTimes(1)

        const second = await openTranscript(user, /Transcript of general-purpose/)
        await within(second).findByText('The rows it had.')
        await settle()

        expect(fetchStub).toHaveBeenCalledTimes(2)
      })

      it('lets a read that is on its way land, and reads once more, however many changes come meanwhile', async () => {
        const { setSubagents, drawer, fetchStub, routes } = await openDrawer()
        const slow = deferred<unknown>()
        const last = deferred<unknown>()
        const answers = [slow, last]
        routes[TRANSCRIPT_URL] = () => answers.shift()?.promise // the first read is slow, and so is the one after it

        setSubagents([wrote(5_000)])
        await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(2))
        setSubagents([wrote(6_000)])
        setSubagents([wrote(7_000)])
        await settle()
        expect(fetchStub).toHaveBeenCalledTimes(2) // not one read for each change, and the one on its way was not given up

        slow.resolve(page([row({ text: 'The rows of the slow read.' })]))

        // that read lands: its rows are shown, and one more read starts after it, for the changes that came meanwhile
        expect(await within(drawer).findByText('The rows of the slow read.')).toBeInTheDocument()
        await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(3))
        last.resolve(rowsNow)
        expect(await within(drawer).findByText('A row it wrote since.')).toBeInTheDocument()
        await settle()
        expect(fetchStub).toHaveBeenCalledTimes(3)
      })

      it('lets a read that began when the window got the focus back land, and reads once more', async () => {
        const { setSubagents, drawer, fetchStub, routes } = await openDrawer()
        const slow = deferred<unknown>()
        const last = deferred<unknown>()
        const answers = [slow, last]
        routes[TRANSCRIPT_URL] = () => answers.shift()?.promise
        act(() => void window.dispatchEvent(new Event('visibilitychange'))) // what is held is stale: it is read again
        await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(2))

        setSubagents([wrote(5_000)]) // the subagent goes on while that read is on its way
        await settle()
        expect(fetchStub).toHaveBeenCalledTimes(2) // the read on its way is not given up

        slow.resolve(page([row({ text: 'The rows of the read the focus began.' })]))
        expect(await within(drawer).findByText('The rows of the read the focus began.')).toBeInTheDocument()
        await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(3))
        last.resolve(rowsNow)

        expect(await within(drawer).findByText('A row it wrote since.')).toBeInTheDocument()
      })

      it('reads once more when a change comes while the first read is still on its way', async () => {
        const user = userEvent.setup()
        const first = deferred<unknown>()
        const second = deferred<unknown>()
        const answers = [first, second]
        const routes: Record<string, unknown> = { [TRANSCRIPT_URL]: () => answers.shift()?.promise }
        const fetchStub = stubFetch(routes)
        const { setSubagents } = renderPanel([scaffold])
        const drawer = await openTranscript(user, /Transcript of general-purpose/)
        await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1))

        setSubagents([wrote(5_000)]) // the subagent went on while the first read was on its way
        await settle()
        expect(fetchStub).toHaveBeenCalledTimes(1)

        first.resolve(rowsItHad) // which may have been read before the change
        await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(2))
        second.resolve(rowsNow)

        expect(await within(drawer).findByText('A row it wrote since.')).toBeInTheDocument()
      })

      it('reads nothing more once the drawer has been closed, whatever came while a read was on its way', async () => {
        const user = userEvent.setup()
        const slow = deferred<unknown>()
        const routes: Record<string, unknown> = { [TRANSCRIPT_URL]: rowsItHad }
        const fetchStub = stubFetch(routes)
        const { setSubagents } = renderPanel([scaffold])
        const drawer = await openTranscript(user, /Transcript of general-purpose/)
        await within(drawer).findByText('The rows it had.')
        routes[TRANSCRIPT_URL] = () => slow.promise
        setSubagents([wrote(5_000)])
        await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(2))
        setSubagents([wrote(6_000)]) // a read is asked for while the other is on its way

        await user.click(within(drawer).getByRole('button', { name: 'Close transcript' }))
        slow.resolve(rowsNow)
        await settle()

        expect(fetchStub).toHaveBeenCalledTimes(2)
      })

      it('reads nothing again when another subagent changes, its transcript included', async () => {
        const other = subagent({ toolUseId: 't2', agentId: 'a2', description: 'Implement Task 2', transcriptPath: '/t/agent-a2.jsonl', transcriptBytes: 800 })
        const { setSubagents, drawer, fetchStub } = await openDrawer([scaffold, other])

        setSubagents([scaffold, { ...other, transcriptBytes: 9_000, activity: 'Running Bash: npm test', status: 'running', finishedAt: null, tokens: tokens({ context: 99_000 }) }])
        await settle()

        expect(fetchStub).toHaveBeenCalledTimes(1)
        expect(within(drawer).queryByText('A row it wrote since.')).not.toBeInTheDocument()
      })

      // What the subagent says it is doing, its status, its finish and its context move with its transcript, but they move without it too
      // (a hook event, a status that the parent's transcript tells), and none of them is a row to read.
      it.each([
        { what: 'what it is doing', change: { activity: 'Running Bash: npm test' } },
        { what: 'its status', change: { status: 'unknown' } },
        { what: 'when it finished', change: { finishedAt: NOW - 1_000 } },
        { what: 'its context', change: { tokens: tokens({ context: 99_000 }) } },
        { what: 'its model, effort and description', change: { model: 'claude-opus-5-5', effort: 'low', description: 'Implement Task 1: the scaffold, again' } },
      ] as { what: string; change: Partial<SubagentSummary> }[])('reads nothing again when $what changes and its transcript does not', async ({ change }) => {
        const { setSubagents, fetchStub } = await openDrawer()

        setSubagents([{ ...scaffold, ...change }])
        await settle()

        expect(fetchStub).toHaveBeenCalledTimes(1)
      })

      it('reads nothing again when a new summary says what the old one did: every frame brings a new object', async () => {
        const { setSubagents, fetchStub } = await openDrawer()

        setSubagents([{ ...scaffold }])
        setSubagents([{ ...scaffold, tokens: tokens({ context: 98_000 }), transcriptBytes: 4_096 }]) // the same values as the fixture's, in an object of their own
        await settle()

        expect(fetchStub).toHaveBeenCalledTimes(1)
      })
    })

    // Ruling R48 (ledger 223): the session is gone. What the drawer holds is what there is: asking the server for more is answered with a 404.
    describe('when the session is no longer tracked', () => {
      const rowsItHad = page([row({ text: 'The rows it had.' })])

      it('keeps the rows it has, does not read again when the window gets the focus back, and shows no alert', async () => {
        const user = userEvent.setup()
        const fetchStub = stubFetch({ [TRANSCRIPT_URL]: rowsItHad })
        const { setRemoved } = renderPanel([scaffold])
        const drawer = await openTranscript(user, /Transcript of general-purpose/)
        await within(drawer).findByText('The rows it had.')
        expect(fetchStub).toHaveBeenCalledTimes(1)

        setRemoved(true)
        stubFetch({})   // from now on the server answers 404, as it does for a session it dropped
        act(() => void window.dispatchEvent(new Event('visibilitychange')))
        act(() => void window.dispatchEvent(new Event('focus')))
        await settle()

        expect(within(drawer).getByText('The rows it had.')).toBeInTheDocument()
        expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument()
      })

      it('reads nothing when the transcript of the subagent has grown, as far as anyone can tell', async () => {
        const user = userEvent.setup()
        const fetchStub = stubFetch({ [TRANSCRIPT_URL]: rowsItHad })
        const { setSubagents, setRemoved } = renderPanel([scaffold])
        await within(await openTranscript(user, /Transcript of general-purpose/)).findByText('The rows it had.')

        setRemoved(true)
        setSubagents([wrote(9_000)])
        await settle()

        expect(fetchStub).toHaveBeenCalledTimes(1)
      })

      it('reads again once the session is tracked again, which a page that has its session back does not do but the panel can', async () => {
        const user = userEvent.setup()
        const routes: Record<string, unknown> = { [TRANSCRIPT_URL]: rowsItHad }
        const fetchStub = stubFetch(routes)
        const { setSubagents, setRemoved } = renderPanel([scaffold], true)
        const drawer = await openTranscript(user, /Transcript of general-purpose/)
        expect(fetchStub).not.toHaveBeenCalled()

        setRemoved(false)

        expect(await within(drawer).findByText('The rows it had.')).toBeInTheDocument()
        setSubagents([wrote(9_000)])
        await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(2))
      })

      it('says that the transcript cannot be read, and asks the server for nothing, when the drawer is opened after the session is gone', async () => {
        const user = userEvent.setup()
        const fetchStub = stubFetch({ [TRANSCRIPT_URL]: rowsItHad })
        renderPanel([scaffold], true)

        const drawer = await openTranscript(user, /Transcript of general-purpose/)

        expect(within(drawer).getByText('This session is no longer tracked, so the transcript of its subagent cannot be read.')).toBeInTheDocument()
        expect(within(drawer).queryByText('loading transcript…')).not.toBeInTheDocument()
        await settle()
        expect(fetchStub).not.toHaveBeenCalled()
      })
    })

    it('says that the transcript is loading until it arrives', async () => {
      const user = userEvent.setup()
      let arrive: (answer: unknown) => void = () => {}
      const fetchStub = stubFetch({ [TRANSCRIPT_URL]: () => new Promise((resolve) => (arrive = resolve)) })
      renderPanel([scaffold])

      const drawer = await openTranscript(user, /Transcript of general-purpose/)
      await waitFor(() => expect(fetchStub).toHaveBeenCalledTimes(1))
      expect(within(drawer).getByText('loading transcript…')).toBeInTheDocument()

      arrive(page([row({ text: 'It arrived.' })]))

      expect(await within(drawer).findByText('It arrived.')).toBeInTheDocument()
      expect(within(drawer).queryByText('loading transcript…')).not.toBeInTheDocument()
    })

    it('says why when the transcript could not be loaded', async () => {
      const user = userEvent.setup()
      renderPanel([scaffold])

      const drawer = await openTranscript(user, /Transcript of general-purpose/)

      expect(await within(drawer).findByRole('alert')).toHaveTextContent(`Could not load the transcript: GET ${TRANSCRIPT_URL} failed: 404`)
    })

    it('says so when the transcript has no rows', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([]) })
      renderPanel([scaffold])

      const drawer = await openTranscript(user, /Transcript of general-purpose/)

      expect(await within(drawer).findByText('no messages yet')).toBeInTheDocument()
    })

    it('shows the transcript from its end, whole and without paging', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page(rowsOf('step', 300), null) })
      renderPanel([scaffold])

      const drawer = await openTranscript(user, /Transcript of general-purpose/)

      // opened on the last row, as a transcript is: the rows in view are the last ones, and the first is a scroll away
      expect(await within(drawer).findByText('step 300')).toBeInTheDocument()
      expect(within(drawer).queryByText('step 1')).not.toBeInTheDocument()
      expect(within(drawer).getAllByRole('listitem')[0]).toHaveAttribute('aria-setsize', '300')
      expect(within(drawer).queryByRole('button', { name: /earlier/i })).not.toBeInTheDocument()
    })

    it('follows the rows a re-read brings while the reader is at the end', async () => {
      const user = userEvent.setup()
      const routes: Record<string, unknown> = { [TRANSCRIPT_URL]: page(rowsOf('step', 300), null) }
      stubFetch(routes)
      const { setSubagents } = renderPanel([scaffold])
      const drawer = await openTranscript(user, /Transcript of general-purpose/)
      await within(drawer).findByText('step 300')

      const scroller = within(drawer).getByRole('region', { name: 'Transcript' })
      const distanceFromEnd = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
      await waitFor(() => expect(distanceFromEnd()).toBeLessThanOrEqual(1))
      await wait(250) // the scroll that opened the list on its end has come to rest

      routes[TRANSCRIPT_URL] = page(rowsOf('step', 303), null)
      setSubagents([wrote(5_000)])

      expect(await within(drawer).findByText('step 303')).toBeInTheDocument()
      await waitFor(() => expect(distanceFromEnd()).toBeLessThanOrEqual(1)) // at the new end: the rows next to the view are in the page too
      expect(within(drawer).queryByText('step 1')).not.toBeInTheDocument()
    })

    it('closes with its button', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      renderPanel([scaffold])
      const drawer = await openTranscript(user, /Transcript of general-purpose/)

      await user.click(within(drawer).getByRole('button', { name: 'Close transcript' }))

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('closes with the escape key', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      renderPanel([scaffold])
      await openTranscript(user, /Transcript of general-purpose/)

      await user.keyboard('{Escape}')

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('puts the focus on the close button when it opens, and gives it back to the button that opened it when it closes', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      renderPanel([scaffold])
      const opener = screen.getByRole('button', { name: /Transcript of general-purpose/ })

      const drawer = await openTranscript(user, /Transcript of general-purpose/)
      expect(within(drawer).getByRole('button', { name: 'Close transcript' })).toHaveFocus()

      await user.keyboard('{Escape}')
      expect(opener).toHaveFocus()
    })

    it('closes when the subagent it shows is no longer in the list', async () => {
      const user = userEvent.setup()
      stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      const { setSubagents } = renderPanel([scaffold])
      await openTranscript(user, /Transcript of general-purpose/)

      setSubagents([])

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('stays closed when the subagent it showed leaves the list and comes back: nothing reopens it, nothing takes the focus', async () => {
      const user = userEvent.setup()
      const fetchStub = stubFetch({ [TRANSCRIPT_URL]: page([row()]) })
      const { setSubagents } = renderPanel([scaffold])
      await openTranscript(user, /Transcript of general-purpose/)
      setSubagents([])
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

      setSubagents([scaffold])
      await settle()

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(fetchStub).toHaveBeenCalledTimes(1)
      expect(document.activeElement).not.toHaveAttribute('aria-label', 'Close transcript')
    })

    it('starts over for the subagent it is switched to: one read for it, and the focus goes back to the button that was used', async () => {
      const user = userEvent.setup()
      const other = subagent({ toolUseId: 't2', agentId: 'a2', description: 'Implement Task 2', activity: 'Running Bash: ls', transcriptPath: '/t/agent-a2.jsonl' })
      const fetchStub = stubFetch({
        '/api/sessions/s1/subagents/a1/transcript': page([row({ text: 'from the first' })]),
        '/api/sessions/s1/subagents/a2/transcript': page([row({ text: 'from the second' })]),
      })
      renderPanel([scaffold, other])
      const first = await openTranscript(user, /Transcript of general-purpose: Implement Task 1/)
      await within(first).findByText('from the first')

      // the drawer is not modal: the button of another subagent can be used while it is open
      const second = screen.getByRole('button', { name: /Transcript of general-purpose: Implement Task 2/ })
      await user.click(second)

      const drawer = await screen.findByRole('dialog', { name: /general-purpose · claude-sonnet-5-5 · max/ })
      expect(await within(drawer).findByText('from the second')).toBeInTheDocument()
      expect(within(drawer).queryByText('from the first')).not.toBeInTheDocument()
      await settle()
      expect(fetchStub).toHaveBeenCalledTimes(2)
      expect(within(drawer).getByRole('button', { name: 'Close transcript' })).toHaveFocus()

      await user.keyboard('{Escape}')

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(second).toHaveFocus()
    })

    it('shows the transcript of the subagent that was clicked, when there are several', async () => {
      const user = userEvent.setup()
      stubFetch({
        '/api/sessions/s1/subagents/a1/transcript': page([row({ text: 'from the first' })]),
        '/api/sessions/s1/subagents/a2/transcript': page([row({ text: 'from the second' })]),
      })
      renderPanel([
        { ...scaffold, toolUseId: 't1', agentId: 'a1', description: 'First one', startedAt: NOW - 200_000 },
        { ...scaffold, toolUseId: 't2', agentId: 'a2', description: 'Second one', startedAt: NOW - 100_000 },
      ])

      const drawer = await openTranscript(user, /Transcript of general-purpose: First one/)

      expect(await within(drawer).findByText('from the first')).toBeInTheDocument()
      expect(within(drawer).queryByText('from the second')).not.toBeInTheDocument()
    })
  })
})
