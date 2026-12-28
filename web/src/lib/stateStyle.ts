import type { SessionState, WaitingFor } from '@taskmaster/shared'

/** Colour classes for a state wherever it is shown; `done` is an ended session, so it is dim. */
export const STATE_STYLE: Record<SessionState, string> = {
  waiting: 'border-term-amber/50 text-term-amber',
  working: 'border-term-blue/50 text-term-blue',
  idle: 'border-term-line-hi text-term-fg2',
  stale: 'border-dashed border-term-line-hi text-term-dim',
  done: 'border-term-line text-term-dim',
}

/** What a state is called: a session that waits for a reply says so, since "waiting" does not tell what is wanted. */
export function wording(state: SessionState, waitingFor: WaitingFor | null): string {
  return state === 'waiting' && waitingFor === 'reply' ? 'Awaiting your reply' : state
}
