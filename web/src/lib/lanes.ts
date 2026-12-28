import { type InboxItem, type SessionSummary, weekdayMsBetween } from '@taskmaster/shared'

export type Place = 'needs' | 'working' | 'finished' | 'quiet' | 'idle' | 'ended'
export interface LaneItem { key: string; place: Place; session: SessionSummary | null; item: InboxItem | null; at: number }
export interface Lanes { needs: LaneItem[]; working: LaneItem[]; finished: LaneItem[]; quiet: LaneItem[]; idle: LaneItem[]; ended: LaneItem[] }

/** An unseen finish older than this many weekday milliseconds no longer counts as Finished: the session is quiet, idle or ended by its state. */
export const FINISHED_WINDOW_MS = 3 * 24 * 60 * 60 * 1000

const NEEDS_KINDS: ReadonlySet<string> = new Set(['permission', 'question', 'plan', 'asks'])

const finishedAt = (item: InboxItem): number => item.turn?.endedAt ?? item.at
const tie = (a: LaneItem, b: LaneItem): number => a.key.localeCompare(b.key)
const oldestFirst = (a: LaneItem, b: LaneItem): number => a.at - b.at || tie(a, b)
const newestFirst = (a: LaneItem, b: LaneItem): number => b.at - a.at || tie(a, b)

/** One place per session, the first of needs, working, finished, quiet, idle, ended; `inbox` null places by state alone. */
export function placeSessions(sessions: readonly SessionSummary[], inbox: readonly InboxItem[] | null, now: number = Date.now()): Lanes {
  const lanes: Lanes = { needs: [], working: [], finished: [], quiet: [], idle: [], ended: [] }
  const known = new Set(sessions.map((s) => s.sessionId))
  const needsItems = new Map<string, InboxItem>()
  const finishes = new Map<string, InboxItem>()

  for (const item of inbox ?? []) {
    if (NEEDS_KINDS.has(item.kind)) {
      if (item.sessionId === null || !known.has(item.sessionId)) {
        lanes.needs.push({ key: item.id, place: 'needs', session: null, item, at: item.at })
        continue
      }
      const held = needsItems.get(item.sessionId)
      if (!held || item.at < held.at || (item.at === held.at && item.id < held.id)) needsItems.set(item.sessionId, item)
    } else if (item.kind === 'finished' && item.sessionId !== null && known.has(item.sessionId)) {
      const held = finishes.get(item.sessionId)
      if (!held || finishedAt(item) > finishedAt(held) || (finishedAt(item) === finishedAt(held) && item.id < held.id)) finishes.set(item.sessionId, item)
    }
  }

  for (const s of sessions) {
    const need = needsItems.get(s.sessionId) ?? null
    const fin = finishes.get(s.sessionId) ?? null
    const lane = (place: Place, item: InboxItem | null, at: number): LaneItem => ({ key: s.sessionId, place, session: s, item, at })

    if (need || s.state === 'waiting') lanes.needs.push(lane('needs', need, need ? need.at : s.updatedAt))
    else if (s.state === 'working') lanes.working.push(lane('working', null, s.updatedAt))
    else if (fin && !s.staleAged && weekdayMsBetween(finishedAt(fin), now) < FINISHED_WINDOW_MS) lanes.finished.push(lane('finished', fin, finishedAt(fin)))
    else if (s.state === 'stale') lanes.quiet.push(lane('quiet', null, s.updatedAt))
    else if (s.state === 'idle') lanes.idle.push(lane('idle', null, s.updatedAt))
    else if (s.state === 'done') lanes.ended.push(lane('ended', null, s.endedAt ?? s.updatedAt))
  }

  lanes.needs.sort(oldestFirst)
  lanes.working.sort((a, b) => (a.session?.name ?? '').localeCompare(b.session?.name ?? '') || tie(a, b))
  lanes.finished.sort(newestFirst)
  lanes.quiet.sort(oldestFirst)
  lanes.idle.sort(newestFirst)
  lanes.ended.sort(newestFirst)
  return lanes
}
