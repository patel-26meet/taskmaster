import { describe, expect, it } from 'vitest'
import { NOW, subagent } from '../test/fixtures'
import { orderSubagents } from './subagents'

describe('orderSubagents', () => {
  const list = [
    subagent({ toolUseId: 'old-done', status: 'done', startedAt: NOW - 300_000 }),
    subagent({ toolUseId: 'old-running', status: 'running', finishedAt: null, startedAt: NOW - 200_000 }),
    subagent({ toolUseId: 'new-done', status: 'done', startedAt: NOW - 10_000 }),
    subagent({ toolUseId: 'new-running', status: 'running', finishedAt: null, startedAt: NOW - 100_000 }),
    subagent({ toolUseId: 'new-unknown', status: 'unknown', finishedAt: null, startedAt: NOW - 5_000 }),
  ]

  it('puts the running subagents first, and each group newest first: a status that is not running is not running', () => {
    expect(orderSubagents(list).map((each) => each.toolUseId)).toEqual(['new-running', 'old-running', 'new-unknown', 'new-done', 'old-done'])
  })

  it('gives the same order whatever order the subagents arrive in', () => {
    const expected = orderSubagents(list).map((each) => each.toolUseId)

    expect(orderSubagents(list.toReversed()).map((each) => each.toolUseId)).toEqual(expected)
    expect(orderSubagents([list[3], list[0], list[4], list[2], list[1]]).map((each) => each.toolUseId)).toEqual(expected)
  })

  it('does not change the list it is given', () => {
    const before = list.map((each) => each.toolUseId)

    orderSubagents(list)

    expect(list.map((each) => each.toolUseId)).toEqual(before)
  })

  it('keeps the order of subagents that began at the same time', () => {
    const same = [subagent({ toolUseId: 'a', startedAt: NOW }), subagent({ toolUseId: 'b', startedAt: NOW }), subagent({ toolUseId: 'c', startedAt: NOW })]

    expect(orderSubagents(same).map((each) => each.toolUseId)).toEqual(['a', 'b', 'c'])
  })

  it('gives nothing for no subagents', () => {
    expect(orderSubagents([])).toEqual([])
  })
})
