import type { ReactNode } from 'react'

/** The one look of an error on a page and in a drawer; red is for errors only. */
export function Alert({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="border border-term-red px-3 py-2 text-sm text-term-fg">
      <span aria-hidden="true" className="text-term-red">! </span>
      <span className="break-words">{children}</span>
    </p>
  )
}
