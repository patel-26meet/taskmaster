import { describe, expect, it } from 'vitest'
import { STATE_STYLE, wording } from './stateStyle'

describe('STATE_STYLE', () => {
  it('colours waiting amber and working blue', () => {
    expect(STATE_STYLE.waiting).toContain('text-term-amber')
    expect(STATE_STYLE.working).toContain('text-term-blue')
  })

  it('draws stale dim with a dashed border', () => {
    expect(STATE_STYLE.stale).toContain('border-dashed')
    expect(STATE_STYLE.stale).toContain('text-term-dim')
  })

  it('keeps idle at the second text level and ended dim', () => {
    expect(STATE_STYLE.idle).toContain('text-term-fg2')
    expect(STATE_STYLE.done).toContain('text-term-dim')
  })
})

describe('wording', () => {
  it('says what a waiting session wants only for a reply', () => {
    expect(wording('waiting', 'reply')).toBe('Awaiting your reply')
    expect(wording('waiting', null)).toBe('waiting')
    expect(wording('idle', 'reply')).toBe('idle')
  })
})
