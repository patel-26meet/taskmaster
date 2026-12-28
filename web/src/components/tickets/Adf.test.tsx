import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Adf } from './Adf'

const text = (value: string, marks?: unknown[]) => ({ type: 'text', text: value, ...(marks === undefined ? {} : { marks }) })
const item = (...inner: unknown[]) => ({ type: 'listItem', content: [{ type: 'paragraph', content: inner }] })

const doc = { type: 'doc', content: [
  { type: 'heading', attrs: { level: 2 }, content: [text('Goal')] },
  { type: 'paragraph', content: [text('Read '), text('the spec', [{ type: 'link', attrs: { href: 'https://example.test/spec' } }]), { type: 'hardBreak' }, text('then run '), text('npm test', [{ type: 'code' }])] },
  { type: 'bulletList', content: [item(text('first')), item(text('second'))] },
  { type: 'orderedList', content: [item(text('one'))] },
  { type: 'codeBlock', content: [text('const a = 1')] },
  { type: 'panel', content: [{ type: 'paragraph', content: [text('unknown falls back')] }] },
] }

describe('Adf', () => {
  it('renders lists, https links, inline code, code blocks and breaks', () => {
    const { container } = render(<Adf doc={doc} />)
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['first', 'second', 'one'])
    expect(screen.getByRole('link', { name: 'the spec' })).toHaveAttribute('href', 'https://example.test/spec')
    expect(screen.getByText('npm test').tagName).toBe('CODE')
    expect(container.querySelector('pre')).toHaveTextContent('const a = 1')
    expect(container.querySelector('br')).not.toBeNull()
    expect(screen.getByText('unknown falls back')).toBeInTheDocument()
  })

  it('keeps a non-https link as plain text', () => {
    const bad = { type: 'doc', content: [{ type: 'paragraph', content: [text('click', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }])] }] }
    render(<Adf doc={bad} />)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('click')).toBeInTheDocument()
  })

  it('renders smart links, mentions and emoji from their attrs', () => {
    const inlineDoc = { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'inlineCard', attrs: { url: 'https://x.test/a' } }, text(' '), { type: 'inlineCard', attrs: { url: 'http://plain.test' } }, text(' '),
      { type: 'mention', attrs: { id: 'u1', text: '@Ana' } }, text(' '), { type: 'mention', attrs: { id: 'u2' } }, text(' '), { type: 'emoji', attrs: { shortName: ':tada:', text: '🎉' } },
    ] }] }
    const { container } = render(<Adf doc={inlineDoc} />)
    expect(screen.getByRole('link', { name: 'https://x.test/a' })).toHaveAttribute('href', 'https://x.test/a')
    expect(screen.getAllByRole('link')).toHaveLength(1)
    expect(container).toHaveTextContent('http://plain.test @Ana @u2 🎉')
  })

  it('renders unknown blocks as separate blocks with their paragraphs apart', () => {
    const blocks = { type: 'doc', content: [
      { type: 'panel', content: [{ type: 'paragraph', content: [text('one')] }, { type: 'paragraph', content: [text('two')] }] },
      { type: 'blockquote', content: [{ type: 'paragraph', content: [text('quoted')] }] },
    ] }
    const { container } = render(<Adf doc={blocks} />)
    const panel = screen.getByText('one').closest('p')!.parentElement as HTMLElement
    expect(screen.getByText('one').closest('p')).not.toBeNull()
    expect(screen.getByText('two').closest('p')).not.toBe(screen.getByText('one').closest('p'))
    expect(panel.contains(screen.getByText('quoted'))).toBe(false)
    expect(panel.tagName).toBe('DIV')
    expect(container.querySelectorAll('div > div > div')).toHaveLength(2)
  })
})
