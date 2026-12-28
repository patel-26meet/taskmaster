import { describe, expect, it } from 'vitest';
import { parseEntry } from '../../src/glossary/validate';

const base = { slug: 'x', term: 'x', meaning: 'm' };

describe('parseEntry paths', () => {
  it.each([
    ['scope', 'Backend/'], ['scope', './Backend'], ['scope', ' Backend'], ['scope', 'Backend '], ['scope', '/abs/path'], ['scope', ''],
  ])('rejects scope item %j', (_, item) => {
    expect('error' in parseEntry({ ...base, scope: [item] }, 'x.json')).toBe(true);
  });

  it.each(['Backend/', './Backend', ' Backend', 'Backend ', '/abs/path', ''])('rejects names repo %j', (repo) => {
    expect('error' in parseEntry({ ...base, names: [{ repo, name: 'n' }] }, 'x.json')).toBe(true);
  });

  it('accepts clean paths, the root and the keywords', () => {
    const parsed = parseEntry({ ...base, scope: ['*', 'workspace', '.', 'Backend/pipelines'], names: [{ repo: 'Backend', name: 'n' }] }, 'x.json');
    expect('entry' in parsed).toBe(true);
  });

  it('trims padded text fields', () => {
    const parsed = parseEntry({ ...base, term: ' t ', meaning: '  m  ' }, 'x.json');
    expect('entry' in parsed && [parsed.entry.term, parsed.entry.meaning]).toEqual(['t', 'm']);
  });
});
