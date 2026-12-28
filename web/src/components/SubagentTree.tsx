import type { SubagentSummary } from '@taskmaster/shared'
import { formatDuration } from '../lib/format'
import { ContextUsage, ModelChip } from './ModelInfo'
import { Spinner } from './term/Spinner'

const STATUS_STYLE: Record<SubagentSummary['status'], string> = {
  running: 'text-term-blue',
  done: 'text-term-dim',
  unknown: 'text-term-dim',
}

/**
 * How long a subagent ran: to its finish when it has one, to now while it is running. A subagent that is not running and has
 * no finish time has no duration to show; the time since its start would only grow.
 */
function durationOf(subagent: SubagentSummary, now: number): string | null {
  if (subagent.finishedAt !== null) return formatDuration(subagent.finishedAt - subagent.startedAt)
  return subagent.status === 'running' ? formatDuration(now - subagent.startedAt) : null
}

/** A subagent whose transcript the server can serve: the path of one is known, and so is the id to ask for it by. */
export type OpenableSubagent = SubagentSummary & { agentId: string; transcriptPath: string }

function canOpen(subagent: SubagentSummary): subagent is OpenableSubagent {
  return subagent.agentId !== null && subagent.transcriptPath !== null
}

interface SubagentTreeProps {
  subagents: SubagentSummary[]
  now: number
  /**
   * Given, the rows of the subagents that can be opened get a button for it, and a click on it comes here, with the button (so that
   * what is opened can give the focus back to it, whether or not the browser focuses a button that is clicked).
   */
  onOpen?: (subagent: OpenableSubagent, trigger: HTMLElement) => void
}

/** One entry per subagent: type and model, task, state and duration; its activity line only while it has not finished. */
export function SubagentTree({ subagents, now, onOpen }: SubagentTreeProps) {
  return (
    <ul aria-label="Subagents" className="grid gap-3">
      {subagents.map((subagent) => {
        const duration = durationOf(subagent, now)
        return (
          <li key={subagent.toolUseId} className="grid min-w-0 gap-px text-xs">
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-semibold text-term-fg">{subagent.type}</span>
              <ModelChip model={subagent.model} effort={subagent.effort} />
            </div>
            {subagent.description === '' ? null : <p className="break-words text-term-fg2">{subagent.description}</p>}
            <div className="flex flex-wrap items-center gap-x-2 text-term-dim">
              {subagent.status === 'running' ? <Spinner /> : null}
              <span className={STATUS_STYLE[subagent.status]}>{subagent.status}</span>
              {duration === null ? null : <span className="tabular-nums">{duration}</span>}
              {subagent.tokens === null ? null : <ContextUsage tokens={subagent.tokens} />}
              {onOpen !== undefined && canOpen(subagent) ? (
                <button
                  type="button"
                  onClick={(event) => onOpen(subagent, event.currentTarget)}
                  aria-label={`Transcript of ${subagent.type}${subagent.description === '' ? '' : `: ${subagent.description}`}`}
                  className="ml-auto text-term-fg2 transition-colors duration-120 ease-out hover:text-term-fg active:translate-y-px"
                >
                  [transcript]
                </button>
              ) : null}
            </div>
            {subagent.status !== 'done' && subagent.activity !== null ? <p className="break-words text-term-dim">{subagent.activity}</p> : null}
          </li>
        )
      })}
    </ul>
  )
}


