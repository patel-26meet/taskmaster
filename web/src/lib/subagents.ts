import type { SubagentSummary } from '@taskmaster/shared'

/**
 * The order subagents are listed in, in the panel of a session and in the expanded card of the board alike: the running ones first (they are what a person looks
 * for), then the others, each group newest first. A new list: the one given is not changed.
 */
export function orderSubagents(subagents: readonly SubagentSummary[]): SubagentSummary[] {
  return subagents.toSorted((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.startedAt - a.startedAt)
}
