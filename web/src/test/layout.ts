import { onTestFinished, vi } from 'vitest'

/**
 * jsdom does no layout: every element is 0 px tall, and a virtualised list in a scroller of 0 px shows nothing, nor can it be scrolled.
 * This gives the layout that `useVirtualizer` reads the numbers a browser would: a scroller `viewport` px tall, rows `row` px tall, a
 * `scrollHeight` that is the height of what is in the scroller, and an element `scrollTo` that keeps the position inside the content
 * and tells the listeners afterwards (never inside the call), as a browser does. So the real virtualizer runs in a test (it is not
 * mocked), and does what it does in the page: a transcript opens on its end, follows rows that arrive there, and can be scrolled.
 * The scrolling is told to the list after a timer of 0 ms, so a test that depends on it waits (`findBy`, `waitFor`). The setup file
 * puts the real getters back after each test, and this puts back `scrollTo`.
 */
export function stubLayout(viewport = 400, row = 40): void {
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(viewport)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(row)
  // The height of what is in a scroller, as a browser takes it from the layout: here the height the virtualizer gives its list. The
  // viewport of a scroll area (Radix) holds what it scrolls in a wrapper of its own, which is as tall as the list inside it.
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    let content = this.firstElementChild
    if (this.hasAttribute('data-radix-scroll-area-viewport')) content = content?.firstElementChild ?? null
    return content instanceof HTMLElement ? Number.parseFloat(content.style.height) || 0 : 0
  })
  // jsdom has no `scrollTo` on an element. A browser keeps the position inside the content and tells the listeners of the element
  // afterwards (never inside the call).
  const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo')
  Object.defineProperty(Element.prototype, 'scrollTo', {
    configurable: true,
    writable: true,
    value(this: Element, options: ScrollToOptions) {
      const top = Math.min(Math.max(options.top ?? this.scrollTop, 0), Math.max(this.scrollHeight - this.clientHeight, 0))
      this.scrollTop = top
      setTimeout(() => this.dispatchEvent(new Event('scroll')), 0)
    },
  })
  onTestFinished(() => {
    if (original === undefined) Reflect.deleteProperty(Element.prototype, 'scrollTo')
    else Object.defineProperty(Element.prototype, 'scrollTo', original)
  })
}
