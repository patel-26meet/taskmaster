import { useEffect, useState } from 'react'

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧']

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** `plain` takes the colour of the text around it, for a row that is filled. */
export function Spinner({ label, plain = false }: { label?: string; plain?: boolean }) {
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    if (reducedMotion()) return
    const id = setInterval(() => setFrame((f) => (f + 1) % FRAMES.length), 100)
    return () => clearInterval(id)
  }, [])
  return (
    <span>
      <span data-testid="spinner-frame" aria-hidden="true" className={plain ? undefined : 'text-term-blue'}>
        {FRAMES[frame]}
      </span>
      {label ? <span className="sr-only">{label}</span> : null}
    </span>
  )
}
