import { beforeEach, describe, expect, it } from 'vitest'
import { readSaved } from './storage'

describe('readSaved', () => {
  beforeEach(() => localStorage.clear())

  it('reads the taskmaster key', () => {
    localStorage.setItem('taskmaster.x', 'new')
    localStorage.setItem('workbus.x', 'old')
    expect(readSaved('taskmaster.x')).toBe('new')
  })

  it('falls back to the workbus key', () => {
    localStorage.setItem('workbus.x', 'old')
    expect(readSaved('taskmaster.x')).toBe('old')
    expect(readSaved('taskmaster.y')).toBeNull()
  })
})
