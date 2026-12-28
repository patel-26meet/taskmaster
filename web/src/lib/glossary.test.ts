import { describe, expect, it } from 'vitest'
import { glossaryEntry } from '../test/fixtures'
import { draftOf, draftProblem, entryOf, groupBySpan, renderEntryLine, slugOf } from './glossary'

// Lines copied from server/test/fixtures/glossary/expected-*.txt: the renderer is the shared one, and these pin that the web gets the server's text.
const CLUB_LINE = '- **club-together** (club together, clubbing): Merge small tasks into one request. Not: a git merge e.g. "club these three" → merge the three tasks into one request'
const QC_LINE = '- **QC**: Quality check of a delivered batch. e.g. "run QC on the batch" → start the quality check job for that batch (more: taskmaster vocab get qc)'

describe('renderEntryLine', () => {
  it('writes the line the server writes for the club-together fixture', () => {
    expect(renderEntryLine(glossaryEntry(), 'Backend/pipelines')).toBe(CLUB_LINE)
  })

  it('writes the line of an entry with detail, with a pointer to it', () => {
    const qc = glossaryEntry({ slug: 'qc', term: 'QC', aliases: [], not: null, meaning: 'Quality check of a delivered batch.', detail: 'The long story of QC.', priority: 5, examples: [{ say: 'run QC on the batch', infer: 'start the quality check job for that batch' }] })
    expect(renderEntryLine(qc, 'Backend/pipelines')).toBe(QC_LINE)
  })
})

describe('entryOf', () => {
  it('makes the entry of a draft and draftOf gives the draft back', () => {
    const entry = glossaryEntry({ names: [{ repo: 'Backend/pipelines', name: 'track' }], related: ['lane'], sources: ['a'], priority: 3 })
    expect(entryOf(draftOf(entry), entry)).toEqual(entry)
  })

  it('turns blank optional fields into null and empty rows into nothing', () => {
    const draft = { ...draftOf(glossaryEntry()), not: ' ', detail: '', aliases: ' a, ,b ', names: [{ repo: '', name: '' }], priority: 'x' }
    expect(entryOf(draft)).toMatchObject({ not: null, detail: null, aliases: ['a', 'b'], names: [], priority: 0, status: 'active' })
  })
})

describe('draftProblem', () => {
  it('names a missing term or meaning, and a bad slug for a new entry only', () => {
    const draft = draftOf(glossaryEntry())
    expect(draftProblem({ ...draft, meaning: ' ' }, true)).toBe('meaning must be a non-empty string')
    expect(draftProblem({ ...draft, term: '' }, true)).toBe('term must be a non-empty string')
    expect(draftProblem({ ...draft, slug: 'Bad Slug' }, true)).toBe('bad slug "Bad Slug"')
    expect(draftProblem({ ...draft, slug: 'Bad Slug' }, false)).toBeNull()
  })
})

describe('slugOf', () => {
  it('joins the words of a term with hyphens', () => {
    expect(slugOf('  Club Together! ')).toBe('club-together')
  })
})

describe('groupBySpan', () => {
  it('puts the matches of one span in one group, in the order they came', () => {
    const at = (slug: string, start: number, end: number) => ({ slug, term: slug, word: 'w', start, end, infer: 'i' })
    const groups = groupBySpan([at('a', 0, 3), at('b', 0, 3), at('c', 4, 6)])
    expect(groups.map((group) => group.matches.map((match) => match.slug))).toEqual([['a', 'b'], ['c']])
  })
})
