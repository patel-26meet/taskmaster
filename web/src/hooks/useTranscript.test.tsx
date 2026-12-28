import type { TranscriptPage } from '@taskmaster/shared'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchTranscript } from '../api/client'
import { deferred, settle } from '../test/async'
import { serveTranscript } from '../test/fakes'
import { page, row, rowsOf } from '../test/fixtures'
import { type Transcript, useTranscript } from './useTranscript'

// The hook reads a transcript only through the client's `fetchTranscript`; every test says what it answers, and can hold an answer back.
vi.mock('../api/client', () => ({ fetchTranscript: vi.fn() }))

const CURSOR = 23_683_083

interface Props {
  id?: string
  enabled: boolean
  transcriptBytes: number | undefined
}

function renderTranscript(props: Props = { enabled: true, transcriptBytes: 1_000 }) {
  return renderHook((current: Props) => useTranscript(current.id ?? 's1', current.enabled, current.transcriptBytes), { initialProps: props })
}

/** The texts of the rows the hook holds, oldest first. */
function texts(result: { current: Transcript }): string[] {
  return (result.current.page?.rows ?? []).map((each) => each.text)
}

/** Waits until the hook holds this many rows. */
async function untilRows(result: { current: Transcript }, count: number) {
  await waitFor(() => expect(result.current.page?.rows).toHaveLength(count))
}

beforeEach(() => {
  vi.mocked(fetchTranscript).mockReset()
})

