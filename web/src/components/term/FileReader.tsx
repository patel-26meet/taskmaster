import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { fetchTerminalFile } from '../../api/client'

const REFETCH_MS = 10_000
const COPIED_MS = 1500

const parts: Components = {
  h1: (p) => <h1 className="mb-3 mt-6 border-b border-term-line pb-1 text-2xl font-bold text-term-green first:mt-0">{p.children}</h1>,
  h2: (p) => <h2 className="mb-2 mt-5 border-b border-term-line pb-1 text-xl font-bold text-term-green">{p.children}</h2>,
  h3: (p) => <h3 className="mb-2 mt-4 text-lg font-bold text-term-fg">{p.children}</h3>,
  h4: (p) => <h4 className="mb-1 mt-3 text-base font-bold text-term-fg2">{p.children}</h4>,
  h5: (p) => <h5 className="mb-1 mt-3 text-sm font-bold text-term-fg2">{p.children}</h5>,
  h6: (p) => <h6 className="mb-1 mt-3 text-sm font-bold text-term-dim">{p.children}</h6>,
  p: (p) => <p className="my-2 leading-relaxed">{p.children}</p>,
  ul: (p) => <ul className={`my-2 space-y-1 ${String(p.className).includes('contains-task-list') ? 'list-none pl-1' : 'list-disc pl-6'}`}>{p.children}</ul>,
  ol: (p) => <ol className="my-2 list-decimal space-y-1 pl-6">{p.children}</ol>,
  li: (p) => <li className="[&>ol]:my-1 [&>ul]:my-1">{p.children}</li>,
  input: (p) => <input type="checkbox" checked={p.checked} disabled readOnly className="mr-2 accent-term-green" />,
  a: (p) => <a href={p.href} target="_blank" rel="noreferrer" className="text-term-blue underline">{p.children}</a>,
  blockquote: (p) => <blockquote className="my-3 border-l-2 border-term-line-hi pl-3 text-term-fg2">{p.children}</blockquote>,
  hr: () => <hr className="my-5 border-term-line" />,
  strong: (p) => <strong className="font-bold text-term-fg">{p.children}</strong>,
  table: (p) => <div className="my-3 overflow-x-auto"><table className="border-collapse text-sm">{p.children}</table></div>,
  th: (p) => <th className="border border-term-line-hi bg-term-line px-2 py-1 text-left font-bold">{p.children}</th>,
  td: (p) => <td className="border border-term-line px-2 py-1 align-top">{p.children}</td>,
  pre: (p) => <pre className="my-3 overflow-x-auto border border-term-line bg-term-panel p-3 text-xs/relaxed [&_code]:bg-transparent [&_code]:p-0">{p.children}</pre>,
  code: (p) => <code className="bg-term-line px-1 text-[0.9em] text-term-amber">{p.children}</code>,
}

export function FileReader({ id, path, shown, onClose }: { id: string; path: string; shown: string; onClose: () => void }) {
  const [raw, setRaw] = useState(false)
  const [copied, setCopied] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const file = useQuery({ queryKey: ['terminal-file', id, path], queryFn: () => fetchTerminalFile(id, path), refetchInterval: REFETCH_MS, retry: false })

  useEffect(() => {
    box.current?.focus()
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), COPIED_MS)
    return () => clearTimeout(timer)
  }, [copied])

  async function copy() {
    try {
      await navigator.clipboard.writeText(path)
      setCopied(true)
    } catch {
      // nothing to copy into
    }
  }

  const gone = file.isError && (file.error as { status?: number }).status === 404
  const button = 'border border-term-line px-1.5 text-xs text-term-dim hover:text-term-fg'
  return (
    <div ref={box} tabIndex={-1} role="dialog" aria-label={shown} className="absolute inset-0 z-20 flex flex-col bg-term-bg outline-none">
      <div className="flex shrink-0 items-center gap-2 border-b border-term-line-hi bg-term-line px-2 py-1 text-xs">
        <span className="min-w-0 flex-1 truncate font-bold text-term-green" title={path}>{shown}</span>
        <button type="button" onClick={() => void copy()} className={button}>{copied ? 'copied' : 'copy path'}</button>
        <button type="button" aria-pressed={raw} onClick={() => setRaw(!raw)} className={button}>{raw ? 'rendered' : 'raw'}</button>
        <button type="button" aria-label="close file" onClick={onClose} className={button}>×</button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-sm">
        <div className="mx-auto max-w-[90ch]">
          {file.isLoading ? <p className="text-term-dim">loading…</p> : null}
          {gone ? <p className="text-term-amber">file is gone</p> : file.isError ? <p className="text-term-amber">{file.error.message}</p> : null}
          {file.data === undefined ? null : (
            <>
              {file.data.truncated ? <p className="mb-3 text-xs text-term-amber">truncated at 2 MB</p> : null}
              {raw ? <pre className="whitespace-pre-wrap break-words text-xs/relaxed">{file.data.text}</pre> : <Markdown remarkPlugins={[remarkGfm]} components={parts}>{file.data.text}</Markdown>}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
