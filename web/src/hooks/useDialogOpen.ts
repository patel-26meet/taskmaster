import { useEffect, useState } from 'react'

/** True while any Sheet or Dialog is open: Radix portals them to the body. */
export function useDialogOpen(): boolean {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const check = () => setOpen(document.querySelector('[role="dialog"]') !== null)
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true })
    check()
    return () => observer.disconnect()
  }, [])
  return open
}
