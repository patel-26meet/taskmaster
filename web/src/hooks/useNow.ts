import { useEffect, useState } from 'react'

/** The current time, read again every `intervalMs`, so that "3 m ago" stays true on a page that nothing else changes. */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])

  return now
}
