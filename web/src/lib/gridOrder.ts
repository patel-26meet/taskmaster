export const MAX_TILES = 6

/** What the grid remembers: `on` is the places in order, `seen` tells a new session from one Meet took off, `count` is how many of `on` show. */
export type Grid = { on: string[]; seen: string[]; count: number }
export type GridRow = { id: string; live: boolean; joins: boolean }

function strings(list: unknown): string[] | null {
  return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : null
}

function clamp(count: unknown): number {
  return typeof count === 'number' && Number.isFinite(count) ? Math.min(MAX_TILES, Math.max(1, Math.round(count))) : MAX_TILES
}

/** Reads the saved grid; the old saved value, a plain order, becomes the on-list with all of it seen. */
export function parseGrid(raw: unknown): Grid {
  const old = strings(raw)
  if (old !== null) return { on: old, seen: old, count: MAX_TILES }
  const saved = (raw ?? {}) as Partial<Record<keyof Grid, unknown>>
  const on = strings(saved.on)
  if (on === null) return { on: [], seen: [], count: MAX_TILES }
  return { on, seen: strings(saved.seen) ?? on, count: clamp(saved.count) }
}

export function tilesOf(grid: Grid, live: string[]): { shown: string[]; parked: string[] } {
  const ok = new Set(live)
  const on = grid.on.filter((id) => ok.has(id))
  return { shown: on.slice(0, grid.count), parked: on.slice(grid.count) }
}

/** Fits the grid to the rows: gone ids drop out, and a live row not seen before takes a place only if it joins and the grid is below the count. Answers the same grid when nothing changes. */
export function reconcile(grid: Grid, rows: GridRow[]): Grid {
  const known = new Set(rows.map((row) => row.id))
  const on = grid.on.filter((id) => known.has(id))
  const seen = grid.seen.filter((id) => known.has(id))
  const old = new Set([...on, ...seen])
  const live = new Set(rows.filter((row) => row.live).map((row) => row.id))
  let placed = on.filter((id) => live.has(id)).length
  const fresh = rows.filter((row) => row.live && !old.has(row.id)).sort((a, b) => (a.id < b.id ? -1 : 1))
  for (const row of fresh) {
    seen.push(row.id)
    if (!row.joins || placed >= grid.count) continue
    on.push(row.id)
    placed += 1
  }
  return fresh.length === 0 && on.length === grid.on.length && seen.length === grid.seen.length ? grid : { on, seen, count: grid.count }
}

function withSeen(seen: string[], id: string): string[] {
  return seen.includes(id) ? seen : [...seen, id]
}

export function hideTile(grid: Grid, id: string): Grid {
  return { ...grid, on: grid.on.filter((other) => other !== id), seen: withSeen(grid.seen, id) }
}

/** Puts `id` on screen after the shown tiles, raising the count when the grid is at it. Null when six already show. */
export function showTile(grid: Grid, live: string[], id: string): Grid | null {
  const { shown, parked } = tilesOf(grid, live)
  if (shown.includes(id)) return grid
  const atCount = shown.length >= grid.count
  if (atCount && grid.count >= MAX_TILES) return null
  const on = grid.on.filter((other) => other !== id)
  const next = parked.find((other) => other !== id)
  on.splice(next === undefined ? on.length : on.indexOf(next), 0, id)
  return { on, seen: withSeen(grid.seen, id), count: atCount ? grid.count + 1 : grid.count }
}

export function setCount(grid: Grid, count: number): Grid {
  return { ...grid, count: clamp(count) }
}

/** Shows `id` in the place of `at`: the two swap when `id` is on the grid already, otherwise `at` goes off. */
export function placeAt(grid: Grid, id: string, at: string): Grid {
  if (id === at || !grid.on.includes(at)) return grid
  if (grid.on.includes(id)) return { ...grid, on: swapInOrder(grid.on, id, at) }
  return { ...grid, on: grid.on.map((other) => (other === at ? id : other)), seen: withSeen(grid.seen, id) }
}

/** Swaps the places of `a` and `b`; `a` joins at the end first when it is not in the order yet. */
export function swapInOrder(order: string[], a: string, b: string): string[] {
  const next = order.includes(a) ? [...order] : [...order, a]
  const i = next.indexOf(a)
  const j = next.indexOf(b)
  if (j === -1 || i === j) return order
  next[i] = b
  next[j] = a
  return next
}
