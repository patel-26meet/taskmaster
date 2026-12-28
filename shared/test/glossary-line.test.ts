import { describe, expect, it } from 'vitest';
import { renderEntryLine, repoLabel, type GlossaryEntry } from '../src';

const base: GlossaryEntry = {
  slug: 'x', kind: 'term', term: 'x', aliases: [], names: [], meaning: 'An x.', not: null, examples: [], detail: null,
  scope: ['workspace'], priority: 0, related: [], sources: [], status: 'active', createdAt: 0, updatedAt: 0, updatedBy: '',
};

describe('renderEntryLine', () => {
  it('prints a rule as its meaning and a plain term with no extras', () => {
    expect(renderEntryLine({ ...base, kind: 'rule' }, '.')).toBe('- An x.');
    expect(renderEntryLine(base, '.')).toBe('- **x**: An x.');
  });

  it('prints aliases, Not, the first example only and the detail pointer', () => {
    const entry = { ...base, aliases: ['a', 'b'], not: 'a y', detail: 'long', examples: [{ say: 's1', infer: 'i1' }, { say: 's2', infer: 'i2' }] };
    expect(renderEntryLine(entry, null)).toBe('- **x** (a, b): An x. Not: a y e.g. "s1" → i1 (more: taskmaster vocab get x)');
  });

  it('prints a translation from each side and from a repo without a name', () => {
    const names = [{ repo: 'A', name: 'one' }, { repo: 'B/c', name: 'two' }];
    expect(renderEntryLine({ ...base, names }, 'A')).toBe('- **one** = two in B/c: An x.');
    expect(renderEntryLine({ ...base, names }, 'B/c/d')).toBe('- **two** = one in A: An x.');
    expect(renderEntryLine({ ...base, names }, 'Z')).toBe('- **x** = one in A, = two in B/c: An x.');
  });
});

describe('repoLabel', () => {
  it('names the root, outside sessions and a repo', () => {
    expect(repoLabel('.')).toBe('the workspace root');
    expect(repoLabel(null)).toBe('sessions outside the workspace');
    expect(repoLabel('/tmp/x')).toBe('sessions outside the workspace');
    expect(repoLabel('Backend/p')).toBe('Backend/p');
  });
});
