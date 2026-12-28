import type { ActivityEvent } from '@taskmaster/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchActivity, fetchLedgerRow, type StreamHandlers, subscribe } from '../api/client'
import { formatClock } from '../lib/format'
import { deferred, settle } from '../test/async'
import { latestStream, stubEventSource } from '../test/fakes'
import { activityEvent, ledgerRow } from '../test/fixtures'
import { testQueryClient } from '../test/queryClient'
import { Activity } from './Activity'

// The client is mocked whole: what the page asks of the API is "which function, with which arguments", and the stream is a function
// that hands back a way to stop listening. The handlers it was given are what a test plays frames with (the stream itself is the
// client's, and is tested there and with the hook).
vi.mock('../api/client', () => ({
  fetchActivity: vi.fn(),
  fetchLedgerRow: vi.fn(),
  subscribe: vi.fn(),
}))

// A row shows its time through `formatClock`, once each time it renders: calls to it tell how many rows were rendered.
vi.mock('../lib/format', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/format')>()
  return { ...actual, formatClock: vi.fn(actual.formatClock) }
})

/** A moment today in the local zone, so that the time of day a row shows does not depend on the zone the tests run in. */
const at = (hours: number, minutes: number, seconds: number) => new Date(2026, 9, 22, hours, minutes, seconds).getTime()

// Three events of two repos, in the order the API answers: newest first. The page keeps that order (it does not sort).
const newest = activityEvent({ id: 'e3', at: at(14, 5, 9), repo: 'Backend/pipelines', kind: 'tool', summary: 'Running Bash: npm test', sessionId: 's1' })
const middle = activityEvent({ id: 'e2', at: at(14, 3, 40), repo: 'Frontend/storefront-web', kind: 'prompt', summary: 'Fix the filter chips', sessionId: 's2' })
const oldest = activityEvent({ id: 'e1', at: at(13, 58, 2), repo: 'Backend/pipelines', kind: 'subagent.start', summary: 'Spawned researcher', sessionId: 's1' })
const feed = [newest, middle, oldest]

const KINDS: ActivityEvent['kind'][] = [
  'prompt',
  'tool',
  'permission',
  'subagent.start',
  'subagent.stop',
  'stop',
  'notification',
  'session.start',
  'session.end',
  'glossary',
  'kb',
  'notify',
]

