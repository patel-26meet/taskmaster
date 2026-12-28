import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Alert } from '../Alert'
import { Bracket } from './Bracket'
import { KeyHints } from './KeyHints'
import { Prompt } from './Prompt'
import { Spinner } from './Spinner'

describe('Alert', () => {
  it('shows the ! prefix inside a red border', () => {
    render(<Alert>could not load</Alert>)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe('! could not load')
    expect(alert.className).toContain('border-term-red')
  })
})

describe('Prompt', () => {
  it('reads as a shell prompt with the command', () => {
    render(<Prompt command="board" />)
    expect(screen.getByTestId('prompt').textContent).toBe('~/taskmaster $ board')
  })

  it('wraps a long command instead of widening the page', () => {
    render(<Prompt command={`session ${'x'.repeat(120)}`} />)
    expect(screen.getByTestId('prompt')).toHaveClass('min-w-0', 'break-words')
  })

  it('has a blinking cursor that stops under reduced motion', () => {
    render(<Prompt command="board" />)
    const cursor = screen.getByTestId('prompt-cursor')
    expect(cursor.className).toContain('animate-term-blink')
    expect(cursor.className).toContain('motion-reduce:animate-none')
    expect(cursor.getAttribute('aria-hidden')).toBe('true')
  })
})

describe('Spinner', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('hides the frames and keeps the label for screen readers', () => {
    render(<Spinner label="loading sessions" />)
    expect(screen.getByTestId('spinner-frame').getAttribute('aria-hidden')).toBe('true')
    expect(screen.getByText('loading sessions').className).toContain('sr-only')
  })

  it('starts on the first braille frame in blue', () => {
    render(<Spinner />)
    const frame = screen.getByTestId('spinner-frame')
    expect(frame.textContent).toBe('⠋')
    expect(frame.className).toContain('text-term-blue')
  })

  it('keeps the first frame under reduced motion', () => {
    vi.useFakeTimers()
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    render(<Spinner />)
    act(() => void vi.advanceTimersByTime(1_000))
    expect(screen.getByTestId('spinner-frame').textContent).toBe('⠋')
  })
})

describe('Bracket', () => {
  it('renders [count label] with the tone colour', () => {
    render(<Bracket count={2} label="needs you" tone="amber" />)
    expect(screen.getByText('[2 needs you]').className).toContain('text-term-amber')
  })

  it('leaves the count out when there is none', () => {
    render(<Bracket label="live" tone="dim" />)
    expect(screen.getByText('[live]').className).toContain('text-term-dim')
  })
})

describe('KeyHints', () => {
  it('renders each key in a kbd with its label', () => {
    const { container } = render(<KeyHints keys={[{ key: 'j', label: 'next' }, { key: 'k', label: 'previous' }]} />)
    expect([...container.querySelectorAll('kbd')].map((k) => k.textContent)).toEqual(['j', 'k'])
    expect(container.textContent).toContain('next')
    expect(container.textContent).toContain('previous')
  })
})
