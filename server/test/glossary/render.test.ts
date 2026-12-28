import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GlossaryEntry } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { CAP, renderBlock, renderEntryLine, tryText } from '../../src/glossary/render';
import { parseEntry } from '../../src/glossary/validate';

const FIXTURES = join(__dirname, '../fixtures/glossary');

function parsed(raw: unknown, slug: string): GlossaryEntry {
  const result = parseEntry(raw, `${slug}.json`);
  if ('error' in result) throw new Error(result.error);
  return result.entry;
}

function entriesIn(dir: string | null): GlossaryEntry[] {
  if (dir === null) return [];
  return readdirSync(join(FIXTURES, dir)).sort()
    .map((file) => parsed(JSON.parse(readFileSync(join(FIXTURES, dir, file), 'utf8')), file.replace(/\.json$/, '')));
}

const fixtureEntries = entriesIn('entries');

const cases = JSON.parse(readFileSync(join(FIXTURES, 'cases.json'), 'utf8')) as
  { file: string; repo: string | null; kb: string | null; entries: string | null; overCap: boolean }[];

function make(slug: string, over: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return parsed({ slug, term: slug, meaning: 'm', ...over }, slug);
}

describe('renderBlock fixtures', () => {
  it.each(cases)('renders $file ($entries, $repo, kb $kb) byte for byte', ({ file, repo, kb, entries, overCap }) => {
    const expected = readFileSync(join(FIXTURES, file), 'utf8');
    const result = renderBlock(entriesIn(entries), repo, kb);
    expect(result.block).toBe(expected);
    expect(result.bytes).toBe(expected.length);
    expect(result.overCap).toBe(overCap);
  });

  it('pins the shapes the cases stand for', () => {
    const read = (file: string) => readFileSync(join(FIXTURES, file), 'utf8');
    expect(read('expected-nofit.txt').endsWith('## Terms\n[taskmaster: 2 entries omitted; the board shows which]\n')).toBe(true);
    expect(read('expected-cut-kb.txt')).toMatch(/entries omitted; the board shows which\]\n\n## Knowledge base\n/);
    expect(read('expected-rules-over.txt').length).toBeGreaterThan(CAP);
    expect(read('expected-Backend__pipelines__x.txt')).toContain('**lane** = track in Backend/pipelines, = rail in Frontend/web (route)');
    expect(read('expected-root.txt')).toContain('**🎉 launch**');
  });

  it('starts with the rules, the * terms and the terms of priority 2 or more, and leaves the other terms to the per-prompt pick', () => {
    const entries = [
      make('rule-a', { kind: 'rule' }), make('star', { scope: ['*'] }), make('p2', { priority: 2 }), make('p1', { priority: 1 }),
      make('p0-workspace'), make('p0-repo', { scope: ['tools'] }),
    ];
    const result = renderBlock(entries, 'tools', null);
    expect(result.included).toEqual(['rule-a', 'p2', 'star']);
    expect(result.omitted).toEqual([]);
    expect(result.overCap).toBe(false);
    expect(result.block).toContain('3 entries for tools');
    expect(result.block).not.toContain('p0-workspace');
  });

  it('never renders a retired entry and does not count it', () => {
    const result = renderBlock(fixtureEntries, '.', null);
    expect(result.included).not.toContain('old-term');
    expect(result.block).not.toContain('Retired');
  });

  it('lists the included slugs, rules first', () => {
    expect(renderBlock(fixtureEntries, 'tools', null).included).toEqual(['never-guess-paths', 'qc', 'club-together', 'gate', 'lane', 'launch-day', 'padded', 'taskmaster']);
  });

  it('is the empty string when nothing applies and there is no kb hint', () => {
    const result = renderBlock([], '.', null);
    expect(result).toEqual({ repo: '.', block: '', bytes: 0, included: [], omitted: [], overCap: false });
  });

  it('prints only the Knowledge base section when there are no entries but a hint', () => {
    const { block } = renderBlock([], null, 'hint\n');
    expect(block).toBe(`${block.split('\n')[0]}\n${block.split('\n')[1]}\n\n## Knowledge base\nhint\n`);
    expect(block.startsWith("# Meet's vocabulary (taskmaster glossary, 0 entries for sessions outside the workspace)\n")).toBe(true);
  });

  it('treats a blank kb hint as none', () => {
    expect(renderBlock([], '.', '')).toEqual(renderBlock([], '.', null));
    expect(renderBlock([make('t')], '.', ' \n ').block).not.toContain('Knowledge base');
  });

  it('prints no Standing rules heading when there are no rules, and no Terms heading when there are no terms', () => {
    expect(renderBlock([make('t')], '.', null).block).not.toContain('## Standing rules');
    expect(renderBlock([make('r', { kind: 'rule' })], '.', null).block).not.toContain('## Terms');
  });
});

