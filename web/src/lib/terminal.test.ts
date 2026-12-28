import { describe, expect, it } from 'vitest'
import { session } from '../test/fixtures'
import { attachable, terminalHref } from './terminal'

const live = session({ sessionId: 's1', kind: 'background', alive: true, agentsId: 'ag1' })

describe('attachable', () => {
  it('is true for a live background session with an agents id', () => {
    expect(attachable(live)).toBe(true)
  })
  it.each([
    ['a VS Code session', session({ kind: 'interactive', agentsId: 'ag1' })],
    ['an ended one', session({ kind: 'background', alive: false, agentsId: 'ag1' })],
    ['one with no agents id', session({ kind: 'background', agentsId: null })],
    ['nothing', undefined],
  ])('is false for %s', (_name, s) => {
    expect(attachable(s)).toBe(false)
  })
})

describe('terminalHref', () => {
  it('links the session id, or the dispatch id when the item knows one', () => {
    expect(terminalHref(live)).toBe('/terminals/s1')
    expect(terminalHref(live, 'dsp1')).toBe('/terminals/dsp1')
  })
  it('is null when the session cannot be attached', () => {
    expect(terminalHref(session({ kind: 'interactive' }), 'dsp1')).toBeNull()
  })
})
