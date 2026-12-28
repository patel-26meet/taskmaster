import { type PointerEvent as ReactPointerEvent, type ReactNode, useRef, useState } from 'react'
import { readSaved } from '../../lib/storage'

const KEY = 'taskmaster.terminals.split'
const GAP = 12
const MIN = 0.15

export type Split = { cols: number[]; rows: number[] }
type Drag = { col: number | null; row: number | null }

function even(n: number): number[] {
  return Array.from({ length: n }, () => 1 / n)
}

function valid(list: unknown, n: number): list is number[] {
  return Array.isArray(list) && list.length === n && list.every((f) => typeof f === 'number' && f >= MIN - 0.001) && Math.abs(list.reduce((a: number, b: number) => a + b, 0) - 1) < 0.01
}

function readSplit(cols: number, rows: number): Split {
  try {
    const saved = (JSON.parse(readSaved(KEY) ?? '{}') as Record<string, Partial<Split>>)[`${cols}x${rows}`]
    if (saved !== undefined && valid(saved.cols, cols) && valid(saved.rows, rows)) return { cols: saved.cols, rows: saved.rows }
  } catch {
    // a broken saved value falls back to equal tiles
  }
  return { cols: even(cols), rows: even(rows) }
}

function writeSplit(split: Split): void {
  try {
    const all = JSON.parse(readSaved(KEY) ?? '{}') as Record<string, Split>
    localStorage.setItem(KEY, JSON.stringify({ ...all, [`${split.cols.length}x${split.rows.length}`]: split }))
  } catch {
    // the sizes just are not remembered
  }
}

/** Moves the line after track `i` to `at` (0..1 of the whole), keeping every track at least MIN wide. */
export function moveLine(list: number[], i: number, at: number): number[] {
  const before = list.slice(0, i).reduce((a, b) => a + b, 0)
  const pair = list[i]! + list[i + 1]!
  const first = Math.min(pair - MIN, Math.max(MIN, at - before))
  return list.map((f, n) => (n === i ? first : n === i + 1 ? pair - first : f))
}

function tracks(list: number[]): string {
  return list.map((f) => `minmax(0, ${f}fr)`).join(' ')
}

function lineAt(list: number[], i: number): string {
  const sum = list.slice(0, i + 1).reduce((a, b) => a + b, 0)
  return `calc(${sum} * (100% - ${(list.length - 1) * GAP}px) + ${i * GAP}px)`
}

/** A grid of tiles whose dividing lines can be dragged: a line moves two tiles, a crossing moves four. Double click a line for equal tiles. */
export function SplitGrid({ cols, children }: { cols: number; children: ReactNode[] }) {
  const rows = Math.max(1, Math.ceil(children.length / cols))
  const shape = `${cols}x${rows}`
  const [state, setState] = useState<{ shape: string; split: Split }>(() => ({ shape, split: readSplit(cols, rows) }))
  const split = state.shape === shape ? state.split : readSplit(cols, rows)
  const [preview, setPreview] = useState<Split | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const moved = useRef(false)
  const shown = preview ?? split

  function at(e: ReactPointerEvent, drag: Drag): Split {
    const rect = box.current!.getBoundingClientRect()
    const frac = (pos: number, size: number, n: number, i: number) => (pos - i * GAP - GAP / 2) / Math.max(1, size - (n - 1) * GAP)
    return {
      cols: drag.col === null ? split.cols : moveLine(split.cols, drag.col, frac(e.clientX - rect.left, rect.width, cols, drag.col)),
      rows: drag.row === null ? split.rows : moveLine(split.rows, drag.row, frac(e.clientY - rect.top, rect.height, rows, drag.row)),
    }
  }

  function save(next: Split) {
    setPreview(null)
    setState({ shape, split: next })
    writeSplit(next)
  }

  // The tiles move only on release, so each session hears one new size per drag, not one per pixel.
  function handle(drag: Drag, label: string, className: string, style: React.CSSProperties) {
    return (
      <div
        key={label}
        role="separator"
        aria-label={label}
        className={`absolute z-10 touch-none ${className}`}
        style={style}
        onPointerDown={(e) => {
          e.preventDefault()
          e.currentTarget.setPointerCapture?.(e.pointerId)
          moved.current = false
          setPreview(split)
        }}
        onPointerMove={(e) => {
          if (preview === null) return
          moved.current = true
          setPreview(at(e, drag))
        }}
        onPointerUp={(e) => (preview === null ? undefined : moved.current ? save(at(e, drag)) : setPreview(null))}
        onPointerCancel={() => setPreview(null)}
        onDoubleClick={() => save({ cols: drag.col === null ? split.cols : even(cols), rows: drag.row === null ? split.rows : even(rows) })}
      />
    )
  }

  const bar = 'bg-transparent hover:bg-term-line-hi'
  const colLines = Array.from({ length: cols - 1 }, (_, i) => i)
  const rowLines = Array.from({ length: rows - 1 }, (_, i) => i)
  return (
    <div ref={box} className="relative h-full min-h-0">
      <div className="grid h-full min-h-0" style={{ gap: GAP, gridTemplateColumns: tracks(split.cols), gridTemplateRows: tracks(split.rows) }}>
        {children}
      </div>
      {colLines.map((i) => handle({ col: i, row: null }, `resize columns ${i + 1} and ${i + 2}`, `inset-y-0 cursor-col-resize ${bar}`, { left: lineAt(shown.cols, i), width: GAP }))}
      {rowLines.map((i) => handle({ col: null, row: i }, `resize rows ${i + 1} and ${i + 2}`, `inset-x-0 cursor-row-resize ${bar}`, { top: lineAt(shown.rows, i), height: GAP }))}
      {colLines.flatMap((c) => rowLines.map((r) => handle({ col: c, row: r }, `resize around crossing ${c + 1}, ${r + 1}`, 'z-20 cursor-move bg-term-line-hi hover:bg-term-green', { left: lineAt(shown.cols, c), top: lineAt(shown.rows, r), width: GAP, height: GAP })))}
      {preview === null ? null : (
        <>
          {colLines.map((i) => <div key={`c${i}`} className="pointer-events-none absolute inset-y-0 z-10 bg-term-green/60" style={{ left: lineAt(preview.cols, i), width: GAP }} />)}
          {rowLines.map((i) => <div key={`r${i}`} className="pointer-events-none absolute inset-x-0 z-10 bg-term-green/60" style={{ top: lineAt(preview.rows, i), height: GAP }} />)}
        </>
      )}
    </div>
  )
}
