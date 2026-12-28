import type { SessionSummary } from '@taskmaster/shared'

type Attachable = Pick<SessionSummary, 'kind' | 'alive' | 'agentsId'>

export const attachable = (session: Attachable | null | undefined): boolean =>
  session !== null && session !== undefined && session.kind === 'background' && session.alive && session.agentsId !== null

export function terminalHref(session: (Attachable & { sessionId: string }) | null | undefined, dispatchId?: string | null): string | null {
  if (!attachable(session)) return null
  return `/terminals/${encodeURIComponent(dispatchId ?? session!.sessionId)}`
}
