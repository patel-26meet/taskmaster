import type { TranscriptPage, TranscriptRow } from '@taskmaster/shared'

// The rules the session page keeps its transcript by: which row is which (so that a page read again can be put together with what is
// held), what a short page is, and how much of a long text a collapsed row shows.

/** A first page with fewer rows than this is too thin to show on its own (a page of 200 lines gives about 50 rows on real data). */
const MIN_FIRST_PAGE_ROWS = 40

/** The characters of a long text that the head of its collapsed row shows. */
const HEAD_CHARS = 120

/** Whether the first page of a transcript is too short to show on its own, and has a page before it to make up for that. */
export function needsEarlier(page: TranscriptPage): page is TranscriptPage & { nextBefore: number } {
  return page.rows.length < MIN_FIRST_PAGE_ROWS && page.nextBefore !== null
}

/** The first characters of a text on one line, with every run of white space folded into one space; "…" says there was more. */
export function headLine(text: string, max = HEAD_CHARS): string {
  const folded = text.replace(/\s+/g, ' ').trim()
  return folded.length > max ? `${folded.slice(0, max).trimEnd()}…` : folded
}

/**
 * What a row is, without its place in a list: the transcript line it came from, which is what it is in the file. Every line has a
 * uuid, and one line can give several rows, which share it (and are told apart by their order, see `rowKeys`). Not the id of a tool
 * call: a compaction rewrites the lines it keeps, and the same tool_use (and its tool_result) turns up again on a line with a new
 * uuid, in the same file, so that the id is on two lines that are two rows each. A row that came without a uuid is known by its
 * tool id if it has one, and by its time if it has not.
 */
function identityOf(row: TranscriptRow): string {
  if (row.uuid !== null) return `${row.role}:${row.uuid}`
  if (row.tool !== undefined) return `call:${row.tool.id}`
  if (row.result !== undefined) return `result:${row.result.forToolUseId}`
  return `${row.role}:at${row.at}`
}

/**
 * One key per row, different for every row of the list, and the same for a row in any list that holds the whole of its transcript
 * line, whatever comes before it: the rows of one identity are numbered in order, and a line always gives them in the same order.
 * The list keys its rows by these (so that a row stays open, and keeps its measured height, when pages are put in front of it),
 * and `mergeLatest` finds where a page begins in what is held by them.
 */
export function rowKeys(rows: readonly TranscriptRow[]): string[] {
  const counted = new Map<string, number>()
  return rows.map((row) => {
    const identity = identityOf(row)
    const ordinal = counted.get(identity) ?? 0
    counted.set(identity, ordinal + 1)
    return `${identity}#${ordinal}`
  })
}

/**
 * The latest page read again, put together with what is held (the rows from an earlier page to the end, and the cursor before
 * them): the held rows that come before the latest page's first row, then the latest page, which has the same rows as before from
 * there on, with the new ones after. The cursor stays the held one, for what comes before the rows that are held.
 *
 * With no row in common (more than a page was written since the last read, or the file is another one now) nothing can be put
 * together, and the latest page is what is held from then on. A latest page with no rows leaves what is held as it is.
 */
export function mergeLatest(held: TranscriptPage, latest: TranscriptPage): TranscriptPage {
  const [first] = latest.rows
  if (first === undefined) return held
  const at = rowKeys(held.rows).indexOf(`${identityOf(first)}#0`)
  if (at === -1) return latest
  return { rows: [...held.rows.slice(0, at), ...latest.rows], nextBefore: held.nextBefore }
}
