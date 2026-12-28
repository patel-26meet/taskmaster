import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KbIndex, KbIndexEntry, KbNote } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { kbHint, repoMatches, score, search, STOPWORDS, surface, tokenize } from '../../src/kb/search';
import { parseNote } from '../../src/kb/validate';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'kb');
const notes: KbNote[] = readdirSync(FIXTURES).filter((name) => /^[0-9A-Z]{26}\.json$/.test(name)).sort().map((name) => {
  const parsed = parseNote(JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')), name);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed.note;
});
const index = JSON.parse(readFileSync(join(FIXTURES, 'index.json'), 'utf8')) as KbIndex;
const cases = JSON.parse(readFileSync(join(FIXTURES, 'cases.json'), 'utf8')) as {
  surface: { prompt: string; repo: string | null; expect: string[]; index?: KbIndex }[];
  kbHint: { repo: string | null; without: string[]; now: number; expect: string }[];
};

function entry(over: Partial<KbIndexEntry>): KbIndexEntry {
  return { id: '1', title: '', tags: [], repos: ['*'], kind: 'fact', status: 'active', lastConfirmedAt: 0, ...over };
}

describe('tokenize', () => {
  it('lowercases, drops stopwords and short tokens', () => {
    expect(tokenize('Fix the tests: a Lambda-zip x_y 7 io')).toEqual(['lambda-zip', 'x_y', 'io']);
    expect(tokenize('what is it, look at this')).toEqual([]);
    expect(tokenize('s3 ec2')).toEqual(['s3', 'ec2']);
    expect(STOPWORDS.has('the') && STOPWORDS.has('fix') && STOPWORDS.has('test')).toBe(true);
  });
});

describe('score', () => {
  const base = entry({ title: 'Lambda zip root', tags: ['deploy', 'zip-root'] });
  const note = { body: 'handler goes first' } as KbNote;
  it('weights title 3, tag 2, body 1', () => {
    expect(score(base, null, ['lambda'])).toBe(3);
    expect(score(base, null, ['deploy'])).toBe(2);
    expect(score(base, null, ['zip-root'])).toBe(2);
    expect(score(base, null, ['zip'])).toBe(5);
    expect(score(base, note, ['lambda', 'handler'])).toBe(4);
  });
  it('is 0 without a title or tag hit, even with a body hit', () => {
    expect(score(base, note, ['handler'])).toBe(0);
    expect(score(base, null, ['nothing'])).toBe(0);
  });
});

describe('repoMatches', () => {
  it('matches equal, boundary prefix, * and workspace', () => {
    expect(repoMatches(['Backend'], 'Backend/pipelines')).toBe(true);
    expect(repoMatches(['Back'], 'Backend/pipelines')).toBe(false);
    expect(repoMatches(['Backend/pipelines'], 'Backend/pipelines')).toBe(true);
    expect(repoMatches(['*'], null)).toBe(true);
    expect(repoMatches(['workspace'], null)).toBe(false);
    expect(repoMatches(['workspace'], '.')).toBe(true);
    expect(repoMatches(['workspace'], '/tmp/x')).toBe(false);
    expect(repoMatches(['Backend'], null)).toBe(false);
  });
});

describe('search', () => {
  it('puts the lambda note first, excludes retired, respects repo and limit', () => {
    const hits = search(notes, 'lambda zip root');
    expect(hits[0]?.note.id).toBe('01K8M000000000000000000001');
    expect(hits.map((hit) => hit.note.status)).toEqual(['active']);
    expect(search(notes, 'lambda zip root', { repo: 'Frontend/web' })).toEqual([]);
    expect(search(notes, 'region', { repo: null }).map((hit) => hit.note.id)).toEqual(['01K8M000000000000000000004']);
    expect(search(notes, 'staging', { limit: 1 })).toHaveLength(1);
  });
});

describe('surface', () => {
  it.each(cases.surface)('$prompt in $repo', ({ prompt, repo, expect: ids, index: own }) => {
    expect(surface(own ?? index, prompt, repo).map((item) => item.id)).toEqual(ids);
  });

  it('returns at most three, ordered by score, then lastConfirmedAt, then id', () => {
    const many: KbIndex = { v: 1, builtAt: 0, notes: [
      entry({ id: 'a', title: 'cache', lastConfirmedAt: 5 }), entry({ id: 'b', title: 'cache', lastConfirmedAt: 5 }),
      entry({ id: 'c', title: 'cache', lastConfirmedAt: 9 }), entry({ id: 'd', title: 'cache', lastConfirmedAt: 1 }),
      entry({ id: 'e', title: 'x', tags: ['cache'], lastConfirmedAt: 99 }),
    ] };
    expect(surface(many, 'cache', null).map((item) => item.id)).toEqual(['c', 'b', 'a']);
    expect(surface(many, 'cache', null, 5).map((item) => item.id)).toEqual(['c', 'b', 'a', 'd', 'e']);
  });
});

describe('kbHint', () => {
  it('labels an absolute repo as outside, like the glossary', () => {
    expect(kbHint(index, '/tmp/x')).toContain('apply to sessions outside the workspace');
  });

  it.each(cases.kbHint)('$repo without $without at $now', ({ repo, without, now, expect: text }) => {
    expect(kbHint({ ...index, notes: index.notes.filter((item) => !without.includes(item.id)) }, repo, now)).toBe(text);
  });

  it('lists as many titles as exist, newest id first', () => {
    const four: KbIndex = { v: 1, builtAt: 0, notes: ['a', 'b', 'c', 'd'].map((id) => entry({ id, title: `T${id}` })) };
    expect(kbHint(four, 'x').split('\n')[1]).toBe('Latest: Td; Tc; Tb');
  });
});
