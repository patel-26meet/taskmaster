import { dispatchTitle, sessionNameOf, type Dispatch as DispatchItem, type SessionSummary } from '@taskmaster/shared'
import { Spinner } from '../term/Spinner'

/** The title a dispatch shows: see dispatchTitle; the name is its latest Claude session's, from the sessions list when it has loaded. */
export function titleOf(dispatch: DispatchItem, sessions: SessionSummary[] | undefined): { text: string; fromBrief: boolean } {
  const sessionId = dispatch.runs.findLast((run) => run.engine === 'claude' && run.sessionId !== null)?.sessionId ?? null
  const session = sessionId === null ? undefined : sessions?.find((candidate) => candidate.sessionId === sessionId)
  return dispatchTitle(dispatch, sessionNameOf(session))
}

/** The engines a dispatch has run on, in order: `claude → cursor` after a fallback; the route until the first run. */
export function enginesOf(dispatch: DispatchItem): string {
  const engines = dispatch.runs.map((run) => run.engine).filter((engine, i, all) => i === 0 || engine !== all[i - 1])
  return engines.length === 0 ? dispatch.route : engines.join(' → ')
}

/** `plain` keeps the word's weight but not its colour, for a selected row, where the text is all one dark colour. */
export function StateWord({ status, plain = false }: { status: DispatchItem['status']; plain?: boolean }) {
  const tone = (name: string) => (plain ? undefined : name)
  if (status === 'running' || status === 'starting') return <Spinner label={status} plain={plain} />
  if (status === 'waiting') return <span className={tone('text-term-amber')}>waiting</span>
  if (status === 'failed') return <span className={plain ? 'font-bold' : 'font-bold text-term-red'}>failed</span>
  if (status === 'idle') return <span className={tone('text-term-fg2')}>idle</span>
  return <span className={tone('text-term-dim')}>stopped</span>
}
