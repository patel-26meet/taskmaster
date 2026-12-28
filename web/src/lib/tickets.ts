import { BRANCH_SLUG_MAX, TITLE_MAX, kebab, type TicketRow } from '@taskmaster/shared'

export type StartLabel = 'Plan' | 'Build' | 'Resume build' | 'Review'

const STARTABLE = new Set(['Story', 'Task', 'Bug'])

/** The spec's start table: the buttons a row offers, first is primary; none when empty. In Development with a live session offers none (the row links the session). */
export function startLabels(row: TicketRow, live: number, hasSpec?: boolean): StartLabel[] {
  if (!row.mine || !STARTABLE.has(row.type)) return []
  switch (row.status) {
    case 'To Do':
      return ['Plan']
    case 'Analysed':
      return ['Build']
    case 'In Development':
      if (live > 0) return []
      return hasSpec === false ? ['Plan', 'Resume build'] : ['Resume build', 'Plan']
    case 'Code Review in Progress':
      return ['Review']
    default:
      return []
  }
}

export interface StartPreset { title: string; branch: string; brief: string; repos: string[]; ticket: string; reuseBranch: boolean; hint: string | null }

export const BRANCH_HINT = "enter this ticket's existing branch, or leave it to cut a new one"

const SKILL: Record<StartLabel, string> = { Plan: 'as-planning', Build: 'as-implementing', 'Resume build': 'as-implementing', Review: 'as-reviewing' }

/** The start form's values; `branch` is the real one of a linked dispatch or session, the only case reuse starts ticked. */
export function presetFor(ticket: Pick<TicketRow, 'key' | 'type' | 'summary' | 'status'>, label: StartLabel, lastRepos: readonly string[], branch?: string | null): StartPreset {
  const slug = kebab(`${ticket.key} ${ticket.summary}`).slice(0, BRANCH_SLUG_MAX).replace(/-+$/, '')
  const known = (label !== 'Plan' || ticket.status === 'In Development') && branch != null
  return {
    title: `${ticket.key} ${ticket.summary}`.slice(0, TITLE_MAX),
    branch: known ? branch : `${ticket.type === 'Bug' ? 'fix' : 'feat'}/${slug}`,
    brief: `Use the ${SKILL[label]} skill on ${ticket.key}.`,
    repos: [...lastRepos],
    ticket: ticket.key,
    reuseBranch: known,
    hint: known || (label === 'Plan' && ticket.status !== 'In Development') ? null : BRANCH_HINT,
  }
}

/** Why a ticket offers no Start, in one line; null when it offers one. */
export function noStartReason(row: TicketRow, live: number): string | null {
  if (startLabels(row, live).length > 0) return null
  if (row.type === 'Epic') return 'Epics have no start; open a child ticket.'
  if (row.type === 'Subtask') return 'Subtasks are built with their parent ticket.'
  if (!row.mine) return `Assigned to ${row.assignee ?? 'nobody'}; Start is only for your own tickets.`
  if (row.status === 'In Development' && live > 0) return 'In Development with a live session: open it instead of starting another.'
  if (row.status === 'Ready for QA' || row.status === 'Ready for PROD' || row.status === 'Deployed to PROD') return `${row.status}: past code review, the next move is Meet's.`
  return `Nothing to start from ${row.status}.`
}
