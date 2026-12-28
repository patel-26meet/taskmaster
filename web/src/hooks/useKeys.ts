import { useEffect, useEffectEvent } from 'react'

type Bindings = Record<string, (event: KeyboardEvent) => void | false>

const REPEATABLE = new Set(['j', 'k', 'ArrowUp', 'ArrowDown'])

function inEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('input, textarea, select')) return true
  const editable = target.closest('[contenteditable]')
  return editable !== null && editable.getAttribute('contenteditable') !== 'false'
}

function inScrollRegion(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-keys-scroll]') !== null
}

const CONTROLS = 'a[href], button, summary, [role="button"], [role="link"], [role="menuitem"], [role="tab"]'

function onControl(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(CONTROLS) !== null
}

/**
 * Page key bindings, keyed by `event.key` (`j`, `Enter`, `Escape`, `/`). They stay quiet while focus is in a field (Escape
 * excepted) and while Cmd, Ctrl or Alt is held, and only a bound key has its default prevented, unless its handler returns `false` (it did nothing).
 */
export function useKeys(bindings: Bindings, enabled = true): void {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (!Object.hasOwn(bindings, event.key)) return
    if (event.key !== 'Escape' && inEditable(event.target)) return
    if (REPEATABLE.has(event.key) && inScrollRegion(event.target)) return
    if (event.key === 'Enter' && onControl(event.target)) return
    if (event.repeat && !REPEATABLE.has(event.key)) return
    if (bindings[event.key](event) !== false) event.preventDefault()
  })

  useEffect(() => {
    if (!enabled) return
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled])
}
