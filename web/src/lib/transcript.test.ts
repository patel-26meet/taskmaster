import { describe, expect, it } from 'vitest'
import { page, row, rowsOf, toolCall, toolResult } from '../test/fixtures'
import { headLine, mergeLatest, needsEarlier, rowKeys } from './transcript'

describe('rowKeys', () => {
  it('gives every row a key of its own', () => {
    const rows = [row({ uuid: 'a' }), row({ uuid: 'b' }), row({ role: 'user', uuid: 'c' }), toolCall('t1'), toolResult('t1')]

    expect(new Set(rowKeys(rows)).size).toBe(rows.length)
  })

  it('tells apart the rows one transcript line gave: they share its uuid', () => {
    const keys = rowKeys([row({ uuid: 'line', text: 'first block' }), row({ uuid: 'line', text: 'second block' }), toolCall('t1', { uuid: 'line' })])

    expect(new Set(keys).size).toBe(3)
  })

  it('tells a tool call from its result: they share the id of the call', () => {
    const [call, result] = rowKeys([toolCall('t1'), toolResult('t1')])

    expect(call).not.toBe(result)
  })

  it('gives a row the same key in any list that holds the whole of its line, whatever comes before it', () => {
    const rows = [row({ uuid: 'a' }), row({ uuid: 'b' }), row({ uuid: 'b', text: 'second block' }), toolCall('t1')]

    const alone = rowKeys(rows)
    const afterEarlierPages = rowKeys([...rowsOf('earlier', 5), ...rows]).slice(5)

    expect(afterEarlierPages).toEqual(alone)
  })

  it('keys rows that came without a uuid by their time, and still tells them apart', () => {
    const keys = rowKeys([row({ uuid: null, at: 0 }), row({ uuid: null, at: 0 }), row({ uuid: null, at: 5_000 })])

    expect(new Set(keys).size).toBe(3)
  })
})

// A compaction rewrites the lines it keeps: the same tool_use id (and the same tool_result for it) turns up again on a line with a new
// uuid, in the same file. What the id says about a row is therefore not who it is; the line is.
describe('a tool call and its result written again on new lines', () => {
  const original = toolCall('t1', { uuid: 'call-original' })
  const copy = toolCall('t1', { uuid: 'call-copy' })
  const originalResult = toolResult('t1', { uuid: 'result-original' })
  const copyResult = toolResult('t1', { uuid: 'result-copy' })
  const uuids = (page: { rows: { uuid: string | null }[] }) => page.rows.map((each) => each.uuid)

  it('gives the copy and the original keys of their own, and their results too', () => {
    const keys = rowKeys([original, originalResult, row({ uuid: 'between' }), copy, copyResult])

    expect(new Set(keys).size).toBe(5)
  })

  it('keeps the keys of the rows already held when a page that has the originals comes in before them', () => {
    const held = [row({ uuid: 'between' }), copy, copyResult, row({ uuid: 'after' })]

    const alone = rowKeys(held)
    const withTheOriginalsBefore = rowKeys([...rowsOf('earlier', 3), original, originalResult, ...held]).slice(5)

    expect(withTheOriginalsBefore).toEqual(alone)
  })

  it('puts a re-read page together at the copy and not at the original, and drops nothing', () => {
    const held = page([...rowsOf('early', 2), original, originalResult, row({ uuid: 'between' }), copy, copyResult, row({ uuid: 'after' })], 900)
    const latest = page([copy, copyResult, row({ uuid: 'after' }), row({ uuid: 'new', text: 'written since' })], 1500)

    const merged = mergeLatest(held, latest)

    expect(uuids(merged)).toEqual(['early-1', 'early-2', 'call-original', 'result-original', 'between', 'call-copy', 'result-copy', 'after', 'new'])
    expect(merged.nextBefore).toBe(900)
  })

  it('puts a re-read page together at the copy of a result as well', () => {
    const held = page([original, originalResult, row({ uuid: 'between' }), copyResult, row({ uuid: 'after' })], null)
    const latest = page([copyResult, row({ uuid: 'after' }), row({ uuid: 'new' })], null)

    expect(uuids(mergeLatest(held, latest))).toEqual(['call-original', 'result-original', 'between', 'result-copy', 'after', 'new'])
  })

  it('still finds a page that begins at the original, and keeps the copy after it', () => {
    const held = page([original, originalResult, row({ uuid: 'between' }), copy, copyResult], 900)
    const latest = page([original, originalResult, row({ uuid: 'between' }), copy, copyResult, row({ uuid: 'new' })], 900)

    expect(uuids(mergeLatest(held, latest))).toEqual(['call-original', 'result-original', 'between', 'call-copy', 'result-copy', 'new'])
  })

  it('goes by the tool id, and by the time after it, only for a row that has no uuid', () => {
    const [first, second, third] = rowKeys([toolCall('t1', { uuid: null }), toolResult('t1', { uuid: null }), row({ uuid: null, at: 7_000 })])

    expect(first).toContain('t1')
    expect(second).toContain('t1')
    expect(first).not.toBe(second)
    expect(third).toContain('7000')
  })
})

