import type { TokenUsage } from '@taskmaster/shared'
import { contextLine, hasWindow, modelChip } from '../lib/format'
import { cn } from '../lib/utils'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'

const DEFAULT_WINDOW_TIP = "window size comes from the config default, not from this model's entry"

/** The exact model id (never an alias) and the effort, in monospace: "claude-fable-5-1 · xhigh". */
export function ModelChip({ model, effort }: { model: string | null; effort: string | null }) {
  return <span className={cn('break-all font-mono text-xs', model === null ? 'text-term-dim' : 'text-term-fg2')}>{modelChip(model, effort)}</span>
}

/** Says the window size is the config default and not the model's own: in a tooltip, and in the label a screen reader reads. */
export function DefaultWindowMark() {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        {/* Focusable, so that a keyboard can reach it. */}
        <span role="note" tabIndex={0} aria-label={DEFAULT_WINDOW_TIP} className="cursor-help border border-dashed border-term-line-hi px-1 text-2xs text-term-dim">
          default window
        </span>
      </TooltipTrigger>
      <TooltipContent>{DEFAULT_WINDOW_TIP}</TooltipContent>
    </Tooltip>
  )
}

/** The context against its window, "132k / 1,000k (13%)", marked when the window size is the config default. */
export function ContextUsage({ tokens }: { tokens: TokenUsage }) {
  const fromDefault = hasWindow(tokens) && tokens.windowSource === 'default'
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-2xs text-term-dim">
      <span className="tabular-nums">{contextLine(tokens)}</span>
      {fromDefault ? <DefaultWindowMark /> : null}
    </span>
  )
}
