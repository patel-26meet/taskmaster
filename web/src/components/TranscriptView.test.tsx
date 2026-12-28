import type { TranscriptRow } from '@taskmaster/shared'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { settle, wait } from '../test/async'
import { row, rowsOf, toolCall, toolResult } from '../test/fixtures'
import { stubLayout } from '../test/layout'
import { TranscriptView } from './TranscriptView'

// The real `useVirtualizer` runs here, in a scroller of 400 px with rows of 40 px (see stubLayout).
const ROW_PX = 40

beforeEach(() => {
  stubLayout(400, ROW_PX)
})

type Props = ComponentProps<typeof TranscriptView>

/** How far the list is scrolled from its end, in px: 0 when the reader is at the end. */
function distanceFromEnd(): number {
  const scroller = screen.getByRole('region', { name: 'Transcript' })
  return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
}

function renderView(over: Partial<Props> = {}) {
  const props: Props = { rows: [], hasEarlier: false, onLoadEarlier: vi.fn(), ...over }
  const view = render(<TranscriptView {...props} />)
  return { ...view, props }
}

function aTool(id: string, name: string, summary: string, over: Partial<TranscriptRow> = {}): TranscriptRow {
  return toolCall(id, { tool: { name, summary, id }, ...over })
}

describe('TranscriptView', () => {
  describe('tool rows', () => {
    it('shows a tool call collapsed as its name and summary, and its input once it is clicked', async () => {
      const user = userEvent.setup()
      renderView({ rows: [aTool('t1', 'Bash', 'Read current hydrate task', { text: '{\n  "command": "cat hydrate.py"\n}' })] })

      const call = screen.getByRole('button', { name: /Bash\(Read current hydrate task\)/ })
      expect(call).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText(/cat hydrate\.py/)).not.toBeInTheDocument()

      await user.click(call)

      expect(call).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText(/cat hydrate\.py/).tagName).toBe('PRE')
    })

    it('folds a tool row again on a second click', async () => {
      const user = userEvent.setup()
      renderView({ rows: [aTool('t1', 'Bash', 'Run the tests', { text: 'the whole input' })] })
      const call = screen.getByRole('button', { name: /Bash\(Run the tests\)/ })

      await user.click(call)
      await user.click(call)

      expect(call).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText('the whole input')).not.toBeInTheDocument()
    })

    it('shows a tool result collapsed as an elbow and its summary, and its whole text once it is clicked', async () => {
      const user = userEvent.setup()
      renderView({
        rows: [toolResult('t1', { text: 'first line\nsecond line\nthird line', result: { forToolUseId: 't1', summary: 'first line second line', isError: false } })],
      })

      const result = screen.getByRole('button', { name: /first line second line/ })
      expect(screen.queryByText(/third line/)).not.toBeInTheDocument()

      await user.click(result)

      expect(screen.getByText(/third line/).tagName).toBe('PRE')
    })

    it('draws a tool call as a green dot and Tool(summary), and its result under it as an indented elbow', () => {
      renderView({ rows: [aTool('t1', 'Bash', 'npm test'), toolResult('t1', { result: { forToolUseId: 't1', summary: 'all 12 passed', isError: false } })] })

      const [call, result] = screen.getAllByRole('listitem')
      expect(call.textContent).toMatch(/^● Bash\(npm test\)/)
      expect(within(call).getByTestId('tool-dot')).toHaveClass('text-term-green')
      expect(result.textContent).toMatch(/^⎿ {2}all 12 passed/)
    })

    it('marks the dot of a call red when its result failed, and the result with it', () => {
      renderView({
        rows: [
          aTool('t1', 'Bash', 'npm test'),
          toolResult('t1', { result: { forToolUseId: 't1', summary: 'Exit code 1', isError: true } }),
          aTool('t2', 'Read', 'a file'),
          toolResult('t2', { result: { forToolUseId: 't2', summary: 'all 12 passed', isError: false } }),
        ],
      })

      const dots = screen.getAllByTestId('tool-dot')
      expect(dots[0]).toHaveClass('text-term-red')
      expect(dots[1]).toHaveClass('text-term-green')
      expect(screen.getByRole('button', { name: /Exit code 1/ })).toHaveClass('text-term-red')
      expect(screen.getByRole('button', { name: /all 12 passed/ })).not.toHaveClass('text-term-red')
    })
  })

  describe('text rows', () => {
    it('shows the text of an assistant row after a dot, with no label', () => {
      renderView({ rows: [row({ role: 'assistant', text: 'Rewriting the orchestrator hydrate retry.' })] })

      expect(screen.getByRole('listitem').textContent).toMatch(/^● Rewriting the orchestrator hydrate retry\./)
      expect(screen.queryByText('you')).not.toBeInTheDocument()
    })

    it('draws a user row as "> text" with an amber rule on its left, and no label', () => {
      renderView({ rows: [row({ role: 'user', text: 'Fix the retry in hydrate_task' })] })

      const item = screen.getByRole('listitem')
      expect(item.textContent).toMatch(/^> Fix the retry in hydrate_task/)
      expect(screen.getByText(/Fix the retry in hydrate_task/).closest('[data-row="user"]')).toHaveClass('border-term-amber')
      expect(screen.queryByText('you')).not.toBeInTheDocument()
    })

    it('labels a user row with the label it is given when that is not "you"', () => {
      renderView({ rows: [row({ role: 'user', text: 'Implement Task 1' })], userLabel: 'parent' })

      expect(screen.getByText('parent')).toBeInTheDocument()
      expect(screen.getByText(/Implement Task 1/)).toBeInTheDocument()
    })

    it('keeps the line breaks of the text it shows', () => {
      renderView({ rows: [row({ text: 'Plan:\n1. read\n2. fix' })] })

      expect(screen.getByText(/Plan:/)).toHaveClass('whitespace-pre-wrap')
    })
  })

  describe('meta rows', () => {
    const compaction = `Summary of the compacted conversation. ${'detail '.repeat(7_000)}END`

    it('shows a long meta row as a dimmed head of one line, and the whole text once it is clicked', async () => {
      const user = userEvent.setup()
      renderView({ rows: [row({ role: 'meta', text: compaction })] })

      const head = screen.getByRole('button', { name: /Summary of the compacted conversation\. detail detail/ })
      expect(head).toHaveClass('text-term-dim')
      expect(head).toHaveAttribute('aria-expanded', 'false')
      expect(document.body).not.toHaveTextContent('END')

      await user.click(head)

      expect(head).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText(/END$/).tagName).toBe('PRE')
    })

    it('keeps no more than the head of a meta row in the page until it is opened', () => {
      renderView({ rows: [row({ role: 'meta', text: compaction })] })

      // 120 characters of the text, the ellipsis and the time: a 50 KB text does not end up in the DOM
      expect(screen.getByRole('listitem').textContent?.length).toBeLessThan(200)
    })

    it('shows a short meta row as it is, still behind a click', async () => {
      const user = userEvent.setup()
      renderView({ rows: [row({ role: 'meta', text: 'Compacted while idle, before the prompt cache expired' })] })

      const head = screen.getByRole('button', { name: /Compacted while idle, before the prompt cache expired/ })
      await user.click(head)

      expect(screen.getByText('Compacted while idle, before the prompt cache expired', { selector: 'pre' })).toBeInTheDocument()
    })
  })

  describe('time', () => {
    it('shows the time of a row, and nothing for a row that has none', () => {
      const at = new Date(2026, 9, 22, 14, 5, 9).getTime()
      renderView({ rows: [row({ uuid: 'a', at, text: 'with a time' }), row({ uuid: 'b', at: 0, text: 'without a time' })] })

      const [withTime, withoutTime] = screen.getAllByRole('listitem')
      expect(within(withTime).getByText('14:05:09')).toHaveAttribute('datetime', new Date(at).toISOString())
      expect(within(withoutTime).queryByText(/\d\d:\d\d:\d\d/)).not.toBeInTheDocument()
    })

    it('shows the time of a collapsed tool row too', () => {
      const at = new Date(2026, 9, 22, 9, 0, 30).getTime()
      renderView({ rows: [aTool('t1', 'Bash', 'Run the tests', { at })] })

      expect(within(screen.getByRole('button', { name: /Bash\(Run the tests\)/ })).getByText('09:00:30')).toBeInTheDocument()
    })
  })

  describe('earlier rows', () => {
    it('offers to load earlier rows when there are some, and calls back when it is clicked', async () => {
      const user = userEvent.setup()
      const { props } = renderView({ rows: rowsOf('a', 3), hasEarlier: true })

      await user.click(screen.getByRole('button', { name: '[load earlier]' }))

      expect(props.onLoadEarlier).toHaveBeenCalledTimes(1)
    })

    it('has no such button when there is nothing earlier', () => {
      renderView({ rows: rowsOf('a', 3), hasEarlier: false })

      expect(screen.queryByRole('button', { name: /earlier/i })).not.toBeInTheDocument()
    })

    it('says that earlier rows are loading, and does not offer to load them a second time', () => {
      renderView({ rows: rowsOf('a', 3), hasEarlier: true, loading: true })

      expect(screen.getByRole('button', { name: '[loading earlier…]' })).toBeDisabled()
      expect(screen.queryByRole('button', { name: '[load earlier]' })).not.toBeInTheDocument()
    })

    it('keeps a row open when rows come in before it', async () => {
      const user = userEvent.setup()
      const rows = [aTool('t1', 'Bash', 'Run the tests'), aTool('t2', 'Read', 'a file')]
      const { rerender, props } = renderView({ rows })
      await user.click(screen.getByRole('button', { name: /Read\(a file\)/ }))

      rerender(<TranscriptView {...props} rows={[...rowsOf('earlier', 3), ...rows]} />)

      expect(screen.getByRole('button', { name: /Read\(a file\)/ })).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByRole('button', { name: /Bash\(Run the tests\)/ })).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByText('earlier 1')).toBeInTheDocument()
    })
  })

  describe('the list', () => {
    it('shows the rows in the order they are given', () => {
      renderView({ rows: [row({ role: 'user', uuid: 'a', text: 'first' }), row({ uuid: 'b', text: 'second' }), aTool('t1', 'Bash', 'third'), toolResult('t1')] })

      const items = screen.getAllByRole('listitem')
      expect(items).toHaveLength(4)
      expect(items[0]).toHaveTextContent('first')
      expect(items[1]).toHaveTextContent('second')
      expect(items[2]).toHaveTextContent('Bash(third)')
      expect(items[3]).toHaveTextContent('all 12 passed')
    })

    it('opens on the end of a long transcript: the last row is in the page, the first is not, and only the rows in view are', async () => {
      renderView({ rows: rowsOf('row', 2_000) })

      expect(await screen.findByText('row 2000')).toBeInTheDocument()
      await waitFor(() => expect(distanceFromEnd()).toBeLessThanOrEqual(1))
      const items = screen.getAllByRole('listitem')
      expect(items.length).toBeGreaterThan(5)
      expect(items.length).toBeLessThan(60)
      expect(items[0]).toHaveAttribute('aria-setsize', '2000')
      expect(items.at(-1)).toHaveAttribute('aria-posinset', '2000')
      expect(screen.queryByText('row 1')).not.toBeInTheDocument()
    })

    it('follows the rows that arrive while the reader is at the end', async () => {
      const { rerender, props } = renderView({ rows: rowsOf('row', 2_000) })
      await screen.findByText('row 2000')
      await waitFor(() => expect(distanceFromEnd()).toBeLessThanOrEqual(1))
      await wait(250) // the scroll that opened the list on its end has come to rest: what follows now is the list following new rows

      rerender(<TranscriptView {...props} rows={rowsOf('row', 2_003)} />)

      // the list is scrolled to the new end: a row below the view is in the page too (the rows next to the view are), so that is not the
      // proof; the distance from the end is
      expect(await screen.findByText('row 2003')).toBeInTheDocument()
      await waitFor(() => expect(distanceFromEnd()).toBeLessThanOrEqual(1))
      expect(screen.queryByText('row 1')).not.toBeInTheDocument()
    })

    it('leaves a reader who scrolled up where they are when rows arrive', async () => {
      const { rerender, props } = renderView({ rows: rowsOf('row', 2_000) })
      await screen.findByText('row 2000')
      const scroller = screen.getByRole('region', { name: 'Transcript' })
      scroller.scrollTop = 1_000 * ROW_PX
      fireEvent.scroll(scroller)
      const firstInView = screen.getAllByRole('listitem')[0].getAttribute('aria-posinset')

      rerender(<TranscriptView {...props} rows={rowsOf('row', 2_001)} />)
      await settle()

      expect(screen.queryByText('row 2001')).not.toBeInTheDocument()
      expect(screen.getAllByRole('listitem')[0].getAttribute('aria-posinset')).toBe(firstInView)
      expect(distanceFromEnd()).toBeGreaterThan(1_000)
    })

    it('shows the rows of the part it is scrolled to', async () => {
      renderView({ rows: rowsOf('row', 2_000) })
      await screen.findByText('row 2000')
      const scroller = screen.getByRole('region', { name: 'Transcript' })

      scroller.scrollTop = 1_000 * ROW_PX
      fireEvent.scroll(scroller)

      const items = screen.getAllByRole('listitem')
      expect(Number(items[0].getAttribute('aria-posinset'))).toBeGreaterThan(100)
      expect(Number(items.at(-1)?.getAttribute('aria-posinset'))).toBeLessThan(1_900)
      expect(screen.queryByText('row 2000')).not.toBeInTheDocument()
    })

    it('can be reached and scrolled with the keyboard', () => {
      renderView({ rows: rowsOf('row', 3) })

      expect(screen.getByRole('region', { name: 'Transcript' })).toHaveAttribute('tabindex', '0')
    })

    it('says so when there are no rows', () => {
      renderView({ rows: [] })

      expect(screen.getByText('no messages yet')).toBeInTheDocument()
      expect(screen.queryByRole('listitem')).not.toBeInTheDocument()
    })
  })
})
