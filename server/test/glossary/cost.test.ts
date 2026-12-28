import type { GlossaryEntry } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { blockCost, ruleSizes } from '../../src/glossary/cost';
import { CAP, renderBlock } from '../../src/glossary/render';
import { parseEntry } from '../../src/glossary/validate';

function make(slug: string, over: Record<string, unknown> = {}): GlossaryEntry {
  const result = parseEntry({ slug, term: slug, meaning: 'm', scope: ['Backend/x'], ...over }, `${slug}.json`);
  if ('error' in result) throw new Error(result.error);
  return result.entry;
}

const noHint = () => null;

describe('blockCost', () => {
  it('gives the size before and after for each repo in the scope', () => {
    const entries = [make('a')];
    const rule = make('r', { kind: 'rule', meaning: 'x'.repeat(100), scope: ['Backend/x', 'Backend/y'] });
    const costs = blockCost(entries, rule, noHint);
    expect(costs.map((cost) => cost.repo)).toEqual(['Backend/x', 'Backend/y']);
    expect(costs[0]).toMatchObject({ before: renderBlock(entries, 'Backend/x', null).bytes, cap: CAP, fits: true, inBlock: true, pushedOut: [] });
    expect(costs[0]?.after).toBeGreaterThan(costs[0]?.before ?? 0);
    expect(costs[1]?.before).toBe(0);
  });

  it('names the terms a rule pushes out', () => {
    const terms = Array.from({ length: 36 }, (_, i) => make(`t${String(i).padStart(2, '0')}`, { priority: 2, meaning: 'y'.repeat(230) }));
    const before = renderBlock(terms, 'Backend/x', null);
    expect(before.omitted).toEqual([]);
    const [cost] = blockCost(terms, make('big', { kind: 'rule', meaning: 'z'.repeat(1000) }), noHint);
    expect(cost?.fits).toBe(true);
    expect(cost?.pushedOut.length).toBeGreaterThan(0);
    expect(cost?.pushedOut.every((slug) => slug.startsWith('t'))).toBe(true);
  });

  it('counts the terms the block already cut before the candidate', () => {
    const terms = Array.from({ length: 60 }, (_, i) => make(`t${String(i).padStart(2, '0')}`, { priority: 2, meaning: 'y'.repeat(230) }));
    const cut = renderBlock(terms, 'Backend/x', null).omitted.length;
    expect(cut).toBeGreaterThan(0);
    const [cost] = blockCost(terms, make('tiny', { kind: 'rule', meaning: 'z' }), noHint);
    expect(cost?.alreadyCut).toBe(cut);
    expect(blockCost([], make('tiny', { kind: 'rule', meaning: 'z' }), noHint)[0]?.alreadyCut).toBe(0);
  });

  it('says a block of rules alone over the cap does not fit', () => {
    const rules = Array.from({ length: 12 }, (_, i) => make(`r${i}`, { kind: 'rule', meaning: 'x'.repeat(900) }));
    const [cost] = blockCost(rules, make('one-more', { kind: 'rule', meaning: 'y' }), noHint);
    expect(cost).toMatchObject({ fits: false, pushedOut: [] });
    expect(cost?.after).toBeGreaterThan(CAP);
  });

  it('replaces the entry of the same slug and covers every repo for scope *', () => {
    const entries = [make('rule-a', { kind: 'rule', meaning: 'short' }), make('t', { scope: ['Backend/y'] })];
    const [first] = blockCost(entries, make('rule-a', { kind: 'rule', meaning: 'short', scope: ['Backend/x'] }), noHint);
    expect(first?.after).toBe(first?.before);
    const all = blockCost(entries, make('star', { scope: ['*'] }), noHint).map((cost) => cost.repo);
    expect(all).toEqual(['.', 'Backend/x', 'Backend/y', '']);
  });

  it('reports a term that is not in the start block', () => {
    const [cost] = blockCost([], make('plain'), noHint);
    expect(cost).toMatchObject({ inBlock: false, before: 0, after: 0 });
  });
});

describe('ruleSizes', () => {
  it('lists the rules of the repo longest first with their characters', () => {
    const entries = [
      make('short', { kind: 'rule', meaning: 'a' }), make('long', { kind: 'rule', meaning: 'a'.repeat(50) }),
      make('elsewhere', { kind: 'rule', scope: ['Backend/y'] }), make('term'),
    ];
    const sizes = ruleSizes(entries, 'Backend/x');
    expect(sizes.map((size) => size.slug)).toEqual(['long', 'short']);
    expect(sizes[0]?.chars).toBeGreaterThan(sizes[1]?.chars ?? 0);
  });
});
