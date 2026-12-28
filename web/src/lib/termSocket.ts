import type { TermClientMsg } from '@taskmaster/shared'

export type TermServerMsg =
  | { t: 'data'; d: string }
  | { t: 'exit'; code: number }
  | { t: 'switched'; reason: string }
  | { t: 'error'; text: string }

export type SocketState = 'connecting' | 'live' | 'lost'

const FIRST_DELAY_MS = 500
const MAX_DELAY_MS = 5000

export class TermSocket {
  private ws: WebSocket | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private delay = FIRST_DELAY_MS
  private closed = false
  private readonly messageListeners = new Set<(msg: TermServerMsg) => void>()
  private readonly stateListeners = new Set<(state: SocketState) => void>()

  private readonly url: string | (() => string)
  private readonly WebSocketCtor: typeof WebSocket

  constructor(url: string | (() => string), WebSocketCtor: typeof WebSocket = WebSocket) {
    this.url = url
    this.WebSocketCtor = WebSocketCtor
  }

  onMessage(cb: (msg: TermServerMsg) => void): () => void {
    this.messageListeners.add(cb)
    return () => this.messageListeners.delete(cb)
  }

  onState(cb: (state: SocketState) => void): () => void {
    this.stateListeners.add(cb)
    return () => this.stateListeners.delete(cb)
  }

  open(): void {
    this.closed = false
    this.connect(true)
  }

  send(msg: TermClientMsg): void {
    if (this.ws?.readyState === this.WebSocketCtor.OPEN) this.ws.send(JSON.stringify(msg))
  }

  close(): void {
    this.closed = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    const ws = this.ws
    this.ws = null
    ws?.close()
  }

  private emitState(state: SocketState): void {
    for (const cb of this.stateListeners) cb(state)
  }

  private connect(announce: boolean): void {
    if (this.ws !== null) return
    if (announce) this.emitState('connecting')
    const ws = new this.WebSocketCtor(typeof this.url === 'string' ? this.url : this.url())
    this.ws = ws
    ws.onopen = () => {
      this.delay = FIRST_DELAY_MS
      this.emitState('live')
    }
    ws.onmessage = (event: MessageEvent) => {
      const msg = parse(event.data)
      if (msg !== null) for (const cb of this.messageListeners) cb(msg)
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      if (this.closed) return
      this.emitState('lost')
      const wait = this.delay
      this.delay = Math.min(this.delay * 2, MAX_DELAY_MS)
      this.timer = setTimeout(() => {
        this.timer = null
        this.connect(false)
      }, wait)
    }
  }
}

function parse(data: unknown): TermServerMsg | null {
  if (typeof data !== 'string') return null
  try {
    const msg: unknown = JSON.parse(data)
    return typeof msg === 'object' && msg !== null && 't' in msg ? (msg as TermServerMsg) : null
  } catch {
    return null
  }
}
