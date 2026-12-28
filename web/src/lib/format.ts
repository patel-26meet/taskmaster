import type { TokenUsage } from '@taskmaster/shared'

/** 132400 → "132k", 1000000 → "1,000k"; a count under a thousand is written as it is. */
export function formatTokens(count: number): string {
  return count < 1000 ? String(count) : `${Math.round(count / 1000).toLocaleString('en-US')}k`
}

/**
 * Whether the usage has a window size to measure against. A size that is null, zero or negative is "unknown" wherever the window
 * is shown: the context line has no window and no percent, and nothing says where the window came from.
 */
export function hasWindow(tokens: TokenUsage): tokens is TokenUsage & { windowSize: number } {
  return tokens.windowSize !== null && tokens.windowSize > 0
}

/**
 * The context a session (or subagent) holds against the window it is measured against: "132k / 1,000k (13%)". Without a known
 * window there is nothing to measure against, and the line is the context alone. A context over its window is shown as it is.
 */
export function contextLine(tokens: TokenUsage): string {
  if (!hasWindow(tokens)) return formatTokens(tokens.context)
  return `${formatTokens(tokens.context)} / ${formatTokens(tokens.windowSize)} (${Math.round((tokens.context * 100) / tokens.windowSize)}%)`
}

const WINDOW_SOURCE: Record<TokenUsage['windowSource'], string> = {
  statusline: "reported by Claude Code's statusline",
  model: 'from the config entry for this model',
  default: 'from the config default',
}

/**
 * The window size in full and where it came from, in words: "window 1,000,000 tokens, reported by Claude Code's statusline" (the
 * exact window the session runs with), "... from the config entry for this model", or "... from the config default" when the model
 * has no entry of its own. Without a known window size there is nothing to say about it.
 */
export function windowNote(tokens: TokenUsage): string {
  if (!hasWindow(tokens)) return 'window size unknown'
  return `window ${tokens.windowSize.toLocaleString('en-US')} tokens, ${WINDOW_SOURCE[tokens.windowSource]}`
}

/** The exact model id as Claude Code wrote it, and the effort when there is one: "claude-fable-5-1 · xhigh". */
export function modelChip(model: string | null, effort: string | null): string {
  const id = model ?? 'model unknown'
  return effort === null ? id : `${id} · ${effort}`
}

/** How long ago `then` was: "just now", "45 s ago", "3 m ago", "2 h ago", "4 d ago". A time ahead of `now` is just now. */
export function relativeTime(then: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - then) / 1000))
  if (seconds < 5) return 'just now'
  if (seconds < 60) return `${seconds} s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} m ago`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`
}

/** A span of time as "25 s", "3 m 12 s" or "1 h 5 m". */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes} m ${seconds % 60} s` : `${Math.floor(minutes / 60)} h ${minutes % 60} m`
}

/** The time of day of a moment, in the local zone on 24 hours, to the second: "14:05:09". */
export function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-GB')
}

/** The date of a moment, in the local zone, as year, month and day: "2026-10-15". */
export function formatDay(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
