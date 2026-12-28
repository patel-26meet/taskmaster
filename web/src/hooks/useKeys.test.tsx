import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useKeys } from './useKeys'

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('useKeys', () => {
  it('fires a bound key pressed on the body, and prevents its default', () => {
    const j = vi.fn()
    renderHook(() => useKeys({ j }))
    const event = press(document.body, 'j')
    expect(j).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
  })

  it('does not fire in an input, a textarea, a select or a contenteditable', () => {
    const j = vi.fn()
    renderHook(() => useKeys({ j }))
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    const inner = document.createElement('span')
    editable.append(inner)
    const fields = [document.createElement('input'), document.createElement('textarea'), document.createElement('select')]
    document.body.append(...fields, editable)
    for (const el of [...fields, editable, inner]) press(el, 'j')
    expect(j).not.toHaveBeenCalled()
  })

  it('still fires inside an element marked contenteditable="false"', () => {
    const j = vi.fn()
    renderHook(() => useKeys({ j }))
    const el = document.createElement('div')
    el.setAttribute('contenteditable', 'false')
    document.body.append(el)
    press(el, 'j')
    expect(j).toHaveBeenCalledTimes(1)
  })

  it('does not fire with Meta, Ctrl or Alt held', () => {
    const j = vi.fn()
    renderHook(() => useKeys({ j }))
    press(document.body, 'j', { metaKey: true })
    press(document.body, 'j', { ctrlKey: true })
    press(document.body, 'j', { altKey: true })
    expect(j).not.toHaveBeenCalled()
  })

  it('fires Escape in an input', () => {
    const escape = vi.fn()
    renderHook(() => useKeys({ Escape: escape }))
    const input = document.createElement('input')
    document.body.append(input)
    press(input, 'Escape')
    expect(escape).toHaveBeenCalledTimes(1)
  })

  it('leaves Enter to a focused button, link or role=button, but still fires it on the body', () => {
    const enter = vi.fn()
    renderHook(() => useKeys({ Enter: enter }))
    const button = document.createElement('button')
    const label = document.createElement('span')
    button.append(label)
    const link = document.createElement('a')
    link.setAttribute('href', '/x')
    const role = document.createElement('div')
    role.setAttribute('role', 'button')
    document.body.append(button, link, role)
    for (const el of [button, label, link, role]) {
      expect(press(el, 'Enter').defaultPrevented).toBe(false)
    }
    expect(enter).not.toHaveBeenCalled()
    press(document.body, 'Enter')
    expect(enter).toHaveBeenCalledTimes(1)
  })

  it('does not prevent an unbound key', () => {
    renderHook(() => useKeys({ j: vi.fn() }))
    const event = press(document.body, 'x')
    expect(event.defaultPrevented).toBe(false)
  })

  it('binds nothing when enabled is false', () => {
    const j = vi.fn()
    renderHook(() => useKeys({ j }, false))
    const event = press(document.body, 'j')
    expect(j).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('lets j and k repeat but no other key', () => {
    const j = vi.fn()
    const y = vi.fn()
    renderHook(() => useKeys({ j, y }))
    press(document.body, 'j', { repeat: true })
    press(document.body, 'y', { repeat: true })
    expect(j).toHaveBeenCalledTimes(1)
    expect(y).not.toHaveBeenCalled()
  })

  it('calls the latest bindings and stops listening on unmount', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender, unmount } = renderHook(({ fn }) => useKeys({ j: fn }), { initialProps: { fn: first } })
    rerender({ fn: second })
    press(document.body, 'j')
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
    unmount()
    press(document.body, 'j')
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('lets the arrow keys repeat like j and k', () => {
    const down = vi.fn()
    renderHook(() => useKeys({ ArrowDown: down }))
    press(document.body, 'ArrowDown', { repeat: true })
    expect(down).toHaveBeenCalledTimes(1)
  })

  it('ignores a key whose default was already prevented', () => {
    const down = vi.fn()
    renderHook(() => useKeys({ ArrowDown: down }))
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
    event.preventDefault()
    document.body.dispatchEvent(event)
    expect(down).not.toHaveBeenCalled()
  })
})
