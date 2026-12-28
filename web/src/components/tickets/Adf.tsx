import type { ReactNode } from 'react'

type Node = { type?: unknown; text?: unknown; attrs?: unknown; marks?: unknown; content?: unknown }

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

const attr = (node: Node, name: string): string => (isNode(node.attrs) ? str((node.attrs as Record<string, unknown>)[name]) : '')

const isHttps = (value: string): boolean => {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

function inline(node: Node, key: number): ReactNode {
  let out: ReactNode = str(node.text)
  for (const mark of list(node.marks).filter(isNode)) {
    if (mark.type === 'code') out = <code className="bg-term-panel px-1 text-term-fg">{out}</code>
    else if (mark.type === 'strong') out = <strong>{out}</strong>
    else if (mark.type === 'em') out = <em>{out}</em>
    else if (mark.type === 'link') {
      const href = attr(mark, 'href')
      if (isHttps(href)) out = <a href={href} target="_blank" rel="noreferrer" className="text-term-blue hover:underline">{out}</a>
    }
  }
  return <span key={key}>{out}</span>
}

function children(node: Node): ReactNode[] {
  return list(node.content).map((child, index) => block(child, index))
}

/** Plain text of whatever an unknown node holds, so nothing in a description is dropped silently. */
const textOf = (node: unknown): string => (isNode(node) ? str(node.text) + list(node.content).map(textOf).join('') : '')

function block(raw: unknown, key: number): ReactNode {
  if (!isNode(raw)) return null
  switch (raw.type) {
    case 'text': return inline(raw, key)
    case 'inlineCard': {
      const url = attr(raw, 'url')
      return <span key={key}>{isHttps(url) ? <a href={url} target="_blank" rel="noreferrer" className="break-all text-term-blue hover:underline">{url}</a> : url}</span>
    }
    case 'mention': return <span key={key}>{attr(raw, 'text') || (attr(raw, 'id') === '' ? '' : `@${attr(raw, 'id')}`)}</span>
    case 'emoji': return <span key={key}>{attr(raw, 'text') || attr(raw, 'shortName')}</span>
    case 'hardBreak': return <br key={key} />
    case 'paragraph': return <p key={key} className="my-1">{children(raw)}</p>
    case 'heading': return <p key={key} className="mt-2 font-bold text-term-fg">{children(raw)}</p>
    case 'bulletList': return <ul key={key} className="my-1 list-disc pl-5">{children(raw)}</ul>
    case 'orderedList': return <ol key={key} className="my-1 list-decimal pl-5">{children(raw)}</ol>
    case 'listItem': return <li key={key}>{children(raw)}</li>
    case 'codeBlock': return <pre key={key} className="my-1 overflow-x-auto bg-term-panel px-2 py-1 text-xs text-term-fg"><code>{textOf(raw)}</code></pre>
    default: return list(raw.content).length === 0 ? <span key={key}>{textOf(raw)}</span> : <div key={key} className={raw.type === 'blockquote' ? 'my-1 border-l-2 border-term-line pl-2' : 'my-1'}>{children(raw)}</div>
  }
}

/** A Jira description (Atlassian document format) as React nodes: only known nodes get markup, links only when https. */
export function Adf({ doc }: { doc: unknown }) {
  return <div className="min-w-0 text-sm break-words text-term-fg2">{isNode(doc) ? children(doc) : null}</div>
}
