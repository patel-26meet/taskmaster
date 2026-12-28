import { afterEach, describe, expect, it, vi } from 'vitest'
import { TermSocket, type SocketState } from './termSocket'

class FakeWebSocket {
  static OPEN = 1
  static instances: FakeWebSocket[] = []
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  url: string
  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }
  send(d: string) {
    this.sent.push(d)
  }
  close() {
    this.readyState = 3
    this.onclose?.()
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
}

const Ctor = FakeWebSocket as unknown as typeof WebSocket

afterEach(() => {
  FakeWebSocket.instances = []
  vi.useRealTimers()
})

describe('TermSocket', () => {
  it('reconnects after close with backoff', async () => {
    vi.useFakeTimers()
    const sock = new TermSocket('ws://x/t', Ctor)
    const states: SocketState[] = []
    sock.onState((s) => states.push(s))
    sock.open()
    const seen: number[] = []
    for (const delay of [500, 1000, 2000, 4000, 5000, 5000]) {
      FakeWebSocket.instances.at(-1)!.close()
      const before = FakeWebSocket.instances.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(FakeWebSocket.instances).toHaveLength(before)
      await vi.advanceTimersByTimeAsync(1)
      expect(FakeWebSocket.instances).toHaveLength(before + 1)
      seen.push(delay)
    }
    expect(seen).toEqual([500, 1000, 2000, 4000, 5000, 5000])
    expect(states.filter((s) => s === 'connecting')).toHaveLength(1)
    expect(states.at(-1)).toBe('lost')
  })

  it('goes back to 500 ms after a socket opens', async () => {
    vi.useFakeTimers()
    const sock = new TermSocket('ws://x/t', Ctor)
    sock.open()
    FakeWebSocket.instances[0]!.close()
    await vi.advanceTimersByTimeAsync(500)
    FakeWebSocket.instances[1]!.close()
    await vi.advanceTimersByTimeAsync(1000)
    FakeWebSocket.instances[2]!.open()
    FakeWebSocket.instances[2]!.close()
    await vi.advanceTimersByTimeAsync(500)
    expect(FakeWebSocket.instances).toHaveLength(4)
  })

  it('never reconnects after a deliberate close', async () => {
    vi.useFakeTimers()
    const sock = new TermSocket('ws://x/t', Ctor)
    sock.open()
    FakeWebSocket.instances[0]!.open()
    sock.close()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('sends json when live, passes parsed messages on and drops junk', () => {
    const sock = new TermSocket('ws://x/t', Ctor)
    const got: unknown[] = []
    sock.onMessage((m) => got.push(m))
    sock.open()
    const ws = FakeWebSocket.instances[0]!
    sock.send({ t: 'in', d: 'lost' })
    ws.open()
    sock.send({ t: 'in', d: 'a' })
    ws.onmessage?.({ data: JSON.stringify({ t: 'data', d: 'hi' }) })
    ws.onmessage?.({ data: 'not json' })
    expect(ws.sent).toEqual([JSON.stringify({ t: 'in', d: 'a' })])
    expect(got).toEqual([{ t: 'data', d: 'hi' }])
  })
})
