import { Fragment } from 'react'

export function KeyHints({ keys }: { keys: { key: string; label: string }[] }) {
  return (
    <p className="text-2xs text-term-dim">
      {keys.map(({ key, label }, i) => (
        <Fragment key={key}>
          {i > 0 ? ' · ' : null}
          <kbd className="border border-term-line-hi px-1 font-[inherit] text-term-fg">{key}</kbd> {label}
        </Fragment>
      ))}
    </p>
  )
}