function renderFeed() {
  return render(
    <QueryClientProvider client={testQueryClient()}>
      <MemoryRouter>
        <Activity />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** Renders the page once the first list is on screen. */
async function renderLoaded(events: ActivityEvent[] = feed) {
  vi.mocked(fetchActivity).mockResolvedValue(events)
  renderFeed()
  await screen.findByRole('table', { name: 'Activity' })
}

/** The rows of the events, top to bottom: the rows of the table that open (a day divider, the head and a row that is open's ledger row do not). */
const rows = () =>
  within(screen.getByRole('table', { name: 'Activity' }))
    .getAllByRole('row')
    .filter((row) => within(row).queryByRole('button') !== null)

/** The rows on screen, top to bottom, each named by what it says. */
function expectRows(...summaries: string[]) {
  expect(rows().map((row) => row.textContent)).toEqual(summaries.map((summary) => expect.stringContaining(summary)))
}

const kindChips = () => within(screen.getByRole('group', { name: 'Filter by kind' })).getAllByRole('button')
const kindChip = (kind: string) => within(screen.getByRole('group', { name: 'Filter by kind' })).getByRole('button', { name: kind })
const repoSelect = () => screen.getByRole('combobox', { name: 'repo' })
const rowButton = (summary: string) => screen.getByRole('button', { name: new RegExp(summary) })

/** The handlers the page gave the stream: what a frame of the stream calls. */
function stream(): StreamHandlers {
  const handlers = vi.mocked(subscribe).mock.lastCall?.[0]
  if (handlers === undefined) throw new Error('the page has not started listening to the stream')
  return handlers
}

beforeEach(() => {
  vi.mocked(fetchActivity).mockReset()
  vi.mocked(fetchLedgerRow).mockReset()
  vi.mocked(subscribe).mockReset()
  vi.mocked(subscribe).mockReturnValue(() => undefined)
  vi.mocked(fetchLedgerRow).mockResolvedValue(ledgerRow({ id: 'e3', payload: { tool_name: 'Bash', tool_input: { command: 'npm test --silent' } } }))
})

describe('Activity page', () => {
  describe('the list', () => {
    it('shows the events newest first, in the order the server gives them', async () => {
      await renderLoaded()

      expectRows('Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
    })

    it('asks the server for the newest 200 events', async () => {
      await renderLoaded()

      expect(fetchActivity).toHaveBeenCalledTimes(1)
      expect(fetchActivity).toHaveBeenCalledWith({ limit: 200 })
    })

    it('shows the time of day, the repo, the kind and the summary of an event, and links to its session', async () => {
      await renderLoaded()

      const row = within(rows()[0])
      expect(row.getByText('14:05:09')).toBeInTheDocument()
      expect(row.getByText('Backend/pipelines')).toBeInTheDocument()
      expect(row.getByText('tool')).toBeInTheDocument()
      expect(row.getByText('Running Bash: npm test')).toBeInTheDocument()
      expect(row.getByRole('link')).toHaveAttribute('href', '/terminals/s1')
      expect(within(rows()[1]).getByRole('link')).toHaveAttribute('href', '/terminals/s2')
    })

    it('names the button of an event by what the event says, and describes it by its time, repo and kind', async () => {
      await renderLoaded()

      const button = rowButton('Running Bash: npm test')
      expect(button).toHaveAccessibleName('Running Bash: npm test')
      expect(button).toHaveAccessibleDescription('14:05:09 Backend/pipelines tool')
    })

    it('links to the session by an address that holds whatever its id holds', async () => {
      await renderLoaded([activityEvent({ id: 'odd', sessionId: 'a/b c' })])

      expect(within(rows()[0]).getByRole('link')).toHaveAttribute('href', '/terminals/a%2Fb%20c')
    })

    it('calls the workspace root by that name', async () => {
      await renderLoaded([activityEvent({ id: 'r1', repo: '.', summary: 'Spawned scout' })])

      expect(within(rows()[0]).getByText('workspace root')).toBeInTheDocument()
    })

    it('says so when an event has no repo, and gives no link when it has no session', async () => {
      await renderLoaded([activityEvent({ id: 'n1', repo: '', sessionId: '', summary: 'Notification' })])

      expect(within(rows()[0]).getByText('no repo')).toBeInTheDocument()
      expect(within(rows()[0]).queryByRole('link')).not.toBeInTheDocument()
    })

    it('says so while it loads, and when there is no activity', async () => {
      const first = deferred<ActivityEvent[]>()
      vi.mocked(fetchActivity).mockReturnValue(first.promise)
      renderFeed()

      expect(screen.getByText('loading…')).toBeInTheDocument()

      first.resolve([])

      expect(await screen.findByText('no events yet')).toBeInTheDocument()
      expect(screen.queryByText('loading…')).not.toBeInTheDocument()
    })

    it('says so when the activity cannot be loaded', async () => {
      vi.mocked(fetchActivity).mockRejectedValue(new Error('GET /api/activity?limit=200 failed: 500'))
      renderFeed()

      const alert = await screen.findByRole('alert')

      expect(alert).toHaveTextContent('Could not load activity')
      expect(alert).toHaveTextContent('500')
      expect(screen.queryByText('loading…')).not.toBeInTheDocument()
    })
  })

  describe('the look of a line', () => {
    it('colours the kind word: prompt blue, permission amber, stop green, the others fg2', async () => {
      await renderLoaded([
        activityEvent({ id: 'k1', at: at(14, 0, 4), kind: 'prompt', summary: 'a' }),
        activityEvent({ id: 'k2', at: at(14, 0, 3), kind: 'permission', summary: 'b' }),
        activityEvent({ id: 'k3', at: at(14, 0, 2), kind: 'stop', summary: 'c' }),
        activityEvent({ id: 'k4', at: at(14, 0, 1), kind: 'tool', summary: 'd' }),
      ])

      const word = (index: number, kind: string) => within(rows()[index]).getByText(kind)
      expect(word(0, 'prompt')).toHaveClass('text-term-blue')
      expect(word(1, 'permission')).toHaveClass('text-term-amber')
      expect(word(2, 'stop')).toHaveClass('text-term-green')
      expect(word(3, 'tool')).toHaveClass('text-term-fg2')
    })

    it('writes the day rule as ── date ──, dim', async () => {
      await renderLoaded()

      const rule = screen.getByRole('separator')
      expect(rule).toHaveTextContent('── 2026-10-22 ──')
      expect(rule).toHaveClass('text-term-dim')
    })

    it('shows the session as a dim short id link without underline', async () => {
      await renderLoaded([activityEvent({ id: 'long', sessionId: 'abcdef1234567890' })])

      const link = within(rows()[0]).getByRole('link')
      expect(link).toHaveTextContent('abcdef12')
      expect(link).toHaveAttribute('href', '/terminals/abcdef1234567890')
      expect(link).toHaveClass('text-term-dim', 'no-underline')
    })

    it('keeps the cells from widening the page: the time is tabular, the summary truncates, repo and session hide below 768 px', async () => {
      await renderLoaded()

      const row = within(rows()[0])
      expect(row.getByText('14:05:09')).toHaveClass('tabular-nums')
      expect(row.getByText('Running Bash: npm test')).toHaveClass('truncate')
      expect(row.getByText('Backend/pipelines')).toHaveClass('hidden', 'md:block', 'min-w-0', 'truncate')
      expect(row.getByRole('link').parentElement).toHaveClass('hidden', 'md:block')
    })

    it('has the prompt "activity"', async () => {
      await renderLoaded()

      expect(screen.getByTestId('prompt')).toHaveTextContent('activity')
    })
  })

  describe('when the list is read again', () => {
    it('says it is loading, not that nothing matches, while the list for a new filter is read', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      // No row of the other repo is of a kind that is still on: what the page has for that repo is nothing, until the server answers.
      await user.click(kindChip('prompt'))
      const slow = deferred<ActivityEvent[]>()
      vi.mocked(fetchActivity).mockReturnValue(slow.promise)

      await user.selectOptions(repoSelect(), 'Frontend/storefront-web')

      expect(screen.getByText('loading…')).toBeInTheDocument()
      expect(screen.queryByText('no events match these filters')).not.toBeInTheDocument()

      slow.resolve([])

      expect(await screen.findByText('no events match these filters')).toBeInTheDocument()
    })

    it('marks the list busy while the list for a new filter is read', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      const slow = deferred<ActivityEvent[]>()
      vi.mocked(fetchActivity).mockReturnValue(slow.promise)
      expect(screen.getByRole('table', { name: 'Activity' })).toHaveAttribute('aria-busy', 'false')

      await user.selectOptions(repoSelect(), 'Backend/pipelines')

      expect(screen.getByRole('table', { name: 'Activity' })).toHaveAttribute('aria-busy', 'true')

      slow.resolve([newest, oldest])

      await waitFor(() => expect(screen.getByRole('table', { name: 'Activity' })).toHaveAttribute('aria-busy', 'false'))
    })

    it('keeps the list on screen, and says why, when reading it again fails', async () => {
      await renderLoaded()
      vi.mocked(fetchActivity).mockRejectedValue(new Error('GET /api/activity?limit=200 failed: 502'))

      act(() => stream().open?.())
      act(() => stream().open?.())

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('Could not load activity')
      expect(alert).toHaveTextContent('502')
      expect(alert).toHaveTextContent('showing the last list')
      expectRows('Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
    })
  })

  describe('filtering by repo', () => {
    it('offers every repo that is on the list, after "all"', async () => {
      await renderLoaded()

      const options = within(repoSelect()).getAllByRole('option')
      expect(options.map((option) => option.textContent)).toEqual(['all', 'Backend/pipelines', 'Frontend/storefront-web'])
      expect(repoSelect()).toHaveValue('')
    })

    it('hides the events of the other repos when a repo is chosen, and asks the server for that repo', async () => {
      const user = userEvent.setup()
      await renderLoaded()

      await user.selectOptions(repoSelect(), 'Frontend/storefront-web')
      expectRows('Fix the filter chips')
      await settle()

      // The server is asked for the repo, and the page filters what it has as well: the answer here is the whole list again.
      expect(fetchActivity).toHaveBeenLastCalledWith({ limit: 200, repo: 'Frontend/storefront-web' })
      expectRows('Fix the filter chips')
    })

    it('shows every event again when "all" is chosen', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      await user.selectOptions(repoSelect(), 'Backend/pipelines')
      expectRows('Running Bash: npm test', 'Spawned researcher')

      await user.selectOptions(repoSelect(), 'all')

      expectRows('Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
    })

    it('goes on offering the other repos once the list is down to one', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      // The server answers a repo with that repo's events only.
      vi.mocked(fetchActivity).mockResolvedValue([newest, oldest])

      await user.selectOptions(repoSelect(), 'Backend/pipelines')
      await settle()

      expect(fetchActivity).toHaveBeenLastCalledWith({ limit: 200, repo: 'Backend/pipelines' })
      expectRows('Running Bash: npm test', 'Spawned researcher')
      expect(within(repoSelect()).getAllByRole('option').map((option) => option.textContent)).toEqual(['all', 'Backend/pipelines', 'Frontend/storefront-web'])
    })

    it('says so when no event is of the chosen repo', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      vi.mocked(fetchActivity).mockResolvedValue([])

      await user.selectOptions(repoSelect(), 'Frontend/storefront-web')

      expect(await screen.findByText('no events match these filters')).toBeInTheDocument()
    })
  })

  describe('filtering by kind', () => {
    it('has a chip for every kind, all of them on', async () => {
      await renderLoaded()

      expect(kindChips().map((chip) => chip.textContent)).toEqual(KINDS.map((kind) => `✓ ${kind}`))
      expect(kindChips().every((chip) => chip.getAttribute('aria-pressed') === 'true')).toBe(true)
      // An on chip is fg; the kind colours belong to the word on a line.
      expect(kindChip('prompt')).toHaveClass('text-term-fg')
      expect(kindChip('permission')).toHaveClass('text-term-fg')
      expect(kindChip('permission')).not.toHaveClass('text-term-amber')
    })

    it('hides the events of a kind when its chip is switched off, and brings them back when it is switched on', async () => {
      const user = userEvent.setup()
      await renderLoaded()

      await user.click(kindChip('tool'))

      expect(kindChip('tool')).toHaveAttribute('aria-pressed', 'false')
      expectRows('Fix the filter chips', 'Spawned researcher')

      await user.click(kindChip('tool'))

      expect(kindChip('tool')).toHaveAttribute('aria-pressed', 'true')
      expectRows('Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
    })

    it('filters what it has, without asking the server again, while more than one kind is on', async () => {
      const user = userEvent.setup()
      await renderLoaded()

      await user.click(kindChip('tool'))
      await user.click(kindChip('prompt'))

      expectRows('Spawned researcher')
      expect(fetchActivity).toHaveBeenCalledTimes(1)
    })

    it('keeps the events that come while a kind is off, for when it is on again, and reads nothing', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      await user.click(kindChip('tool'))

      act(() => {
        stream().activity?.(activityEvent({ id: 'e5', at: at(14, 6, 0), kind: 'tool', summary: 'Tool call while tool is off' }))
        stream().activity?.(activityEvent({ id: 'e6', at: at(14, 6, 5), kind: 'prompt', summary: 'Prompt while tool is off' }))
      })
      expectRows('Prompt while tool is off', 'Fix the filter chips', 'Spawned researcher')
      await user.click(kindChip('tool'))

      expectRows('Prompt while tool is off', 'Tool call while tool is off', 'Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
      expect(fetchActivity).toHaveBeenCalledTimes(1)
    })

    it('keeps an event that arrived on the stream when its kind goes off and another event comes, and shows it when the kind is on again', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      act(() => stream().activity?.(activityEvent({ id: 'e5', at: at(14, 6, 0), kind: 'tool', summary: 'Tool call from the stream' })))
      expectRows('Tool call from the stream', 'Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')

      await user.click(kindChip('tool'))
      act(() => stream().activity?.(activityEvent({ id: 'e6', at: at(14, 6, 5), kind: 'prompt', summary: 'Prompt that comes meanwhile' })))
      expectRows('Prompt that comes meanwhile', 'Fix the filter chips', 'Spawned researcher')
      await user.click(kindChip('tool'))

      expectRows('Prompt that comes meanwhile', 'Tool call from the stream', 'Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
      expect(fetchActivity).toHaveBeenCalledTimes(1)
    })

    it('keeps what is on screen when events of a kind that is off come in their hundreds', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      await user.click(kindChip('tool'))
      act(() => stream().activity?.(activityEvent({ id: 'p1', at: at(14, 6, 0), kind: 'prompt', summary: 'A prompt that is on screen' })))
      expectRows('A prompt that is on screen', 'Fix the filter chips', 'Spawned researcher')

      // More than the 200 that the server's list would have, all of the kind that is off and all newer than the prompt.
      act(() => {
        for (let index = 0; index < 250; index += 1) stream().activity?.(activityEvent({ id: `t${index}`, at: at(14, 7, 0) + index * 1000, kind: 'tool', summary: `Tool call ${index}` }))
      })

      expectRows('A prompt that is on screen', 'Fix the filter chips', 'Spawned researcher')
      expect(fetchActivity).toHaveBeenCalledTimes(1)
    })

    it('asks the server for the kind when it is the only one left on', async () => {
      const user = userEvent.setup()
      await renderLoaded()

      for (const kind of KINDS.filter((name) => name !== 'prompt')) await user.click(kindChip(kind))
      await settle()

      expect(fetchActivity).toHaveBeenLastCalledWith({ limit: 200, kind: 'prompt' })
      expectRows('Fix the filter chips')
    })

    it('says so when every kind is switched off', async () => {
      const user = userEvent.setup()
      await renderLoaded()

      for (const kind of KINDS) await user.click(kindChip(kind))

      expect(await screen.findByText('no events match these filters')).toBeInTheDocument()
    })
  })

  describe('opening an event', () => {
    it('shows the raw payload of its ledger row as JSON in a <pre> when the row is clicked', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      const button = rowButton('Running Bash: npm test')
      expect(button).toHaveAttribute('aria-expanded', 'false')

      await user.click(button)

      const region = await screen.findByRole('region', { name: /Running Bash: npm test/ })
      const payload = within(region).getByText(/npm test --silent/)
      expect(payload.tagName).toBe('PRE')
      expect(payload.textContent).toBe(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test --silent' } }, null, 2))
      expect(button).toHaveAttribute('aria-expanded', 'true')
      expect(button).toHaveAttribute('aria-controls', region.id)
      // with the time of the event, so that the ledger opens the files of the days around it and not all of them
      expect(fetchLedgerRow).toHaveBeenCalledWith('e3', newest.at)
    })

    it('opens and folds when anything on its line is clicked, as the whole line was its button, but not when its session link is', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      const button = rowButton('Running Bash: npm test')

      await user.click(within(rows()[0]).getByText('14:05:09'))
      expect(button).toHaveAttribute('aria-expanded', 'true')
      expect(await screen.findByRole('region', { name: /Running Bash: npm test/ })).toBeInTheDocument()

      await user.click(within(rows()[0]).getByText('tool'))
      expect(button).toHaveAttribute('aria-expanded', 'false')

      await user.click(within(rows()[0]).getByRole('link'))
      expect(button).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('region')).not.toBeInTheDocument()
    })

    it('says which ledger event the payload is of', async () => {
      const user = userEvent.setup()
      await renderLoaded()

      await user.click(rowButton('Running Bash: npm test'))

      expect(await within(await screen.findByRole('region', { name: /Running Bash/ })).findByText('hook.PreToolUse')).toBeInTheDocument()
    })

    it('does not ask for a ledger row before its row is opened, and opens one row only', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      expect(fetchLedgerRow).not.toHaveBeenCalled()

      await user.click(rowButton('Fix the filter chips'))

      await screen.findByRole('region', { name: /Fix the filter chips/ })
      expect(screen.getAllByRole('region')).toHaveLength(1)
      expect(fetchLedgerRow).toHaveBeenCalledTimes(1)
      expect(fetchLedgerRow).toHaveBeenCalledWith('e2', middle.at)
      expect(rowButton('Running Bash: npm test')).toHaveAttribute('aria-expanded', 'false')
    })

    it('says it is loading while the ledger row is on its way', async () => {
      const user = userEvent.setup()
      const row = deferred<ReturnType<typeof ledgerRow>>()
      vi.mocked(fetchLedgerRow).mockReturnValue(row.promise)
      await renderLoaded()

      await user.click(rowButton('Running Bash: npm test'))

      expect(await screen.findByText('Loading ledger row…')).toBeInTheDocument()

      row.resolve(ledgerRow({ id: 'e3', payload: { tool_name: 'Bash' } }))

      expect(await screen.findByText(/"tool_name": "Bash"/)).toBeInTheDocument()
      expect(screen.queryByText('Loading ledger row…')).not.toBeInTheDocument()
    })

    it('reads the ledger row once: folding the row and opening it again shows it without another request', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      const button = rowButton('Running Bash: npm test')

      await user.click(button)
      await screen.findByText(/npm test --silent/)
      await user.click(button)

      expect(button).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText(/npm test --silent/)).not.toBeInTheDocument()

      await user.click(button)

      expect(screen.getByText(/npm test --silent/)).toBeInTheDocument()
      expect(fetchLedgerRow).toHaveBeenCalledTimes(1)
    })

    it('says "no ledger row", and asks for nothing, for an event that has no ledger row', async () => {
      const user = userEvent.setup()
      await renderLoaded([activityEvent({ id: 'old1', ledgerId: null, summary: 'Prompt from a transcript' })])

      await user.click(rowButton('Prompt from a transcript'))

      expect(within(await screen.findByRole('region', { name: /Prompt from a transcript/ })).getByText('no ledger row')).toBeInTheDocument()
      expect(fetchLedgerRow).not.toHaveBeenCalled()
    })

    it('says so when the ledger has no row with that id', async () => {
      const user = userEvent.setup()
      vi.mocked(fetchLedgerRow).mockResolvedValue(null)
      await renderLoaded()

      await user.click(rowButton('Running Bash: npm test'))

      expect(await screen.findByText('The ledger has no row with this id.')).toBeInTheDocument()
    })

    it('says why the ledger row could not be read, and reads it again when the row is opened again', async () => {
      const user = userEvent.setup()
      vi.mocked(fetchLedgerRow).mockRejectedValueOnce(new Error('GET /api/ledger?id=e3 failed: 500'))
      await renderLoaded()
      const button = rowButton('Running Bash: npm test')

      await user.click(button)

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('Could not load the ledger row')
      expect(alert).toHaveTextContent('500')

      await user.click(button)
      await user.click(button)

      expect(await screen.findByText(/npm test --silent/)).toBeInTheDocument()
      expect(fetchLedgerRow).toHaveBeenCalledTimes(2)
    })
  })

  describe('live', () => {
    it('listens to the stream for activity, and for the stream opening again', async () => {
      await renderLoaded()

      expect(subscribe).toHaveBeenCalledTimes(1)
      expect(stream().activity).toBeTypeOf('function')
      expect(stream().open).toBeTypeOf('function')
    })

    it('puts an event that arrives on the stream at the top', async () => {
      await renderLoaded()

      act(() => stream().activity?.(activityEvent({ id: 'e4', at: at(14, 6, 30), repo: 'Backend/pipelines', kind: 'prompt', summary: 'Run the migration', sessionId: 's3' })))

      expectRows('Run the migration', 'Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
      expect(within(rows()[0]).getByText('14:06:30')).toBeInTheDocument()
    })

    it('renders no row but the one that opens, and none but the new one when an event arrives', async () => {
      const user = userEvent.setup()
      await renderLoaded(Array.from({ length: 50 }, (_, index) => activityEvent({ id: `old-${index}`, at: at(12, 0, 0) - index * 1000, summary: `Event ${index}` })))
      vi.mocked(formatClock).mockClear()

      await user.click(rowButton('Event 7$'))

      expect(formatClock).toHaveBeenCalledTimes(1)
      vi.mocked(formatClock).mockClear()

      act(() => stream().activity?.(activityEvent({ id: 'fresh', at: at(12, 5, 0), summary: 'Fresh' })))

      expect(formatClock).toHaveBeenCalledTimes(1)
      expect(rows()).toHaveLength(51)
    })

    it('shows an event that is both on the list and on the stream once', async () => {
      await renderLoaded()

      act(() => stream().activity?.(newest))

      expectRows('Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
    })

    it('leaves out an event of another repo, or of a kind that is switched off, while it filters', async () => {
      const user = userEvent.setup()
      await renderLoaded()
      await user.selectOptions(repoSelect(), 'Backend/pipelines')
      await user.click(kindChip('subagent.start'))

      act(() => {
        stream().activity?.(activityEvent({ id: 'e4', at: at(14, 6, 0), repo: 'Frontend/storefront-web', kind: 'tool', summary: 'Other repo' }))
        stream().activity?.(activityEvent({ id: 'e5', at: at(14, 6, 1), repo: 'Backend/pipelines', kind: 'subagent.start', summary: 'Other kind' }))
        stream().activity?.(activityEvent({ id: 'e6', at: at(14, 6, 2), repo: 'Backend/pipelines', kind: 'tool', summary: 'Wanted' }))
      })

      expectRows('Wanted', 'Running Bash: npm test')
    })

    it('shows the list when the stream opens after the first read failed', async () => {
      vi.mocked(fetchActivity).mockRejectedValueOnce(new Error('GET /api/activity?limit=200 failed: 502'))
      vi.mocked(fetchActivity).mockResolvedValue(feed)
      renderFeed()
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load activity')
      expect(screen.queryByRole('table', { name: 'Activity' })).not.toBeInTheDocument()

      // The API was down when the page came and is up now: that is what opens the stream.
      act(() => stream().open?.())

      expect(await screen.findByRole('table', { name: 'Activity' })).toBeInTheDocument()
      expectRows('Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('reads the list again each time the stream opens, to get what happened while it was not open', async () => {
      await renderLoaded()

      vi.mocked(fetchActivity).mockResolvedValue([activityEvent({ id: 'e8', at: at(14, 30, 0), summary: 'Before the stream opened' }), ...feed])
      act(() => stream().open?.())
      expect(await screen.findByText('Before the stream opened')).toBeInTheDocument()
      expect(fetchActivity).toHaveBeenCalledTimes(2)

      vi.mocked(fetchActivity).mockResolvedValue([activityEvent({ id: 'e9', at: at(15, 0, 0), summary: 'While the API was away' }), ...feed])
      act(() => stream().open?.())

      expect(await screen.findByText('While the API was away')).toBeInTheDocument()
      expect(fetchActivity).toHaveBeenCalledTimes(3)
    })

    it('leaves the first read alone when the stream opens while it is on its way', async () => {
      const first = deferred<ActivityEvent[]>()
      vi.mocked(fetchActivity).mockReturnValue(first.promise)
      renderFeed()

      act(() => stream().open?.())
      await settle()
      first.resolve(feed)

      await screen.findByRole('table', { name: 'Activity' })
      expect(fetchActivity).toHaveBeenCalledTimes(1)
    })
  })

  describe('a frame of the stream that is not an event', () => {
    it('is skipped: the page does not throw, and the next frame that is an event is shown', async () => {
      // The real stream, over the fake EventSource, so that the frame goes the way it does in the browser.
      const real = await vi.importActual<typeof import('../api/client')>('../api/client')
      stubEventSource()
      vi.mocked(subscribe).mockImplementation(real.subscribe)
      await renderLoaded()

      // No time: the row would have no time of day to show, and the page cannot make a date of it.
      act(() => latestStream().emitText('activity', JSON.stringify({ ...activityEvent({ id: 'no-time', summary: 'Nothing to say when' }), at: undefined })))
      expectRows('Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
      expect(screen.queryByText('Nothing to say when')).not.toBeInTheDocument()

      act(() => latestStream().emit('activity', activityEvent({ id: 'e4', at: at(14, 6, 30), summary: 'An event' })))

      expectRows('An event', 'Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
    })
  })

  describe('the days', () => {
    const day = (month: number, date: number, hours: number, minutes: number, seconds = 0) => new Date(2026, month - 1, date, hours, minutes, seconds).getTime()

    /** What is in the body of the table, top to bottom: "day 2026-10-23" for a divider, "row" for an event. */
    function listShape(): string[] {
      const [body] = within(screen.getByRole('table', { name: 'Activity' })).getAllByRole('rowgroup')
      return within(body)
        .getAllByRole('row')
        .map((row) => {
          const divider = within(row).queryByRole('separator')
          return divider === null ? 'row' : `day ${divider.textContent?.replaceAll('──', '').trim()}`
        })
    }

    const overMidnight = [
      activityEvent({ id: 'a3', at: day(10, 23, 0, 10), summary: 'Past midnight' }),
      activityEvent({ id: 'a2', at: day(10, 22, 23, 50), summary: 'Before midnight' }),
      activityEvent({ id: 'a1', at: day(10, 22, 8, 0), summary: 'In the morning' }),
    ]

    it('puts a divider with the date above the first row, and one wherever the date changes', async () => {
      await renderLoaded(overMidnight)

      expect(listShape()).toEqual(['day 2026-10-23', 'row', 'day 2026-10-22', 'row', 'row'])
      expectRows('Past midnight', 'Before midnight', 'In the morning')
    })

    it('has one divider, on top, for events of one day', async () => {
      await renderLoaded()

      expect(listShape()).toEqual(['day 2026-10-22', 'row', 'row', 'row'])
    })

    it('is not interactive: a divider is a separator and not a row, a button or a link', async () => {
      await renderLoaded(overMidnight)

      const dividers = screen.getAllByRole('separator')
      expect(dividers).toHaveLength(2)
      for (const divider of dividers) {
        expect(within(divider).queryByRole('button')).not.toBeInTheDocument()
        expect(within(divider).queryByRole('link')).not.toBeInTheDocument()
      }
      expect(rows()).toHaveLength(3)
    })

    it('adds the divider of a new day when an event of that day arrives', async () => {
      await renderLoaded()

      act(() => stream().activity?.(activityEvent({ id: 'next', at: day(10, 23, 0, 5), summary: 'The next day' })))

      expect(listShape()).toEqual(['day 2026-10-23', 'row', 'day 2026-10-22', 'row', 'row', 'row'])
      expectRows('The next day', 'Running Bash: npm test', 'Fix the filter chips', 'Spawned researcher')
    })

    it('adds no divider for an event of the day that is on top', async () => {
      await renderLoaded()

      act(() => stream().activity?.(activityEvent({ id: 'same', at: at(14, 6, 30), summary: 'The same day' })))

      expect(listShape()).toEqual(['day 2026-10-22', 'row', 'row', 'row', 'row'])
    })

    it('puts a divider in the middle when a late event is of a day the list had no event of', async () => {
      await renderLoaded([
        activityEvent({ id: 'b2', at: day(10, 24, 12, 0), summary: 'On the 24th' }),
        activityEvent({ id: 'b1', at: day(10, 22, 12, 0), summary: 'On the 22nd' }),
      ])

      act(() => stream().activity?.(activityEvent({ id: 'late', at: day(10, 23, 12, 0), summary: 'On the 23rd' })))

      expect(listShape()).toEqual(['day 2026-10-24', 'row', 'day 2026-10-23', 'row', 'day 2026-10-22', 'row'])
      expectRows('On the 24th', 'On the 23rd', 'On the 22nd')
    })

    it('does not count the dividers among the rows, nor against the 200 events the feed holds', async () => {
      // 200 events over three days.
      const many = Array.from({ length: 200 }, (_, index) => {
        const date = index < 80 ? 24 : index < 160 ? 23 : 22
        return activityEvent({ id: `m${index}`, at: day(10, date, 12, 0) - index * 1000, summary: `Event ${index}` })
      })
      await renderLoaded(many)

      expect(rows()).toHaveLength(200)
      expect(screen.getAllByRole('separator')).toHaveLength(3)
      expect(screen.getAllByRole('separator').map((divider) => divider.textContent)).toEqual(['── 2026-10-24 ──', '── 2026-10-23 ──', '── 2026-10-22 ──'])
    })

    it('renders no row again for the divider that an event of a new day brings', async () => {
      await renderLoaded(Array.from({ length: 30 }, (_, index) => activityEvent({ id: `d${index}`, at: day(10, 22, 12, 0) - index * 1000, summary: `Event ${index}` })))
      vi.mocked(formatClock).mockClear()

      act(() => stream().activity?.(activityEvent({ id: 'tomorrow', at: day(10, 23, 9, 0), summary: 'Tomorrow' })))

      expect(formatClock).toHaveBeenCalledTimes(1)
      expect(screen.getAllByRole('separator')).toHaveLength(2)
    })
  })
})