describe('useTranscript', () => {
  describe('the first load', () => {
    it('holds nothing until the latest page has arrived, then holds its rows and its cursor', async () => {
      const arriving = deferred<TranscriptPage>()
      serveTranscript()
      vi.mocked(fetchTranscript).mockImplementationOnce(() => arriving.promise)
      const { result } = renderTranscript()

      await waitFor(() => expect(fetchTranscript).toHaveBeenCalledTimes(1))
      expect(result.current.page).toBeUndefined()
      expect(result.current.problem).toBeNull()

      arriving.resolve(page(rowsOf('latest', 3), null))

      await waitFor(() => expect(result.current.page).toEqual(page(rowsOf('latest', 3), null)))
      expect(fetchTranscript).toHaveBeenCalledWith('s1')
      expect(fetchTranscript).toHaveBeenCalledTimes(1)
    })

    it('reads nothing while it is not enabled, and loads once it is', async () => {
      serveTranscript()
      const { result, rerender } = renderTranscript({ enabled: false, transcriptBytes: undefined })
      await settle()

      expect(fetchTranscript).not.toHaveBeenCalled()
      expect(result.current.page).toBeUndefined()

      rerender({ enabled: true, transcriptBytes: 1_000 })

      await untilRows(result, 3)
    })

    it('says why when the first read fails, holds nothing, and starts again at the next update', async () => {
      const served = serveTranscript()
      vi.mocked(fetchTranscript).mockRejectedValueOnce(new Error('GET /api/sessions/s1/transcript failed: 500'))
      const { result, rerender } = renderTranscript()

      await waitFor(() => expect(result.current.problem).toBe('Could not load the transcript: GET /api/sessions/s1/transcript failed: 500'))
      expect(result.current.page).toBeUndefined()

      rerender({ enabled: true, transcriptBytes: 2_000 })

      await waitFor(() => expect(result.current.page).toEqual(served.latest))
      expect(result.current.problem).toBeNull()
    })

    it('starts again when it is asked to, after the first read failed (the Retry of the page)', async () => {
      const served = serveTranscript()
      vi.mocked(fetchTranscript).mockRejectedValueOnce(new Error('GET /api/sessions/s1/transcript failed: 500'))
      const { result } = renderTranscript()
      await waitFor(() => expect(result.current.problem).not.toBeNull())

      await act(() => result.current.refresh())

      expect(result.current.page).toEqual(served.latest)
      expect(result.current.problem).toBeNull()
    })
  })

  describe('a first page that is short', () => {
    it('reads the page before it at once, and holds the rows of both, the earlier ones first, with the cursor of the earlier page', async () => {
      serveTranscript({ latest: page(rowsOf('latest', 12), 5_000), earlier: { 5_000: page(rowsOf('earlier', 30), 100) } })
      const { result } = renderTranscript()

      await untilRows(result, 42)

      expect(fetchTranscript).toHaveBeenNthCalledWith(1, 's1')
      expect(fetchTranscript).toHaveBeenNthCalledWith(2, 's1', 5_000)
      expect(fetchTranscript).toHaveBeenCalledTimes(2)
      expect(texts(result)[0]).toBe('earlier 1')
      expect(texts(result)[29]).toBe('earlier 30')
      expect(texts(result)[30]).toBe('latest 1')
      expect(result.current.page?.nextBefore).toBe(100)
    })

    it('holds nothing until the second page has arrived too', async () => {
      const arriving = deferred<TranscriptPage>()
      serveTranscript({ latest: page(rowsOf('latest', 12), 5_000) })
      vi.mocked(fetchTranscript).mockImplementationOnce(async () => page(rowsOf('latest', 12), 5_000)).mockImplementationOnce(() => arriving.promise)
      const { result } = renderTranscript()

      await waitFor(() => expect(fetchTranscript).toHaveBeenCalledTimes(2))
      expect(result.current.page).toBeUndefined()

      arriving.resolve(page(rowsOf('earlier', 30), null))

      await untilRows(result, 42)
    })

    it('reads one page more and no more, however short the page before it is', async () => {
      serveTranscript({ latest: page(rowsOf('latest', 5), 5_000), earlier: { 5_000: page(rowsOf('earlier', 3), 100) } })
      const { result } = renderTranscript()

      await untilRows(result, 8)
      await settle()

      expect(fetchTranscript).toHaveBeenCalledTimes(2)
      expect(result.current.page?.nextBefore).toBe(100)
    })

    it.each([
      { when: 'has 40 rows', latest: page(rowsOf('latest', 40), 5_000) },
      { when: 'starts at the beginning of the file', latest: page(rowsOf('latest', 3), null) },
    ])('reads no second page when the first page $when', async ({ latest }) => {
      serveTranscript({ latest, earlier: { 5_000: page(rowsOf('earlier', 30), null) } })
      const { result } = renderTranscript()

      await untilRows(result, latest.rows.length)
      await settle()

      expect(fetchTranscript).toHaveBeenCalledTimes(1)
      expect(result.current.page).toEqual(latest)
    })

    it('fails as a whole when the second page cannot be read: nothing is held, and the next update starts again', async () => {
      const served = serveTranscript({ latest: page(rowsOf('latest', 12), 5_000) })
      const { result, rerender } = renderTranscript()
      await waitFor(() => expect(result.current.problem).toBe('Could not load the transcript: GET /api/sessions/s1/transcript?before=5000 failed: 404'))
      expect(result.current.page).toBeUndefined()

      served.earlier[5_000] = page(rowsOf('earlier', 30), null)
      rerender({ enabled: true, transcriptBytes: 2_000 })

      await untilRows(result, 42)
      expect(result.current.problem).toBeNull()
    })
  })

  describe('loadEarlier', () => {
    it('reads the page before the cursor and puts its rows in front, and holds the cursor of that page', async () => {
      serveTranscript({ latest: page(rowsOf('latest', 45), CURSOR), earlier: { [CURSOR]: page(rowsOf('earlier', 10), 9_001_000) } })
      const { result } = renderTranscript()
      await untilRows(result, 45)

      await act(() => result.current.loadEarlier())

      expect(fetchTranscript).toHaveBeenLastCalledWith('s1', CURSOR)
      expect(result.current.page?.rows).toHaveLength(55)
      expect(texts(result)[0]).toBe('earlier 1')
      expect(texts(result)[9]).toBe('earlier 10')
      expect(texts(result)[10]).toBe('latest 1')
      expect(result.current.page?.nextBefore).toBe(9_001_000)
    })

    it('goes on from the page it got: the next call reads the page before that one', async () => {
      serveTranscript({
        latest: page(rowsOf('latest', 45), CURSOR),
        earlier: { [CURSOR]: page(rowsOf('earlier', 10), 9_001_000), 9_001_000: page(rowsOf('earliest', 4), null) },
      })
      const { result } = renderTranscript()
      await untilRows(result, 45)

      await act(() => result.current.loadEarlier())
      await act(() => result.current.loadEarlier())

      expect(fetchTranscript).toHaveBeenLastCalledWith('s1', 9_001_000)
      expect(result.current.page?.rows).toHaveLength(59)
      expect(texts(result).slice(0, 5)).toEqual(['earliest 1', 'earliest 2', 'earliest 3', 'earliest 4', 'earlier 1'])
      expect(result.current.page?.nextBefore).toBeNull()
    })

    it('reads nothing when no page comes before the rows it holds', async () => {
      serveTranscript({ latest: page(rowsOf('latest', 3), null) })
      const { result } = renderTranscript()
      await untilRows(result, 3)

      await act(() => result.current.loadEarlier())

      expect(fetchTranscript).toHaveBeenCalledTimes(1)
    })

    it('says that it is loading, and reads nothing for a second call while it is', async () => {
      const arriving = deferred<TranscriptPage>()
      serveTranscript({ latest: page(rowsOf('latest', 45), CURSOR) })
      const { result } = renderTranscript()
      await untilRows(result, 45)
      vi.mocked(fetchTranscript).mockImplementationOnce(() => arriving.promise)

      act(() => void result.current.loadEarlier())
      await waitFor(() => expect(result.current.loadingEarlier).toBe(true))
      await act(() => result.current.loadEarlier())

      expect(fetchTranscript).toHaveBeenCalledTimes(2)

      arriving.resolve(page(rowsOf('earlier', 10), null))

      await untilRows(result, 55)
      expect(result.current.loadingEarlier).toBe(false)
    })

    it('reads the page once for two calls in the same tick, before anything has been rendered in between', async () => {
      serveTranscript({ latest: page(rowsOf('latest', 45), CURSOR), earlier: { [CURSOR]: page(rowsOf('earlier', 10), null) } })
      const { result } = renderTranscript()
      await untilRows(result, 45)
      const { loadEarlier } = result.current

      await act(async () => {
        await Promise.all([loadEarlier(), loadEarlier()])
      })

      expect(fetchTranscript).toHaveBeenCalledTimes(2)
      expect(result.current.page?.rows).toHaveLength(55)
    })

    it('keeps its rows and says why when the page cannot be read, and reads it at the next call', async () => {
      const served = serveTranscript({ latest: page(rowsOf('latest', 45), CURSOR) })
      const { result } = renderTranscript()
      await untilRows(result, 45)

      await act(() => result.current.loadEarlier())

      expect(result.current.earlierProblem).toBe(`Could not load earlier rows: GET /api/sessions/s1/transcript?before=${CURSOR} failed: 404`)
      expect(result.current.problem).toBeNull()
      expect(result.current.page?.rows).toHaveLength(45)
      expect(result.current.loadingEarlier).toBe(false)

      served.earlier[CURSOR] = page(rowsOf('earlier', 10), null)
      await act(() => result.current.loadEarlier())

      expect(result.current.page?.rows).toHaveLength(55)
      expect(result.current.earlierProblem).toBeNull()
    })

    it('drops a page that comes in after the rows started over from the latest page', async () => {
      const arriving = deferred<TranscriptPage>()
      const served = serveTranscript({ latest: page(rowsOf('old', 45), CURSOR) })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)
      vi.mocked(fetchTranscript).mockImplementationOnce(() => arriving.promise) // the page before the cursor, held back
      act(() => void result.current.loadEarlier())
      await waitFor(() => expect(result.current.loadingEarlier).toBe(true))

      // more than a page was written meanwhile: the latest page has no row in common with the rows held, and takes their place
      served.latest = page(rowsOf('new', 45), 9_900_000)
      rerender({ enabled: true, transcriptBytes: 2_000 })
      await waitFor(() => expect(texts(result)[0]).toBe('new 1'))
      arriving.resolve(page(rowsOf('stale', 10), null))
      await waitFor(() => expect(result.current.loadingEarlier).toBe(false))

      expect(result.current.page).toEqual(served.latest)
    })
  })

  describe('what went wrong is kept in two places', () => {
    // The latest page and "load earlier" can fail on their own: the failure of one is not for the other to clear.
    it('does not clear the failure of the latest page when load earlier goes well', async () => {
      serveTranscript({ latest: page(rowsOf('latest', 45), CURSOR), earlier: { [CURSOR]: page(rowsOf('earlier', 10), null) } })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)
      vi.mocked(fetchTranscript).mockRejectedValueOnce(new Error('GET /api/sessions/s1/transcript failed: 500'))
      rerender({ enabled: true, transcriptBytes: 2_000 })
      await waitFor(() => expect(result.current.problem).toBe('Could not load the transcript: GET /api/sessions/s1/transcript failed: 500'))

      await act(() => result.current.loadEarlier())

      expect(result.current.page?.rows).toHaveLength(55)
      expect(result.current.problem).toBe('Could not load the transcript: GET /api/sessions/s1/transcript failed: 500')
      expect(result.current.earlierProblem).toBeNull()
    })

    it('does not clear the failure of load earlier when the latest page is read well', async () => {
      const served = serveTranscript({ latest: page(rowsOf('latest', 45), CURSOR) })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)
      await act(() => result.current.loadEarlier())
      expect(result.current.earlierProblem).not.toBeNull()

      served.latest = page([...rowsOf('latest', 45), row({ uuid: 'new', text: 'written since' })], CURSOR)
      rerender({ enabled: true, transcriptBytes: 2_000 })

      await untilRows(result, 46)
      expect(result.current.problem).toBeNull()
      expect(result.current.earlierProblem).toBe(`Could not load earlier rows: GET /api/sessions/s1/transcript?before=${CURSOR} failed: 404`)
    })

    it('says of each what went wrong with it, when both failed', async () => {
      serveTranscript({ latest: page(rowsOf('latest', 45), CURSOR) })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)
      await act(() => result.current.loadEarlier())
      vi.mocked(fetchTranscript).mockRejectedValueOnce(new Error('GET /api/sessions/s1/transcript failed: 500'))

      rerender({ enabled: true, transcriptBytes: 2_000 })

      await waitFor(() => expect(result.current.problem).toBe('Could not load the transcript: GET /api/sessions/s1/transcript failed: 500'))
      expect(result.current.earlierProblem).toBe(`Could not load earlier rows: GET /api/sessions/s1/transcript?before=${CURSOR} failed: 404`)
    })
  })

  describe('reading the latest page again', () => {
    it('reads it again when transcriptBytes changes, and holds what is new after the rows it had', async () => {
      const served = serveTranscript({ latest: page(rowsOf('latest', 3), null) })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 3)

      served.latest = page([...rowsOf('latest', 3), row({ uuid: 'new', text: 'A new row.' })], null)
      rerender({ enabled: true, transcriptBytes: 2_000 })

      await untilRows(result, 4)
      expect(texts(result)).toEqual(['latest 1', 'latest 2', 'latest 3', 'A new row.'])
      expect(fetchTranscript).toHaveBeenCalledTimes(2)
      expect(fetchTranscript).toHaveBeenLastCalledWith('s1')
    })

    it('does not read it again while transcriptBytes stays the same', async () => {
      serveTranscript()
      const { result, rerender } = renderTranscript()
      await untilRows(result, 3)

      rerender({ enabled: true, transcriptBytes: 1_000 })
      await settle()

      expect(fetchTranscript).toHaveBeenCalledTimes(1)
    })

    it('keeps the rows it loaded earlier, shows no row twice, and keeps the cursor to the rows it has not loaded', async () => {
      const served = serveTranscript({
        latest: page(rowsOf('latest', 45), 7_000),
        earlier: { 7_000: page(rowsOf('earlier', 10), 3_000) },
      })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)
      await act(() => result.current.loadEarlier())
      expect(result.current.page?.rows).toHaveLength(55)

      // two rows were written, and the latest page now starts one row later
      served.latest = page([...rowsOf('latest', 45).slice(1), row({ uuid: 'n1', text: 'new 1' }), row({ uuid: 'n2', text: 'new 2' })], 7_500)
      rerender({ enabled: true, transcriptBytes: 2_000 })

      await untilRows(result, 57)
      expect(texts(result).filter((text) => text === 'latest 1')).toHaveLength(1)
      expect(texts(result).slice(0, 2)).toEqual(['earlier 1', 'earlier 2'])
      expect(texts(result).slice(-3)).toEqual(['latest 45', 'new 1', 'new 2'])
      expect(result.current.page?.nextBefore).toBe(3_000)
    })

    it('starts over from the latest page when it has no row in common with what is held', async () => {
      const served = serveTranscript({ latest: page(rowsOf('old', 45), 7_000), earlier: { 7_000: page(rowsOf('earlier', 10), null) } })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)
      await act(() => result.current.loadEarlier())

      served.latest = page(rowsOf('new', 45), 9_900_000)
      rerender({ enabled: true, transcriptBytes: 2_000 })

      await waitFor(() => expect(result.current.page).toEqual(served.latest))
    })

    it('reads it again when it is asked to, as the page does after the stream opened again', async () => {
      const served = serveTranscript({ latest: page(rowsOf('latest', 3), null) })
      const { result } = renderTranscript()
      await untilRows(result, 3)

      served.latest = page([...rowsOf('latest', 3), row({ uuid: 'new', text: 'written while the stream was gone' })], null)
      await act(() => result.current.refresh())

      expect(texts(result).at(-1)).toBe('written while the stream was gone')
      expect(fetchTranscript).toHaveBeenCalledTimes(2)
    })

    it('reads once more, and not once for each change, when changes come while it is reading', async () => {
      const served = serveTranscript({ latest: page(rowsOf('latest', 3), null) })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 3)
      const reading = deferred<TranscriptPage>()
      vi.mocked(fetchTranscript).mockImplementationOnce(() => reading.promise)

      rerender({ enabled: true, transcriptBytes: 2_000 })
      await waitFor(() => expect(fetchTranscript).toHaveBeenCalledTimes(2))
      rerender({ enabled: true, transcriptBytes: 3_000 })
      rerender({ enabled: true, transcriptBytes: 4_000 })
      await settle()
      expect(fetchTranscript).toHaveBeenCalledTimes(2)

      served.latest = page([...rowsOf('latest', 3), row({ uuid: 'n1', text: 'the last row' })], null)
      reading.resolve(page(rowsOf('latest', 3), null)) // the read that began before the last row was written

      // the read that was on its way ends, and the changes that came meanwhile get one read after it, which has the last row
      await untilRows(result, 4)
      expect(texts(result).at(-1)).toBe('the last row')
      expect(fetchTranscript).toHaveBeenCalledTimes(3)
    })

    it('keeps its rows, says why, and reads again at the next update, when a read fails', async () => {
      const served = serveTranscript({ latest: page(rowsOf('latest', 3), null) })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 3)

      vi.mocked(fetchTranscript).mockRejectedValueOnce(new Error('GET /api/sessions/s1/transcript failed: 500'))
      rerender({ enabled: true, transcriptBytes: 2_000 })

      await waitFor(() => expect(result.current.problem).toBe('Could not load the transcript: GET /api/sessions/s1/transcript failed: 500'))
      expect(texts(result)).toEqual(['latest 1', 'latest 2', 'latest 3'])

      served.latest = page([...rowsOf('latest', 3), row({ uuid: 'n1', text: 'back again' })], null)
      rerender({ enabled: true, transcriptBytes: 3_000 })

      await untilRows(result, 4)
      expect(result.current.problem).toBeNull()
    })
  })

  describe('when it is turned off', () => {
    it('reads nothing at an update, nor when it is asked to, and keeps the rows it holds', async () => {
      serveTranscript()
      const { result, rerender } = renderTranscript()
      await untilRows(result, 3)

      rerender({ enabled: false, transcriptBytes: 2_000 })
      rerender({ enabled: false, transcriptBytes: 3_000 })
      await act(() => result.current.refresh())
      await settle()

      expect(fetchTranscript).toHaveBeenCalledTimes(1)
      expect(texts(result)).toEqual(['latest 1', 'latest 2', 'latest 3'])
    })

    it('does not follow a read that is on its way with the read that changes asked for meanwhile', async () => {
      const served = serveTranscript({ latest: page(rowsOf('latest', 3), null) })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 3)
      const reading = deferred<TranscriptPage>()
      vi.mocked(fetchTranscript).mockImplementationOnce(() => reading.promise)
      rerender({ enabled: true, transcriptBytes: 2_000 })
      await waitFor(() => expect(fetchTranscript).toHaveBeenCalledTimes(2))
      rerender({ enabled: true, transcriptBytes: 3_000 }) // a read is asked for while the other is on its way

      rerender({ enabled: false, transcriptBytes: 3_000 })
      served.latest = page([...rowsOf('latest', 3), row({ uuid: 'n1', text: 'after it was turned off' })], null)
      reading.resolve(page(rowsOf('latest', 3), null))
      await settle()

      expect(fetchTranscript).toHaveBeenCalledTimes(2)
      expect(texts(result)).not.toContain('after it was turned off')
    })

    it('reads again from where it left off when it is turned on', async () => {
      const served = serveTranscript({ latest: page(rowsOf('latest', 3), null) })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 3)
      rerender({ enabled: false, transcriptBytes: 2_000 })

      served.latest = page([...rowsOf('latest', 3), row({ uuid: 'n1', text: 'written meanwhile' })], null)
      rerender({ enabled: true, transcriptBytes: 2_000 })

      await untilRows(result, 4)
    })
  })

  describe('when it is given another session', () => {
    function serveTwo() {
      const s1 = page(rowsOf('first session', 45), CURSOR)
      const s2 = page(rowsOf('second session', 3), null)
      vi.mocked(fetchTranscript).mockImplementation(async (id, before) => {
        if (before !== undefined) return id === 's1' ? page(rowsOf('first earlier', 10), null) : page([], null)
        return id === 's1' ? s1 : s2
      })
      return { s1, s2 }
    }

    it('drops the rows, the cursor and the failures of the other session, and loads the latest page of this one', async () => {
      const { s2 } = serveTwo()
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)
      vi.mocked(fetchTranscript).mockRejectedValueOnce(new Error('GET /api/sessions/s1/transcript?before=1 failed: 404'))
      await act(() => result.current.loadEarlier())
      expect(result.current.earlierProblem).not.toBeNull()

      rerender({ id: 's2', enabled: true, transcriptBytes: 5_000 })

      // not a row of the first session is left under the second, not even for the render in which the id changes
      expect(result.current.page).toBeUndefined()
      expect(result.current.problem).toBeNull()
      expect(result.current.earlierProblem).toBeNull()
      await waitFor(() => expect(result.current.page).toEqual(s2))
      expect(fetchTranscript).toHaveBeenLastCalledWith('s2')
    })

    it('reads the first page of the new session as a first page: a short one gets the page before it', async () => {
      vi.mocked(fetchTranscript).mockImplementation(async (id, before) => {
        if (id === 's1') return page(rowsOf('first session', 45), null)
        return before === undefined ? page(rowsOf('second session', 12), 800) : page(rowsOf('second earlier', 30), null)
      })
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)

      rerender({ id: 's2', enabled: true, transcriptBytes: 5_000 })

      await untilRows(result, 42)
      expect(fetchTranscript).toHaveBeenCalledWith('s2', 800)
    })

    it('drops an answer that comes in for the other session after the id changed', async () => {
      serveTwo()
      const slow = deferred<TranscriptPage>()
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)
      vi.mocked(fetchTranscript).mockImplementationOnce(() => slow.promise) // a read of the first session's latest page, held back
      rerender({ enabled: true, transcriptBytes: 2_000 })
      await waitFor(() => expect(fetchTranscript).toHaveBeenCalledTimes(2))

      rerender({ id: 's2', enabled: true, transcriptBytes: 3_000 })
      await waitFor(() => expect(result.current.page?.rows[0]?.text).toBe('second session 1'))
      slow.resolve(page(rowsOf('first session late', 45), CURSOR))
      await settle()

      expect(texts(result)).toEqual(['second session 1', 'second session 2', 'second session 3'])
    })

    it('does not leave the new session loading earlier rows because the other one was', async () => {
      serveTwo()
      const slow = deferred<TranscriptPage>()
      const { result, rerender } = renderTranscript()
      await untilRows(result, 45)
      vi.mocked(fetchTranscript).mockImplementationOnce(() => slow.promise) // the page before the first session's cursor, held back
      act(() => void result.current.loadEarlier())
      await waitFor(() => expect(result.current.loadingEarlier).toBe(true))

      rerender({ id: 's2', enabled: true, transcriptBytes: 3_000 })
      await waitFor(() => expect(result.current.page?.rows).toHaveLength(3))

      expect(result.current.loadingEarlier).toBe(false)
      slow.resolve(page(rowsOf('first earlier', 10), null))
      await settle()
      expect(texts(result)).toEqual(['second session 1', 'second session 2', 'second session 3'])
      expect(result.current.loadingEarlier).toBe(false)
    })
  })

  it('reads nothing more once it is gone', async () => {
    serveTranscript({ latest: page(rowsOf('latest', 3), null) })
    const { result, rerender, unmount } = renderTranscript()
    await untilRows(result, 3)
    const reading = deferred<TranscriptPage>()
    vi.mocked(fetchTranscript).mockImplementationOnce(() => reading.promise)
    rerender({ enabled: true, transcriptBytes: 2_000 })
    await waitFor(() => expect(fetchTranscript).toHaveBeenCalledTimes(2))
    rerender({ enabled: true, transcriptBytes: 3_000 }) // a read is asked for while the other is on its way

    unmount()
    reading.resolve(page(rowsOf('latest', 3), null))
    await settle()

    expect(fetchTranscript).toHaveBeenCalledTimes(2)
  })
})
