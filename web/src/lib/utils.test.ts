import { describe, expect, it } from 'vitest'
import { cn } from './utils'

describe('cn', () => {
  it('keeps the font sizes of the theme next to a text colour', () => {
    expect(cn('text-body', 'text-foreground')).toBe('text-body text-foreground')
    expect(cn('text-2xs', 'text-muted-foreground')).toBe('text-2xs text-muted-foreground')
  })

  it('resolves a font size of the theme against another font size: the last one wins', () => {
    expect(cn('text-xs', 'text-body')).toBe('text-body')
    expect(cn('text-body', 'text-sm')).toBe('text-sm')
  })

  it('joins conditional classes and resolves their conflicts as tailwind-merge does', () => {
    expect(cn('px-2 py-1', false, null, { 'bg-muted': true, hidden: false }, 'px-3')).toBe('py-1 bg-muted px-3')
  })
})
