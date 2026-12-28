import { describe, expect, it } from 'vitest'
import { NOW, decisionRequest, inboxItem, session } from '../test/fixtures'
import { FINISHED_WINDOW_MS, placeSessions, type Lanes } from './lanes'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const finished = (sessionId: string, over = {}) =>
  inboxItem({ id: `fin:${sessionId}`, kind: 'finished', sessionId, at: NOW - HOUR, decision: null, ...over })
const permission = (sessionId: string | null, over = {}) =>
  inboxItem({ id: `d-${sessionId ?? 'x'}`, kind: 'permission', sessionId, decision: decisionRequest({ sessionId: sessionId ?? '' }), ...over })

const ids = (lanes: Lanes) => ({
  needs: lanes.needs.map((l) => l.key), working: lanes.working.map((l) => l.key), finished: lanes.finished.map((l) => l.key),
  quiet: lanes.quiet.map((l) => l.key), idle: lanes.idle.map((l) => l.key), ended: lanes.ended.map((l) => l.key),
})
const empty = { needs: [], working: [], finished: [], quiet: [], idle: [], ended: [] }

describe('placeSessions', () => {
  it('exports a three weekday finished window', () => {
    expect(FINISHED_WINDOW_MS).toBe(3 * DAY)
  })

  it('does not count the weekend against a finish', () => {
    const monday = new Date(2026, 9, 26, 12).getTime()
    const idle = [session({ sessionId: 'i', state: 'idle' })]
    const at = (day: number, hour: number) => finished('i', { at: new Date(2026, 9, day, hour).getTime() })
    expect(ids(placeSessions(idle, [at(23, 12)], monday))).toEqual({ ...empty, finished: ['i'] })
    expect(ids(placeSessions(idle, [at(21, 13)], monday))).toEqual({ ...empty, finished: ['i'] })
    expect(ids(placeSessions(idle, [at(21, 11)], monday))).toEqual({ ...empty, idle: ['i'] })
  })

  it('puts a working session whose subagent has a pending permission in needs only', () => {
    const lanes = placeSessions([session({ sessionId: 'w', state: 'working' })], [permission('w')], NOW)
    expect(ids(lanes)).toEqual({ ...empty, needs: ['w'] })
  })

  it('puts a waiting session with no inbox item in needs with a null item', () => {
    const lanes = placeSessions([session({ sessionId: 'w', state: 'waiting', updatedAt: NOW - 5 })], [], NOW)
    expect(lanes.needs).toMatchObject([{ key: 'w', place: 'needs', item: null, at: NOW - 5 }])
  })

  it('places a waiting session by state when the inbox is null', () => {
    const lanes = placeSessions([session({ sessionId: 'w', state: 'waiting' })], null, NOW)
    expect(ids(lanes)).toEqual({ ...empty, needs: ['w'] })
  })

  it('uses the oldest decision or asks item of a session with several', () => {
    const lanes = placeSessions(
      [session({ sessionId: 's', state: 'idle' })],
      [permission('s', { id: 'new', at: NOW - 10 }), inboxItem({ id: 'ask:s', kind: 'asks', sessionId: 's', at: NOW - 500, decision: null }), permission('s', { id: 'mid', at: NOW - 100 })],
      NOW,
    )
    expect(lanes.needs).toHaveLength(1)
    expect(lanes.needs[0].item?.id).toBe('ask:s')
    expect(lanes.needs[0].at).toBe(NOW - 500)
  })

  it('keeps an outside-workspace permission item with no session in needs, keyed by the item', () => {
    const lanes = placeSessions([], [permission(null, { id: 'out1' })], NOW)
    expect(lanes.needs).toMatchObject([{ key: 'out1', session: null, place: 'needs' }])
  })

  it('sorts needs oldest first and breaks ties on the session id', () => {
    const lanes = placeSessions(
      [session({ sessionId: 'b', state: 'waiting', updatedAt: NOW - 100 }), session({ sessionId: 'a', state: 'waiting', updatedAt: NOW - 100 }), session({ sessionId: 'c', state: 'waiting', updatedAt: NOW - 900 })],
      [],
      NOW,
    )
    expect(ids(lanes).needs).toEqual(['c', 'a', 'b'])
  })

  it('sorts working by name', () => {
    const lanes = placeSessions([
      session({ sessionId: '1', state: 'working', name: 'zeta' }), session({ sessionId: '2', state: 'working', name: 'alpha' }),
    ], [], NOW)
    expect(ids(lanes).working).toEqual(['2', '1'])
  })

  it('puts an idle session with a one hour old finished item in finished', () => {
    const lanes = placeSessions([session({ sessionId: 'i', state: 'idle' })], [finished('i')], NOW)
    expect(ids(lanes)).toEqual({ ...empty, finished: ['i'] })
  })

  it('puts an ended session with a recent finished item in finished', () => {
    const lanes = placeSessions([session({ sessionId: 'e', state: 'done', alive: false, endedAt: NOW - HOUR })], [finished('e')], NOW)
    expect(ids(lanes)).toEqual({ ...empty, finished: ['e'] })
  })

  it('puts an ended session with a five day old finished item in ended', () => {
    const lanes = placeSessions([session({ sessionId: 'e', state: 'done', alive: false, endedAt: NOW - 5 * DAY })], [finished('e', { at: NOW - 5 * DAY })], NOW)
    expect(ids(lanes)).toEqual({ ...empty, ended: ['e'] })
  })

  it('measures the finish by the turn end when there is one', () => {
    const turn = { startedAt: 0, endedAt: NOW - 5 * DAY, toolCalls: 0, filesEdited: [], commits: [], pushed: false, failedCommand: null, lastMessage: null, lastText: null }
    const lanes = placeSessions([session({ sessionId: 'i', state: 'idle' })], [finished('i', { at: NOW - HOUR, turn })], NOW)
    expect(ids(lanes)).toEqual({ ...empty, idle: ['i'] })
  })

  it('puts a staleAged session with an unseen finished item in quiet', () => {
    const lanes = placeSessions([session({ sessionId: 'q', state: 'stale', staleAged: true })], [finished('q')], NOW)
    expect(ids(lanes)).toEqual({ ...empty, quiet: ['q'] })
  })

  it('drops a finished item with no session', () => {
    expect(ids(placeSessions([], [finished('gone')], NOW))).toEqual(empty)
  })

  it('ignores a proposal item', () => {
    const proposal = inboxItem({ id: 'prop:x', kind: 'proposal', sessionId: 's', decision: null })
    expect(ids(placeSessions([session({ sessionId: 's', state: 'idle' })], [proposal], NOW))).toEqual({ ...empty, idle: ['s'] })
  })

  it('places by state alone when the inbox is null', () => {
    const lanes = placeSessions([
      session({ sessionId: 'w', state: 'working' }), session({ sessionId: 'q', state: 'stale' }),
      session({ sessionId: 'i', state: 'idle' }), session({ sessionId: 'd', state: 'done', endedAt: NOW - 5 }),
    ], null, NOW)
    expect(ids(lanes)).toEqual({ needs: [], working: ['w'], finished: [], quiet: ['q'], idle: ['i'], ended: ['d'] })
  })

  it('orders finished newest first, quiet longest quiet first, idle newest first, ended newest endedAt first', () => {
    const lanes = placeSessions([
      session({ sessionId: 'f1', state: 'idle' }), session({ sessionId: 'f2', state: 'idle' }),
      session({ sessionId: 'q1', state: 'stale', updatedAt: NOW - 3 * DAY }), session({ sessionId: 'q2', state: 'stale', updatedAt: NOW - 9 * DAY }),
      session({ sessionId: 'i1', state: 'idle', updatedAt: NOW - 50 }), session({ sessionId: 'i2', state: 'idle', updatedAt: NOW - 10 }),
      session({ sessionId: 'e1', state: 'done', endedAt: NOW - 50 }), session({ sessionId: 'e2', state: 'done', endedAt: NOW - 10 }),
    ], [finished('f1', { at: NOW - 2 * HOUR }), finished('f2', { at: NOW - HOUR })], NOW)
    expect(ids(lanes)).toMatchObject({ finished: ['f2', 'f1'], quiet: ['q2', 'q1'], idle: ['i2', 'i1'], ended: ['e2', 'e1'] })
  })

  it('gives the same output for shuffled inputs', () => {
    const sessions = [
      session({ sessionId: 'a', state: 'idle', updatedAt: NOW - 5 }), session({ sessionId: 'b', state: 'idle', updatedAt: NOW - 5 }),
      session({ sessionId: 'c', state: 'working', name: 'n' }), session({ sessionId: 'd', state: 'working', name: 'n' }),
      session({ sessionId: 'e', state: 'waiting' }), session({ sessionId: 'f', state: 'waiting' }),
    ]
    const inbox = [finished('a'), finished('b'), permission('c'), permission(null, { id: 'o1' })]
    expect(placeSessions([...sessions].reverse(), [...inbox].reverse(), NOW)).toEqual(placeSessions(sessions, inbox, NOW))
  })
})
