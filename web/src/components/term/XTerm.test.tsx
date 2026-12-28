import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { XTerm, type XTermState } from './XTerm'

const mocks = vi.hoisted(() => {
  const size = { cols: 80, rows: 24 }
  class FakeTerminal {
    static all: FakeTerminal[] = []
    cols = 0
    rows = 0
    written: string[] = []
    keyHandler: ((e: KeyboardEvent) => boolean) | null = null
    dataListener: ((d: string) => void) | null = null
    options: Record<string, unknown>
    focus = vi.fn()
    dispose = vi.fn()
    constructor(options: Record<string, unknown>) {
      this.options = options
      FakeTerminal.all.push(this)
    }
    loadAddon(addon: { activate?: (t: FakeTerminal) => void }) {
      addon.activate?.(this)
    }
    open() {}
    write(d: string) {
      this.written.push(d)
    }
    onData(cb: (d: string) => void) {
      this.dataListener = cb
    }
    attachCustomKeyEventHandler(cb: (e: KeyboardEvent) => boolean) {
      this.keyHandler = cb
    }
    paste(text: string) {
      this.dataListener?.(`\x1b[200~${text}\x1b[201~`)
    }
  }
  class FakeFit {
    term: FakeTerminal | null = null
    activate(t: FakeTerminal) {
      this.term = t
    }
    fit() {
      if (this.term) Object.assign(this.term, size)
    }
  }
  class FakeLinks {}
  class FakeWebSocket {
    static OPEN = 1
    static all: FakeWebSocket[] = []
    readyState = 0
    sent: unknown[] = []
    onopen: (() => void) | null = null
    onclose: (() => void) | null = null
    onmessage: ((e: { data: unknown }) => void) | null = null
    url: string
    constructor(url: string) {
      this.url = url
      FakeWebSocket.all.push(this)
    }
    send(d: string) {
      this.sent.push(JSON.parse(d))
    }
    close() {
      this.readyState = 3
      this.onclose?.()
    }
    open() {
      this.readyState = 1
      this.onopen?.()
    }
    serve(msg: unknown) {
      this.onmessage?.({ data: JSON.stringify(msg) })
    }
  }
  return { size, FakeTerminal, FakeFit, FakeLinks, FakeWebSocket }
})

vi.mock('@xterm/xterm', () => ({ Terminal: mocks.FakeTerminal }))
vi.mock('@xterm/xterm/css/xterm.css', () => ({}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: mocks.FakeFit }))
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: mocks.FakeLinks }))

const { FakeTerminal, FakeWebSocket } = mocks

function key(init: KeyboardEventInit) {
  return new KeyboardEvent('keydown', { cancelable: true, ...init })
}

function pasteEvent(data: { text?: string; file?: File }) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  const files = data.file ? [data.file] : []
  Object.assign(event, {
    clipboardData: { files, items: [], getData: (type: string) => (type === 'text/plain' ? (data.text ?? '') : '') },
  })
  return event
}

function mount(onState?: (s: XTermState) => void) {
  render(<XTerm id="d1" focused onState={onState} />)
  const ws = FakeWebSocket.all[0]!
  return { ws, term: FakeTerminal.all[0]!, box: screen.getByTestId('xterm-box') }
}

