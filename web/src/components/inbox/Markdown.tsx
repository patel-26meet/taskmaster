import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'

/** `code` and **bold** inside a line. */
function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/).map((part, index) => {
    if (part.startsWith('`') && part.length > 1) return <code key={index} className="rounded-sm bg-muted px-1 font-mono text-xs">{part.slice(1, -1)}</code>
    if (part.startsWith('**') && part.length > 4) return <strong key={index}>{part.slice(2, -2)}</strong>
    return part
  })
}

/** Headings, lists, fenced code and paragraphs: all a plan uses. No HTML is ever taken from the text. */
export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  const lines = text.split('\n')
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line.startsWith('```')) {
      const code: string[] = []
      index += 1
      while (index < lines.length && !lines[index].startsWith('```')) code.push(lines[index++])
      index += 1
      blocks.push(<pre key={blocks.length} className="overflow-x-auto rounded-sm bg-background px-2 py-1.5 font-mono text-xs/relaxed">{code.join('\n')}</pre>)
    } else if (/^#{1,6}\s/.test(line)) {
      const level = Math.min(line.indexOf(' '), 6)
      blocks.push(<h3 key={blocks.length} className={level <= 2 ? 'text-sm font-semibold' : 'text-xs font-semibold'}>{inline(line.replace(/^#+\s+/, ''))}</h3>)
      index += 1
    } else if (/^\s*([-*]|\d+\.)\s/.test(line)) {
      const items: string[] = []
      const ordered = /^\s*\d+\./.test(line)
      while (index < lines.length && /^\s*([-*]|\d+\.)\s/.test(lines[index])) items.push(lines[index++].replace(/^\s*([-*]|\d+\.)\s+/, ''))
      const List = ordered ? 'ol' : 'ul'
      blocks.push(<List key={blocks.length} className={cn('space-y-0.5 pl-5', ordered ? 'list-decimal' : 'list-disc')}>{items.map((item, i) => <li key={i}>{inline(item)}</li>)}</List>)
    } else if (line.trim() === '') {
      index += 1
    } else {
      const paragraph: string[] = []
      while (index < lines.length && lines[index].trim() !== '' && !/^(```|#{1,6}\s|\s*([-*]|\d+\.)\s)/.test(lines[index])) paragraph.push(lines[index++])
      blocks.push(<p key={blocks.length}>{inline(paragraph.join(' '))}</p>)
    }
  }
  return <div className="space-y-2 text-sm text-secondary-foreground">{blocks}</div>
}
