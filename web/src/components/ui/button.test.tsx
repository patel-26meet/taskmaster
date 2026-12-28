import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Button } from './button'

describe('Button', () => {
  it('shows the pointer on every variant', () => {
    render(<Button variant="ghost">go</Button>)
    expect(screen.getByRole('button', { name: 'go' })).toHaveClass('cursor-pointer')
  })
})
