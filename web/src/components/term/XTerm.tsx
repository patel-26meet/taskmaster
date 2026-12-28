import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { useEffect, useRef, useState } from 'react'
import { TermSocket, type TermServerMsg } from '../../lib/termSocket'

export type XTermState = 'connecting' | 'live' | 'lost' | 'detached' | 'switched'

const SWITCH_PAUSE_MS = 1500
const BROWSER_KEYS = new Set(['w', 't', 'l'])
const NEWLINE = '\x1b\r'

function rootColor(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim()
  return value === '' ? fallback : value
}

function termTheme(): ITheme {
  const bg = rootColor('bg', '#000000')
  const fg = rootColor('fg', '#ffffff')
  const dim = rootColor('dim', '#808080')
  const green = rootColor('green', '#00ff00')
  const amber = rootColor('amber', '#ffb000')
  const blue = rootColor('blue', '#0080ff')
  const red = rootColor('red', '#ff0000')
  return {
    background: bg, foreground: fg, cursor: green, cursorAccent: bg, selectionBackground: rootColor('line-hi', '#404040'),
    black: rootColor('line', '#202020'), red, green, yellow: amber, blue, magenta: blue, cyan: green, white: fg,
    brightBlack: dim, brightRed: red, brightGreen: green, brightYellow: amber, brightBlue: blue, brightMagenta: blue, brightCyan: green, brightWhite: fg,
  }
}

function socketUrl(id: string, cols: number, rows: number): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${location.host}/api/terminals/${encodeURIComponent(id)}/ws?cols=${cols}&rows=${rows}`
}

function firstImage(files: FileList | null | undefined, items?: DataTransferItemList): File | null {
  for (const file of Array.from(files ?? [])) if (file.type.startsWith('image/')) return file
  for (const item of Array.from(items ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) return item.getAsFile()
  }
  return null
}

export function XTerm({ id, focused, onState }: { id: string; focused: boolean; onState?: (s: XTermState) => void }) {
  const box = useRef<HTMLDivElement>(null)
  const refit = useRef<() => void>(() => {})
  const reopen = useRef<() => void>(() => {})
  const focusedRef = useRef(focused)
  const onStateRef = useRef(onState)
  const [state, setState] = useState<XTermState>('connecting')
  const [text, setText] = useState<string | null>(null)

  useEffect(() => {
    focusedRef.current = focused
    onStateRef.current = onState
  })

  useEffect(() => {
    onStateRef.current?.(state)
  }, [state])

  useEffect(() => {
    const host = box.current
    if (host === null) return
    const term = new Terminal({
      fontFamily: '"JetBrains Mono Variable", ui-monospace, monospace', fontSize: 13, cursorBlink: true, macOptionIsMeta: true, theme: termTheme(),
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon())
    term.open(host)

    const socket = new TermSocket(() => socketUrl(id, term.cols, term.rows))
    let sent = { cols: 0, rows: 0 }
    let switchTimer: ReturnType<typeof setTimeout> | undefined

    const sendSize = () => {
      if (term.cols === sent.cols && term.rows === sent.rows) return
      sent = { cols: term.cols, rows: term.rows }
      socket.send({ t: 'size', cols: term.cols, rows: term.rows })
    }
    const doFit = () => {
      fit.fit()
      sendSize()
    }
    refit.current = () => {
      doFit()
      if (focusedRef.current) term.focus()
    }
    reopen.current = () => {
      setText(null)
      socket.open()
    }

    term.attachCustomKeyEventHandler((e) => {
      if (e.metaKey && BROWSER_KEYS.has(e.key.toLowerCase())) return false
      // A terminal sends the same byte for Enter and Shift+Enter; Esc then Enter is what the agents read as a new line.
      if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (e.type === 'keydown') socket.send({ t: 'in', d: NEWLINE })
        e.preventDefault()
        return false
      }
      if (e.key === 'Tab') e.preventDefault()
      return true
    })
    term.onData((d) => socket.send({ t: 'in', d }))

    socket.onState((s) => {
      setState(s)
      if (s === 'live') {
        setText(null)
        sent = { cols: 0, rows: 0 }
        sendSize()
      }
    })
    socket.onMessage((msg: TermServerMsg) => {
      if (msg.t === 'data') term.write(msg.d)
      else if (msg.t === 'exit') {
        socket.close()
        setState('detached')
      } else if (msg.t === 'switched') {
        socket.close()
        setState('switched')
        setText(msg.reason)
        switchTimer = setTimeout(() => {
          setText(null)
          socket.open()
        }, SWITCH_PAUSE_MS)
      } else {
        socket.close()
        setState('detached')
        setText(msg.text)
      }
    })

    const uploadImage = (file: File) => {
      fetch(`/api/terminals/${encodeURIComponent(id)}/image`, { method: 'POST', headers: { 'content-type': file.type }, body: file })
        .then((res) => (res.ok ? (res.json() as Promise<{ path: string }>) : Promise.reject(new Error(String(res.status)))))
        .then(({ path }) => socket.send({ t: 'in', d: path }))
        .catch(() => setText('image upload failed'))
    }
    const onPaste = (e: ClipboardEvent) => {
      const image = firstImage(e.clipboardData?.files, e.clipboardData?.items)
      const pasted = e.clipboardData?.getData('text/plain') ?? ''
      if (image === null && pasted === '') return
      e.preventDefault()
      e.stopPropagation()
      if (image !== null) uploadImage(image)
      else term.paste(pasted)
    }
    const onDrop = (e: DragEvent) => {
      e.preventDefault()
      const image = firstImage(e.dataTransfer?.files, e.dataTransfer?.items)
      if (image !== null) uploadImage(image)
    }
    const onDragOver = (e: DragEvent) => e.preventDefault()
    host.addEventListener('paste', onPaste, true)
    host.addEventListener('drop', onDrop)
    host.addEventListener('dragover', onDragOver)

    const observer = new ResizeObserver(doFit)
    observer.observe(host)
    doFit()
    if (focusedRef.current) term.focus()
    socket.open()

    return () => {
      clearTimeout(switchTimer)
      observer.disconnect()
      host.removeEventListener('paste', onPaste, true)
      host.removeEventListener('drop', onDrop)
      host.removeEventListener('dragover', onDragOver)
      socket.close()
      term.dispose()
      refit.current = () => {}
      reopen.current = () => {}
    }
  }, [id])

  useEffect(() => {
    refit.current()
  }, [focused])

  const barClass = 'absolute inset-x-0 top-0 z-10 flex items-center gap-3 border-b border-term-line bg-term-panel px-3 py-1 text-xs'
  return (
    <div className="relative h-full w-full bg-term-bg">
      <div ref={box} data-testid="xterm-box" className="h-full w-full" />
      {state === 'lost' && (
        <div role="status" className={`${barClass} text-term-amber`}>connection lost, reconnecting…</div>
      )}
      {state === 'switched' && (
        <div role="status" className={`${barClass} text-term-blue`}>{text}</div>
      )}
      {state === 'detached' && (
        <div role="status" className={`${barClass} text-term-dim`}>
          <span className={text === null ? '' : 'text-term-red'}>{text ?? 'detached'}</span>
          <button type="button" onClick={() => reopen.current()} className="border border-term-line px-2 text-term-green hover:border-term-green">
            reattach
          </button>
        </div>
      )}
      {state === 'live' && text !== null && (
        <div role="status" className={`${barClass} text-term-red`}>{text}</div>
      )}
    </div>
  )
}
