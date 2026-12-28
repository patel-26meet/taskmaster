import { describe, expect, it } from 'vitest'
import { tokens } from '../test/fixtures'
import { contextLine, formatClock, formatDay, formatDuration, formatTokens, hasWindow, modelChip, relativeTime, windowNote } from './format'

describe('formatTokens', () => {
  it.each([
    [0, '0'],
    [850, '850'],
    [1_000, '1k'],
    [132_400, '132k'],
    [200_000, '200k'],
    [999_600, '1,000k'],
    [1_000_000, '1,000k'],
  ])('writes %i as %s', (count, text) => {
    expect(formatTokens(count)).toBe(text)
  })
})

describe('contextLine', () => {
  it('shows the context, the window it is measured against and the share used', () => {
    expect(contextLine(tokens({ context: 132_400, windowSize: 1_000_000 }))).toBe('132k / 1,000k (13%)')
  })

  it('rounds the share to a whole percent', () => {
    expect(contextLine(tokens({ context: 123_000, windowSize: 200_000 }))).toBe('123k / 200k (62%)')
  })

  it('shows an empty context', () => {
    expect(contextLine(tokens({ context: 0, windowSize: 200_000 }))).toBe('0 / 200k (0%)')
  })

  it('does not clamp a context that is larger than its window', () => {
    expect(contextLine(tokens({ context: 430_000, windowSize: 200_000 }))).toBe('430k / 200k (215%)')
  })

  it.each([null, 0, -200_000])('shows only the context when the window size is %s: there is nothing to measure against', (windowSize) => {
    expect(contextLine(tokens({ context: 132_400, windowSize }))).toBe('132k')
  })
})

describe('hasWindow', () => {
  it.each([
    [1_000_000, true],
    [200_000, true],
    [1, true],
    [0, false],
    [-200_000, false],
    [null, false],
  ])('says a window size of %s is known: %s', (windowSize, known) => {
    expect(hasWindow(tokens({ windowSize }))).toBe(known)
  })
})

describe('windowNote', () => {
  it('spells out the window size and says it comes from the config entry of the model', () => {
    expect(windowNote(tokens({ windowSize: 1_000_000, windowSource: 'model' }))).toBe('window 1,000,000 tokens, from the config entry for this model')
  })

  it('says the window size comes from the config default when the model has no entry of its own', () => {
    expect(windowNote(tokens({ windowSize: 200_000, windowSource: 'default' }))).toBe('window 200,000 tokens, from the config default')
  })

  it("says Claude Code's statusline reported the window size when that is where it came from", () => {
    expect(windowNote(tokens({ windowSize: 1_000_000, windowSource: 'statusline' }))).toBe("window 1,000,000 tokens, reported by Claude Code's statusline")
  })

  it.each([null, 0, -200_000])('says the window size is unknown when it is %s, whatever the source says', (windowSize) => {
    expect(windowNote(tokens({ windowSize, windowSource: 'default' }))).toBe('window size unknown')
    expect(windowNote(tokens({ windowSize, windowSource: 'model' }))).toBe('window size unknown')
    expect(windowNote(tokens({ windowSize, windowSource: 'statusline' }))).toBe('window size unknown')
  })
})

describe('modelChip', () => {
  it('shows the exact model id and the effort', () => {
    expect(modelChip('claude-fable-5-1', 'xhigh')).toBe('claude-fable-5-1 · xhigh')
  })

  it('shows a dated model id as it was written', () => {
    expect(modelChip('claude-haiku-4-5-20251001', null)).toBe('claude-haiku-4-5-20251001')
  })

  it('says so when the model is not known, and still shows the effort', () => {
    expect(modelChip(null, null)).toBe('model unknown')
    expect(modelChip(null, 'high')).toBe('model unknown · high')
  })
})

describe('relativeTime', () => {
  const now = Date.UTC(2026, 9, 22, 12, 0, 0)

  it.each([
    [0, 'just now'],
    [4_999, 'just now'],
    [5_000, '5 s ago'],
    [59_999, '59 s ago'],
    [60_000, '1 m ago'],
    [180_000, '3 m ago'],
    [3_599_000, '59 m ago'],
    [3_600_000, '1 h ago'],
    [23 * 3_600_000 + 59 * 60_000, '23 h ago'],
    [24 * 3_600_000, '1 d ago'],
    [9 * 86_400_000, '9 d ago'],
  ])('writes %i ms ago as "%s"', (ago, text) => {
    expect(relativeTime(now - ago, now)).toBe(text)
  })

  it('treats a time ahead of the clock as just now', () => {
    expect(relativeTime(now + 12_000, now)).toBe('just now')
  })
})

describe('formatDuration', () => {
  it.each([
    [0, '0 s'],
    [25_700, '25 s'],
    [60_000, '1 m 0 s'],
    [192_000, '3 m 12 s'],
    [3_600_000, '1 h 0 m'],
    [3_900_000, '1 h 5 m'],
  ])('writes %i ms as "%s"', (ms, text) => {
    expect(formatDuration(ms)).toBe(text)
  })

  it('writes a negative span as zero', () => {
    expect(formatDuration(-4_000)).toBe('0 s')
  })
})

describe('formatClock', () => {
  it('writes the time of day in the local zone on 24 hours, to the second', () => {
    expect(formatClock(new Date(2026, 9, 22, 14, 5, 9).getTime())).toBe('14:05:09')
  })

  it('pads the hour, the minute and the second', () => {
    expect(formatClock(new Date(2026, 9, 22, 4, 7, 2, 900).getTime())).toBe('04:07:02')
  })
})

describe('formatDay', () => {
  it('writes the date in the local zone as year, month and day', () => {
    expect(formatDay(new Date(2026, 9, 22, 14, 5, 9).getTime())).toBe('2026-10-22')
  })

  it('pads the month and the day', () => {
    expect(formatDay(new Date(2026, 0, 5, 12, 0, 0).getTime())).toBe('2026-01-05')
  })

  it('keeps the day from its first moment to its last', () => {
    expect(formatDay(new Date(2026, 9, 22, 0, 0, 0).getTime())).toBe('2026-10-22')
    expect(formatDay(new Date(2026, 9, 22, 23, 59, 59, 999).getTime())).toBe('2026-10-22')
    expect(formatDay(new Date(2026, 9, 23, 0, 0, 0).getTime())).toBe('2026-10-23')
  })
})