describe('the cut', () => {
  const longTerms = Array.from({ length: 40 }, (_, index) => make(`term-${String(index).padStart(2, '0')}`, { priority: 2, meaning: `${'long meaning '.repeat(20)}${index}` }));

  it('omits the terms that do not fit and ends with the marker', () => {
    const result = renderBlock(longTerms, '.', null);
    expect(result.block.length).toBeLessThanOrEqual(CAP);
    expect(result.bytes).toBe(result.block.length);
    expect(result.overCap).toBe(true);
    expect(result.omitted.length).toBeGreaterThan(0);
    expect(result.included.length + result.omitted.length).toBe(40);
    expect(result.omitted[0]).toBe(`term-${String(result.included.length).padStart(2, '0')}`);
    expect(result.block.endsWith(`[taskmaster: ${result.omitted.length} entries omitted; the board shows which]\n`)).toBe(true);
    const lines = result.block.split('\n');
    const lastTerm = lines[lines.length - 3];
    expect(lastTerm).toBe(renderEntryLine(longTerms[result.included.length - 1], '.'));
    expect(result.block).toContain(`${result.included.length} entries for the workspace root`);
  });

  it('would not fit one more term line', () => {
    const result = renderBlock(longTerms, '.', null);
    const next = longTerms[result.included.length];
    const marker = `[taskmaster: ${result.omitted.length - 1} entries omitted; the board shows which]\n`;
    expect(result.block.length - `[taskmaster: ${result.omitted.length} entries omitted; the board shows which]\n`.length
      + renderEntryLine(next, '.').length + 1 + marker.length).toBeGreaterThan(CAP);
  });

  it('counts the kb hint in the cap', () => {
    const result = renderBlock(longTerms, '.', 'k'.repeat(1000));
    expect(result.block.length).toBeLessThanOrEqual(CAP);
    expect(result.block.endsWith(`${'k'.repeat(1000)}\n`)).toBe(true);
  });

  it('returns rules alone over the cap whole, with every term omitted', () => {
    const rules = Array.from({ length: 12 }, (_, index) => make(`rule-${index}`, { kind: 'rule', meaning: 'r'.repeat(900) }));
    const result = renderBlock([...rules, make('some-term', { priority: 2 })], '.', null);
    expect([...result.included].sort()).toEqual(rules.map((rule) => rule.slug).sort());
    expect(result.omitted).toEqual(['some-term']);
    expect(result.overCap).toBe(true);
    expect(result.block.length).toBeGreaterThan(CAP);
    expect(result.block.match(/^- r{900}$/gm)).toHaveLength(12);
  });

  it('flags rules alone over the cap even with no term at all', () => {
    const rules = Array.from({ length: 12 }, (_, index) => make(`rule-${index}`, { kind: 'rule', meaning: 'r'.repeat(900) }));
    const result = renderBlock(rules, '.', null);
    expect(result.omitted).toEqual([]);
    expect(result.overCap).toBe(true);
  });
});

describe('tryText', () => {
  const entries = [
    make('club-together', { aliases: ['club together'], meaning: 'merge', examples: [{ say: 'club it', infer: 'merge the tasks' }] }),
    make('replica', { aliases: ['replicas'], meaning: 'a copy' }),
    make('qc', { term: 'QC', meaning: 'quality check' }),
    make('gone', { term: 'gone', status: 'retired' }),
  ];

  it('finds terms and aliases with positions and infers', () => {
    const text = 'make QC club-together with 3 replicas';
    expect(tryText(entries, text, '.')).toEqual([
      { slug: 'qc', term: 'QC', word: 'QC', start: 5, end: 7, infer: 'quality check' },
      { slug: 'club-together', term: 'club-together', word: 'club-together', start: 8, end: 21, infer: 'merge the tasks' },
      { slug: 'replica', term: 'replica', word: 'replicas', start: 29, end: 37, infer: 'a copy' },
    ]);
  });

  it('matches whole words, case-insensitively, longest first without overlaps', () => {
    expect(tryText(entries, 'qcx and Qc, CLUB TOGETHER', '.').map((match) => [match.slug, match.word])).toEqual([['qc', 'Qc'], ['club-together', 'CLUB TOGETHER']]);
    expect(tryText(entries, 'a replicate', '.')).toEqual([]);
  });

  it('lists every entry that claims one span, most specific scope first, then slug', () => {
    const star = make('b-star', { aliases: ['track'], scope: ['*'] });
    const named = make('z-lane', { names: [{ repo: 'Backend', name: 'track' }] });
    const wide = make('a-wide', { aliases: ['track'] });
    const result = tryText([star, wide, named], 'the TRACK now', 'Backend/x');
    expect(result.map((match) => [match.slug, match.start, match.end])).toEqual([['z-lane', 4, 9], ['a-wide', 4, 9], ['b-star', 4, 9]]);
  });

  it('still keeps only the longest of different overlapping spans', () => {
    const long = make('long', { term: 'club together' });
    const short = make('short', { term: 'club' });
    expect(tryText([short, long], 'club together', '.').map((match) => match.slug)).toEqual(['long']);
  });

  it('matches a name of a translation entry, and respects scope', () => {
    const gate = make('gate', { names: [{ repo: 'A', name: 'checkpoint' }], scope: ['A'] });
    expect(tryText([gate], 'the checkpoint', 'A')).toHaveLength(1);
    expect(tryText([gate], 'the checkpoint', 'B')).toEqual([]);
  });
});
