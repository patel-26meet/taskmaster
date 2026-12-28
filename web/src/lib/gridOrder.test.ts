import { describe, expect, it } from 'vitest'
import { type Grid, hideTile, parseGrid, placeAt, reconcile, setCount, showTile, swapInOrder, tilesOf } from './gridOrder'

const grid = (on: string[], count = 6, seen: string[] = on): Grid => ({ on, seen, count })
const rows = (ids: string[], over: Record<string, { live?: boolean; joins?: boolean }> = {}) => ids.map((id) => ({ id, live: true, joins: true, ...over[id] }))

describe('parseGrid', () => {
  it('reads the old saved order as the on-list, all of it seen, at six tiles', () => {
    expect(parseGrid(['b', 'a', 7])).toEqual({ on: ['b', 'a'], seen: ['b', 'a'], count: 6 })
  })

  it('reads the saved shape and clamps the tile count to 1..6', () => {
    expect(parseGrid({ on: ['a'], seen: ['a', 'b'], count: 3 })).toEqual({ on: ['a'], seen: ['a', 'b'], count: 3 })
    expect(parseGrid({ on: ['a'], seen: ['a'], count: 9 }).count).toBe(6)
    expect(parseGrid({ on: ['a'], seen: ['a'], count: 0 }).count).toBe(1)
  })

  it('falls back to an empty grid of six for anything else', () => {
    expect(parseGrid(null)).toEqual({ on: [], seen: [], count: 6 })
    expect(parseGrid({ on: 'x' })).toEqual({ on: [], seen: [], count: 6 })
  })
})

describe('tilesOf', () => {
  it('shows the first count live ids of the on-list and parks the rest', () => {
    expect(tilesOf(grid(['x', 'b', 'a', 'c'], 2), ['a', 'b', 'c'])).toEqual({ shown: ['b', 'a'], parked: ['c'] })
  })
})

describe('reconcile', () => {
  it('a new session that joins takes a place while the grid is below the tile count, sorted by id', () => {
    expect(reconcile(grid([], 2), rows(['c', 'a', 'b']))).toEqual({ on: ['a', 'b'], seen: ['a', 'b', 'c'], count: 2 })
  })

  it('a new session that does not join by itself is only seen', () => {
    expect(reconcile(grid(['a']), rows(['a', 'z'], { z: { joins: false } }))).toEqual({ on: ['a'], seen: ['a', 'z'], count: 6 })
  })

  it('a hidden session stays hidden, also when there is room', () => {
    const g = grid(['a'], 6, ['a', 'b'])
    expect(reconcile(g, rows(['a', 'b']))).toBe(g)
  })

  it('a session that was only a chip does not jump on when a place frees up', () => {
    const full = reconcile(grid(['a', 'b'], 2), rows(['a', 'b', 'c']))
    expect(full.on).toEqual(['a', 'b'])
    expect(reconcile(hideTile(full, 'a'), rows(['a', 'b', 'c'])).on).toEqual(['b'])
  })

  it('parked tiles count as on the grid, so a new session does not join over them', () => {
    expect(reconcile(grid(['a', 'b', 'c'], 2), rows(['a', 'b', 'c', 'd'])).on).toEqual(['a', 'b', 'c'])
  })

  it('a row that is not live is not seen yet and takes no place', () => {
    expect(reconcile(grid([]), rows(['a', 'e'], { e: { live: false } }))).toEqual({ on: ['a'], seen: ['a'], count: 6 })
  })

  it('drops ids of rows that are gone, and keeps the place of a row that is not live now', () => {
    expect(reconcile(grid(['a', 'gone', 'e'], 6, ['a', 'gone', 'e', 'old']), rows(['a', 'e'], { e: { live: false } }))).toEqual({ on: ['a', 'e'], seen: ['a', 'e'], count: 6 })
  })
})

describe('hide, show and the tile count', () => {
  it('hide takes the id off the on-list and keeps it seen', () => {
    expect(hideTile(grid(['a', 'b', 'c']), 'b')).toEqual({ on: ['a', 'c'], seen: ['a', 'b', 'c'], count: 6 })
  })

  it('show appends while there is room', () => {
    expect(showTile(grid(['a'], 3, ['a', 'b']), ['a', 'b'], 'b')).toEqual({ on: ['a', 'b'], seen: ['a', 'b'], count: 3 })
  })

  it('show at the tile count raises the count and goes before the parked ones', () => {
    expect(showTile(grid(['a', 'b', 'p'], 2, ['a', 'b', 'p', 'z']), ['a', 'b', 'p', 'z'], 'z')).toEqual({ on: ['a', 'b', 'z', 'p'], seen: ['a', 'b', 'p', 'z'], count: 3 })
  })

  it('show of a parked id moves it to the first place after the shown ones', () => {
    expect(showTile(grid(['a', 'b', 'p', 'q'], 2), ['a', 'b', 'p', 'q'], 'q')).toEqual(grid(['a', 'b', 'q', 'p'], 3, ['a', 'b', 'p', 'q']))
  })

  it('show at six on screen answers null: the grid is full', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f']
    expect(showTile(grid(six, 6, [...six, 'z']), [...six, 'z'], 'z')).toBeNull()
  })

  it('lowering the count parks the last tiles and raising it brings the same ones back', () => {
    const live = ['a', 'b', 'c', 'd']
    const low = setCount(grid(live, 4), 2)
    expect(tilesOf(low, live)).toEqual({ shown: ['a', 'b'], parked: ['c', 'd'] })
    expect(tilesOf(setCount(low, 4), live)).toEqual({ shown: live, parked: [] })
    expect(setCount(low, 9).count).toBe(6)
  })
})

describe('placeAt', () => {
  it('swaps places when the picked id is already on the grid, parked or not', () => {
    expect(placeAt(grid(['a', 'b', 'c']), 'c', 'a').on).toEqual(['c', 'b', 'a'])
  })

  it('takes the place and the old one goes off when the picked id is not on the grid', () => {
    expect(placeAt(grid(['a', 'b'], 6, ['a', 'b', 'z']), 'z', 'b')).toEqual({ on: ['a', 'z'], seen: ['a', 'b', 'z'], count: 6 })
  })

  it('changes nothing for an unknown place or the same id', () => {
    const g = grid(['a', 'b'])
    expect(placeAt(g, 'z', 'q')).toBe(g)
    expect(placeAt(g, 'a', 'a')).toBe(g)
  })
})

describe('swapInOrder', () => {
  it('swaps two ids and moves nothing else', () => {
    expect(swapInOrder(['a', 'b', 'c', 'd'], 'a', 'c')).toEqual(['c', 'b', 'a', 'd'])
  })

  it('appends an id that is not in the order before swapping', () => {
    expect(swapInOrder(['a', 'b'], 'z', 'a')).toEqual(['z', 'b', 'a'])
  })

  it('swapping an id with itself or an unknown target changes nothing', () => {
    expect(swapInOrder(['a', 'b'], 'a', 'a')).toEqual(['a', 'b'])
    expect(swapInOrder(['a', 'b'], 'a', 'q')).toEqual(['a', 'b'])
  })
})