beforeEach(() => {
  FakeTerminal.all = []
  FakeWebSocket.all = []
  Object.assign(mocks.size, { cols: 80, rows: 24 })
  vi.stubGlobal('WebSocket', FakeWebSocket)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('XTerm', () => {
  it('connects to the terminal socket, fits and sends the size once live', () => {
    const states: XTermState[] = []
    const { ws, term } = mount((s) => states.push(s))
    expect(ws.url).toBe(`ws://${location.host}/api/terminals/d1/ws?cols=80&rows=24`)
    expect(term.options.macOptionIsMeta).toBe(true)
    act(() => ws.open())
    expect(ws.sent).toEqual([{ t: 'size', cols: 80, rows: 24 }])
    expect(states.at(-1)).toBe('live')
  })

  it('takes the theme from the root variables', () => {
    const vars = { bg: '#010203', fg: '#040506', dim: '#070809', green: '#0a0b0c', amber: '#0d0e0f', blue: '#101112', red: '#131415', line: '#161718', 'line-hi': '#191a1b' }
    for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(`--${name}`, value)
    try {
      const { term } = mount()
      expect(term.options.theme).toMatchObject({
        background: '#010203', foreground: '#040506', cursor: '#0a0b0c', selectionBackground: '#191a1b', black: '#161718',
        red: '#131415', green: '#0a0b0c', yellow: '#0d0e0f', blue: '#101112', brightBlack: '#070809',
      })
    } finally {
      for (const name of Object.keys(vars)) document.documentElement.style.removeProperty(`--${name}`)
    }
  })

  it('writes server data to the terminal', () => {
    const { ws, term } = mount()
    act(() => ws.open())
    act(() => ws.serve({ t: 'data', d: 'hello' }))
    expect(term.written).toEqual(['hello'])
  })

  it('a 200-line paste is one input message', () => {
    const { ws, box } = mount()
    act(() => ws.open())
    ws.sent.length = 0
    const text = Array.from({ length: 200 }, (_, i) => `line ${String(i)}`).join('\n')
    box.dispatchEvent(pasteEvent({ text }))
    expect(ws.sent).toHaveLength(1)
    const msg = ws.sent[0] as { t: string; d: string }
    expect(msg.t).toBe('in')
    expect(msg.d.startsWith('\x1b[200~')).toBe(true)
    expect(msg.d.endsWith('\x1b[201~')).toBe(true)
  })

  it('an image paste uploads then types the path', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ path: '/tmp/shot.png' }) })
    vi.stubGlobal('fetch', fetchMock)
    const { ws, box } = mount()
    act(() => ws.open())
    ws.sent.length = 0
    const file = new File(['png-bytes'], 'shot.png', { type: 'image/png' })
    await act(async () => {
      box.dispatchEvent(pasteEvent({ file }))
    })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/terminals/d1/image')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ 'content-type': 'image/png' })
    expect(init.body).toBe(file)
    expect(ws.sent).toEqual([{ t: 'in', d: '/tmp/shot.png' }])
  })

  it('a dropped image uploads too', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ path: '/tmp/d.jpg' }) })
    vi.stubGlobal('fetch', fetchMock)
    const { ws, box } = mount()
    act(() => ws.open())
    ws.sent.length = 0
    const file = new File(['x'], 'd.jpg', { type: 'image/jpeg' })
    await act(async () => {
      fireEvent.drop(box, { dataTransfer: { files: [file], items: [] } })
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(ws.sent).toEqual([{ t: 'in', d: '/tmp/d.jpg' }])
  })

  it('shows the reconnect bar when the socket is lost, and clears it when back', () => {
    vi.useFakeTimers()
    const { ws } = mount()
    act(() => ws.open())
    act(() => ws.close())
    expect(screen.getByRole('status').textContent).toBe('connection lost, reconnecting…')
    act(() => void vi.advanceTimersByTime(500))
    expect(FakeWebSocket.all).toHaveLength(2)
    expect(screen.getByRole('status').textContent).toBe('connection lost, reconnecting…')
    act(() => FakeWebSocket.all[1]!.open())
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('exit shows detached with a reattach button that reopens the socket', () => {
    const { ws } = mount()
    act(() => ws.open())
    act(() => ws.serve({ t: 'exit', code: 0 }))
    expect(screen.getByRole('status').textContent).toContain('detached')
    expect(ws.readyState).toBe(3)
    fireEvent.click(screen.getByRole('button', { name: 'reattach' }))
    expect(FakeWebSocket.all).toHaveLength(2)
    act(() => FakeWebSocket.all[1]!.open())
    expect(screen.queryByRole('button', { name: 'reattach' })).toBeNull()
  })

  it('switched shows the reason, then reconnects', () => {
    vi.useFakeTimers()
    const states: XTermState[] = []
    const { ws } = mount((s) => states.push(s))
    act(() => ws.open())
    act(() => ws.serve({ t: 'switched', reason: 'session moved to cursor' }))
    expect(screen.getByRole('status').textContent).toBe('session moved to cursor')
    expect(states.at(-1)).toBe('switched')
    expect(FakeWebSocket.all).toHaveLength(1)
    act(() => void vi.advanceTimersByTime(1500))
    expect(FakeWebSocket.all).toHaveLength(2)
    act(() => FakeWebSocket.all[1]!.open())
    expect(states.at(-1)).toBe('live')
  })

  it('an error shows its text and stays closed until reattach is clicked', () => {
    vi.useFakeTimers()
    const { ws } = mount()
    act(() => ws.open())
    act(() => ws.serve({ t: 'error', text: 'no such terminal' }))
    expect(screen.getByRole('status').textContent).toContain('no such terminal')
    act(() => void vi.advanceTimersByTime(10_000))
    expect(FakeWebSocket.all).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'reattach' }))
    expect(FakeWebSocket.all).toHaveLength(2)
  })

  it('a failed image upload while detached keeps the reattach button', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }))
    const { ws, box } = mount()
    act(() => ws.open())
    act(() => ws.serve({ t: 'exit', code: 0 }))
    await act(async () => {
      box.dispatchEvent(pasteEvent({ file: new File(['x'], 's.png', { type: 'image/png' }) }))
    })
    expect(screen.getByRole('status').textContent).toContain('image upload failed')
    expect(screen.getByRole('button', { name: 'reattach' })).toBeInTheDocument()
  })

  it('Esc, Shift+Tab, Ctrl+C and arrows reach the socket; Tab keeps focus in the terminal', () => {
    const { ws, term } = mount()
    act(() => ws.open())
    ws.sent.length = 0
    const typed: [KeyboardEventInit, string][] = [
      [{ key: 'Escape' }, '\x1b'],
      [{ key: 'Tab', shiftKey: true }, '\x1b[Z'],
      [{ key: 'c', ctrlKey: true }, '\x03'],
      [{ key: 'ArrowUp' }, '\x1b[A'],
    ]
    for (const [init, data] of typed) {
      const event = key(init)
      expect(term.keyHandler?.(event)).toBe(true)
      if (init.key === 'Tab') expect(event.defaultPrevented).toBe(true)
      term.dataListener?.(data)
    }
    expect(ws.sent).toEqual(typed.map(([, d]) => ({ t: 'in', d })))
  })

  it('Shift+Enter sends Esc then Enter once, and plain Enter is left to the terminal', () => {
    const { ws, term } = mount()
    act(() => ws.open())
    ws.sent.length = 0
    const down = key({ key: 'Enter', shiftKey: true })
    expect(term.keyHandler?.(down)).toBe(false)
    expect(down.defaultPrevented).toBe(true)
    expect(term.keyHandler?.(new KeyboardEvent('keyup', { key: 'Enter', shiftKey: true, cancelable: true }))).toBe(false)
    expect(ws.sent).toEqual([{ t: 'in', d: '\x1b\r' }])
    expect(term.keyHandler?.(key({ key: 'Enter' }))).toBe(true)
    expect(ws.sent).toHaveLength(1)
  })

  it('leaves Cmd+W, Cmd+T and Cmd+L to the browser', () => {
    const { term } = mount()
    for (const k of ['w', 't', 'l']) expect(term.keyHandler?.(key({ key: k, metaKey: true }))).toBe(false)
    expect(term.keyHandler?.(key({ key: 'w' }))).toBe(true)
  })

  it('fits again when focus flips and sends the size only when it changed', () => {
    const view = render(<XTerm id="d1" focused={false} />)
    const ws = FakeWebSocket.all[0]!
    act(() => ws.open())
    ws.sent.length = 0
    view.rerender(<XTerm id="d1" focused />)
    expect(ws.sent).toEqual([])
    Object.assign(mocks.size, { cols: 100, rows: 30 })
    view.rerender(<XTerm id="d1" focused={false} />)
    view.rerender(<XTerm id="d1" focused />)
    expect(ws.sent).toEqual([{ t: 'size', cols: 100, rows: 30 }])
    expect(FakeTerminal.all[0]!.focus).toHaveBeenCalled()
  })

  it('disposes the terminal and closes the socket on unmount', () => {
    const view = render(<XTerm id="d1" focused />)
    const ws = FakeWebSocket.all[0]!
    act(() => ws.open())
    view.unmount()
    expect(FakeTerminal.all[0]!.dispose).toHaveBeenCalled()
    expect(ws.readyState).toBe(3)
  })
})
