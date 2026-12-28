import type { TranscriptPage } from '@taskmaster/shared'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { fetchTranscript } from '../api/client'
import { mergeLatest, needsEarlier } from '../lib/transcript'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The latest page of a transcript, and, when that is too short to show on its own, the page before it (once) in front of it. */
async function firstPage(id: string): Promise<TranscriptPage> {
  const latest = await fetchTranscript(id)
  if (!needsEarlier(latest)) return latest
  const earlier = await fetchTranscript(id, latest.nextBefore)
  return { rows: [...earlier.rows, ...latest.rows], nextBefore: earlier.nextBefore }
}

export interface Transcript {
  /**
   * What is held: the rows from the earliest page loaded to the end, and the cursor to the page before them (null at the start of the
   * file). Undefined until the first load has finished.
   */
  page: TranscriptPage | undefined
  /** Why the last read of the latest page failed, in words for the reader; null when it did not (or has gone well since). */
  problem: string | null
  /** Why the last "load earlier" failed; null when it did not (or has gone well since). Kept apart from `problem`: neither clears the other. */
  earlierProblem: string | null
  /** The page before the cursor is on its way. */
  loadingEarlier: boolean
  /** Reads the page before the cursor and puts its rows in front; does nothing at the start of the file, or while one is on its way. */
  loadEarlier: () => Promise<void>
  /** Reads the latest page again, as a change to `transcriptBytes` does (and, after a first load that failed, starts it again). */
  refresh: () => Promise<void>
}

type Snapshot = Pick<Transcript, 'page' | 'problem' | 'earlierProblem' | 'loadingEarlier'>

/**
 * Everything about the transcript of one session: what is held, what is under way, what failed. A session has a reader of its own,
 * made when the hook is given its id and let go when it is given another, so nothing of one session can be left under another, and an
 * answer that comes in for a reader that has been let go is dropped. The guards that keep reads from overlapping are plain variables
 * of the reader (not state of a render), so they hold between two calls in one tick.
 */
function createReader(id: string) {
  let snapshot: Snapshot = { page: undefined, problem: null, earlierProblem: null, loadingEarlier: false }
  const listeners = new Set<() => void>()
  let attached = false // the hook that made the reader is mounted
  let enabled = false // the page wants the latest page read
  let busy = false // a read of the latest page is on its way
  let again = false // and another was asked for meanwhile
  let loaded = false // the first load has been done
  let loadingEarlier = false // "load earlier" is on its way

  function set(patch: Partial<Snapshot>) {
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) listener()
  }

  /** Reads the latest page, and again once more if it was asked for while it was on its way (see `useTranscript`). */
  async function refresh() {
    if (!enabled) return
    if (busy) {
      again = true
      return
    }
    busy = true
    try {
      do {
        again = false
        try {
          const read = loaded ? await fetchTranscript(id) : await firstPage(id)
          if (!attached) return
          loaded = true
          set({ page: snapshot.page === undefined ? read : mergeLatest(snapshot.page, read), problem: null })
        } catch (error) {
          // The next change to the session reads again.
          if (attached) set({ problem: `Could not load the transcript: ${messageOf(error)}` })
          return
        }
      } while (again && enabled)
    } finally {
      busy = false
    }
  }

  async function loadEarlier() {
    const cursor = snapshot.page?.nextBefore ?? null
    if (cursor === null || loadingEarlier) return
    loadingEarlier = true
    set({ loadingEarlier: true })
    try {
      const earlier = await fetchTranscript(id, cursor)
      if (!attached) return
      const held = snapshot.page
      // Only the page that is still waiting for this cursor takes the rows: the page may have started over while they were on their way.
      if (held !== undefined && held.nextBefore === cursor) {
        set({ page: { rows: [...earlier.rows, ...held.rows], nextBefore: earlier.nextBefore }, earlierProblem: null })
      }
    } catch (error) {
      if (attached) set({ earlierProblem: `Could not load earlier rows: ${messageOf(error)}` })
    } finally {
      loadingEarlier = false
      if (attached) set({ loadingEarlier: false })
    }
  }

  return {
    id,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    getSnapshot: () => snapshot,
    refresh,
    loadEarlier,
    attach: (on: boolean) => void (attached = on),
    enable: (on: boolean) => void (enabled = on),
  }
}

/**
 * The transcript of session `id` as a page holds it. It loads the latest page once `enabled` is true, reads it again whenever
 * `transcriptBytes` changes (or `refresh` is called), and `loadEarlier` puts the page before the cursor in front of the rows.
 * `transcriptBytes` is the number of bytes of the transcript that the server has read, which the summary of the session carries: it moves
 * with every row the transcript gets, and with nothing else (`updatedAt` moves for other things too, and not for every row). While
 * `enabled` is false it reads the latest page no more (a read already on its way finishes, and is not followed by another); the
 * rows it holds stay. Given another `id` it starts over: none of the rows, the cursor or the failures of the other session are left.
 *
 * Reads of the latest page do not overlap: one that is asked for while another is on its way waits for it, and any number of
 * them asked for meanwhile come to one more read after it (a read that began before the last change may have missed its rows).
 */
export function useTranscript(id: string, enabled: boolean, transcriptBytes: number | undefined): Transcript {
  const [held, setHeld] = useState(() => createReader(id))
  let reader = held
  if (held.id !== id) {
    // A new id is a new transcript. React renders again at once with the reader that is set here.
    reader = createReader(id)
    setHeld(reader)
  }
  const snapshot = useSyncExternalStore(reader.subscribe, reader.getSnapshot)

  useEffect(() => {
    reader.attach(true)
    return () => reader.attach(false)
  }, [reader])

  useEffect(() => {
    reader.enable(enabled)
    if (enabled) void reader.refresh()
  }, [reader, enabled, transcriptBytes])

  return { ...snapshot, loadEarlier: reader.loadEarlier, refresh: reader.refresh }
}
