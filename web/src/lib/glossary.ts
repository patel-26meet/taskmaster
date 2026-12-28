import type { GlossaryEntry, GlossaryKind, GlossaryMatch, GlossaryProposal } from '@taskmaster/shared'
import { renderEntryLine } from '@taskmaster/shared'

export { renderEntryLine }

/** The form's values as text, the way the editor holds them while they are typed. */
export interface EntryDraft {
  slug: string
  kind: GlossaryKind
  term: string
  aliases: string
  names: { repo: string; name: string }[]
  meaning: string
  not: string
  examples: { say: string; infer: string }[]
  detail: string
  scope: string[]
  priority: string
  related: string
  sources: string
}

export const EMPTY_DRAFT: EntryDraft = {
  slug: '', kind: 'term', term: '', aliases: '', names: [], meaning: '', not: '', examples: [], detail: '', scope: [], priority: '0', related: '', sources: '',
}

const list = (text: string): string[] => text.split(',').map((item) => item.trim()).filter((item) => item !== '')

export function draftOf(entry: Omit<GlossaryEntry, 'status'>): EntryDraft {
  return {
    slug: entry.slug,
    kind: entry.kind,
    term: entry.term,
    aliases: entry.aliases.join(', '),
    names: entry.names.map((name) => ({ ...name })),
    meaning: entry.meaning,
    not: entry.not ?? '',
    examples: entry.examples.map((example) => ({ ...example })),
    detail: entry.detail ?? '',
    scope: [...entry.scope],
    priority: String(entry.priority),
    related: entry.related.join(', '),
    sources: entry.sources.join(', '),
  }
}

const isEmpty = (value: unknown): boolean => value === null || value === 0 || (Array.isArray(value) && value.length === 0)

/** A proposal for the slug of `existing`, as the server would approve it: the proposal's non-empty fields over the entry (see `keepWhenEmpty`). */
export function mergeOver(proposal: GlossaryProposal, existing: GlossaryEntry): GlossaryProposal {
  const kept: Partial<GlossaryProposal> = {}
  for (const key of ['not', 'examples', 'aliases', 'names', 'detail', 'priority', 'scope', 'related', 'sources'] as const) {
    const emptyScope = key === 'scope' && proposal.scope.length === 1 && proposal.scope[0] === (proposal.kind === 'rule' ? '*' : 'workspace')
    if (emptyScope || isEmpty(proposal[key])) Object.assign(kept, { [key]: existing[key] })
  }
  return { ...proposal, ...kept }
}

/** The slug a term would get: lower case, words joined by hyphens. */
export function slugOf(term: string): string {
  return term.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** The entry the form's values make, on top of `base` (the entry being edited) for what the form does not hold. */
export function entryOf(draft: EntryDraft, base?: GlossaryEntry): GlossaryEntry {
  const priority = Number(draft.priority)
  const detail = draft.detail.trim()
  const not = draft.not.trim()
  return {
    status: 'active', createdAt: 0, updatedAt: 0, updatedBy: '',
    ...base,
    slug: draft.slug.trim(),
    kind: draft.kind,
    term: draft.term.trim(),
    aliases: list(draft.aliases),
    names: draft.names.filter((name) => name.repo.trim() !== '' || name.name.trim() !== '').map((name) => ({ repo: name.repo.trim(), name: name.name.trim() })),
    meaning: draft.meaning.trim(),
    not: not === '' ? null : not,
    examples: draft.examples.filter((example) => example.say.trim() !== '' || example.infer.trim() !== '').map((example) => ({ say: example.say.trim(), infer: example.infer.trim() })),
    detail: detail === '' ? null : detail,
    scope: draft.scope,
    priority: Number.isFinite(priority) ? priority : 0,
    related: list(draft.related),
    sources: list(draft.sources),
  }
}

/** What is wrong with the form, in the server's words, or null: the same checks it would answer 400 for, found before the request. */
export function draftProblem(draft: EntryDraft, isNew: boolean): string | null {
  if (draft.term.trim() === '') return 'term must be a non-empty string'
  if (draft.meaning.trim() === '') return 'meaning must be a non-empty string'
  if (isNew && !/^[a-z0-9][a-z0-9-]*$/.test(draft.slug.trim())) return `bad slug "${draft.slug.trim()}"`
  return null
}

export interface MatchGroup {
  start: number
  end: number
  word: string
  matches: GlossaryMatch[]
}

/** The matches of one span together (repo-scoped first, as the server sends them), in text order. */
export function groupBySpan(matches: GlossaryMatch[]): MatchGroup[] {
  const groups: MatchGroup[] = []
  for (const match of matches) {
    const last = groups.at(-1)
    if (last !== undefined && last.start === match.start && last.end === match.end) last.matches.push(match)
    else groups.push({ start: match.start, end: match.end, word: match.word, matches: [match] })
  }
  return groups
}

/** How a repo of a render is written: "." is the workspace root, none ("" or null) a session outside the workspace. */
export function repoName(repo: string | null): string {
  if (repo === null || repo === '') return 'outside'
  return repo === '.' ? 'workspace root' : repo
}
