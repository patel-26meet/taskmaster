import { describe, expect, it } from 'vitest'
import { repoLabel } from './group'

describe('repoLabel', () => {
  it('calls the workspace root by that name', () => {
    expect(repoLabel('.')).toBe('workspace root')
  })

  it('shows any other repo as it is', () => {
    expect(repoLabel('Backend/storefront-server')).toBe('Backend/storefront-server')
    expect(repoLabel('/Users/meet/elsewhere')).toBe('/Users/meet/elsewhere')
  })
})