describe('headLine', () => {
  it('leaves a short text as it is', () => {
    expect(headLine('Compacted while idle, before the prompt cache expired')).toBe('Compacted while idle, before the prompt cache expired')
  })

  it('writes a text over several lines on one, with the runs of white space folded into single spaces', () => {
    expect(headLine('<command-name>/model</command-name>\n            <command-message>model</command-message>\n')).toBe(
      '<command-name>/model</command-name> <command-message>model</command-message>',
    )
  })

  it('cuts a long text after 120 characters and says so', () => {
    const head = headLine('x'.repeat(500))

    expect(head).toBe(`${'x'.repeat(120)}…`)
  })

  it('does not cut a text of exactly 120 characters', () => {
    expect(headLine('y'.repeat(120))).toBe('y'.repeat(120))
  })

  it('gives the head of a 50 KB text without a trace of the rest', () => {
    const head = headLine(`summary of the compacted turns ${'z'.repeat(50_000)}`)

    expect(head).toHaveLength(121)
    expect(head.startsWith('summary of the compacted turns zzz')).toBe(true)
    expect(head.endsWith('…')).toBe(true)
  })

  it('says so when a text that begins with a lot of white space goes on past the head', () => {
    expect(headLine(`${' '.repeat(1_000)}the start\n${'w'.repeat(500)}`)).toBe(`the start ${'w'.repeat(110)}…`)
  })

  it('takes the number of characters as an argument', () => {
    expect(headLine('abcdefghij', 4)).toBe('abcd…')
  })

  it('does not leave a space in front of the ellipsis', () => {
    expect(headLine('abc def', 4)).toBe('abc…')
  })
})

describe('needsEarlier', () => {
  it('is true for a page of fewer than 40 rows that has a page before it', () => {
    expect(needsEarlier(page(rowsOf('a', 39), 1234))).toBe(true)
  })

  it('is false for a page of 40 rows', () => {
    expect(needsEarlier(page(rowsOf('a', 40), 1234))).toBe(false)
  })

  it('is false for a short page that starts at the beginning of the file: there is nothing before it', () => {
    expect(needsEarlier(page(rowsOf('a', 3), null))).toBe(false)
  })
})

describe('mergeLatest', () => {
  // `held` is what the page has: an earlier page and the latest page as it was; `latest` is the latest page read again.
  const early = rowsOf('early', 3)
  const late = rowsOf('late', 4)

  it('puts the latest page in place of the rows it covers and keeps the earlier pages', () => {
    const held = page([...early, ...late.slice(0, 3)], 900)
    const latest = page(late.slice(1), 1500)

    expect(mergeLatest(held, latest).rows).toEqual([...early, late[0], ...late.slice(1)])
  })

  it('keeps the cursor to what comes before the rows it holds, not the latest page’s own', () => {
    const held = page([...early, ...late.slice(0, 3)], 900)
    const latest = page(late.slice(1), 1500)

    expect(mergeLatest(held, latest).nextBefore).toBe(900)
  })

  it('takes the rows of the latest page as they are now: a row that was written to again is the new one', () => {
    const held = page([late[0], late[1]], null)
    const changed = { ...late[1], text: 'late 2, the whole of it' }

    expect(mergeLatest(held, page([changed, late[2]], null)).rows).toEqual([late[0], changed, late[2]])
  })

  it('adds the new rows when the latest page starts where the held one did', () => {
    const held = page(late.slice(0, 2), 4000)

    expect(mergeLatest(held, page(late, 4000))).toEqual(page(late, 4000))
  })

  it('does nothing when the latest page is the one it holds', () => {
    const held = page([...early, ...late], 900)

    expect(mergeLatest(held, page(late, 1500))).toEqual(held)
  })

  it('holds the same rows however many times the same latest page is merged', () => {
    const held = page([...early, ...late.slice(0, 2)], 900)
    const latest = page(late.slice(1), 1500)

    const once = mergeLatest(held, latest)

    expect(mergeLatest(once, latest)).toEqual(once)
  })

  it('starts over from the latest page when it has no row in common with what is held: lines were missed in between', () => {
    const held = page([...early, late[0]], 900)
    const latest = page(rowsOf('much later', 5), 7000)

    expect(mergeLatest(held, latest)).toEqual(latest)
  })

  it('takes the latest page when nothing is held yet', () => {
    const latest = page(late, 1500)

    expect(mergeLatest(page([], null), latest)).toEqual(latest)
  })

  it('keeps what is held when the latest page has no rows', () => {
    const held = page([...early, ...late], 900)

    expect(mergeLatest(held, page([], 2000))).toBe(held)
  })

  it('finds the first row of the latest page by the line it came from, not by its words: two lines can say the same', () => {
    const held = page([row({ uuid: 'a', text: 'same words' }), row({ uuid: 'b', text: 'same words' })], null)
    const latest = page([row({ uuid: 'b', text: 'same words' }), row({ uuid: 'c', text: 'new' })], null)

    expect(mergeLatest(held, latest).rows.map((each) => each.uuid)).toEqual(['a', 'b', 'c'])
  })
})
