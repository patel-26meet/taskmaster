import type { GlossaryEntry } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { compareForRender, inScope } from '../../src/glossary/scope';

function entry(slug: string, over: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    slug, kind: 'term', term: slug, aliases: [], names: [], meaning: 'm', not: null, examples: [], detail: null, scope: ['workspace'],
    priority: 0, related: [], sources: [], status: 'active', createdAt: 0, updatedAt: 0, updatedBy: '', ...over,
  };
}

describe('inScope', () => {
  it('lets a * entry in everywhere, outside the workspace too', () => {
    expect(inScope({ scope: ['*'], names: [] }, null)).toBe(true);
    expect(inScope({ scope: ['*'], names: [] }, '/tmp/elsewhere')).toBe(true);
    expect(inScope({ scope: ['*'], names: [] }, 'Backend/x')).toBe(true);
  });

  it('keeps workspace and path entries out of sessions outside the workspace', () => {
    expect(inScope({ scope: ['workspace'], names: [] }, null)).toBe(false);
    expect(inScope({ scope: ['workspace'], names: [] }, '/tmp/elsewhere')).toBe(false);
    expect(inScope({ scope: ['Backend'], names: [] }, null)).toBe(false);
  });

  it('lets workspace in for any repo, the root included', () => {
    expect(inScope({ scope: ['workspace'], names: [] }, '.')).toBe(true);
    expect(inScope({ scope: ['workspace'], names: [] }, 'Backend/x')).toBe(true);
  });

  it('matches a path by prefix on a directory boundary', () => {
    const scoped = { scope: ['Backend/pipelines'], names: [] };
    expect(inScope(scoped, 'Backend/pipelines')).toBe(true);
    expect(inScope(scoped, 'Backend/pipelines/globe-custom-pipeline')).toBe(true);
    expect(inScope(scoped, 'Backend/pipelines-old')).toBe(false);
    expect(inScope(scoped, 'Backend')).toBe(false);
    expect(inScope(scoped, '.')).toBe(false);
  });

  it('counts the repos of names as scope paths', () => {
    const named = { scope: [], names: [{ repo: 'Frontend/web', name: 'guard' }] };
    expect(inScope(named, 'Frontend/web/app')).toBe(true);
    expect(inScope(named, 'Backend')).toBe(false);
  });
});

describe('compareForRender', () => {
  it('orders rules, then priority, then scope specificity, then slug', () => {
    const entries = [
      entry('b-star', { scope: ['*'] }),
      entry('a-workspace'),
      entry('z-path', { scope: ['Backend'] }),
      entry('c-high', { priority: 3, scope: ['*'] }),
      entry('y-rule', { kind: 'rule', scope: ['*'] }),
      entry('a-star', { scope: ['*'] }),
    ];
    const order = entries.sort((a, b) => compareForRender(a, b, 'Backend/x')).map((item) => item.slug);
    expect(order).toEqual(['y-rule', 'c-high', 'z-path', 'a-workspace', 'a-star', 'b-star']);
  });

  it('judges specificity by the scope that matches the repo', () => {
    const wide = entry('wide', { scope: ['Other', 'workspace'] });
    const star = entry('star', { scope: ['*'] });
    expect(compareForRender(wide, star, 'Backend')).toBeLessThan(0);
    expect(compareForRender(wide, star, null)).toBeGreaterThan(0);
  });
});
