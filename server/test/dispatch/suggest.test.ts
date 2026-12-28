import type { GlossaryEntry, KbIndexEntry } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { codeTerms, namedRepos, pastModel, pastShares, suggestRepos, type SuggestInput } from '../../src/dispatch/suggest';

const REPOS = [
  { repo: 'Backend/apisvc', linked: false }, { repo: 'Frontend/webapp', linked: false }, { repo: 'Frontend/webapp-sep', linked: true },
  { repo: 'Backend/charts', linked: false }, { repo: 'Backend/client-io', linked: true }, { repo: 'Frontend/client-io', linked: false },
];

function input(over: Partial<SuggestInput> = {}): SuggestInput {
  return { text: '', parentText: '', repos: REPOS, glossary: [], notes: [], past: pastModel([], []), ticketRepos: [], familyRepos: new Map(), code: new Map(), pairs: new Map(), ...over };
}

const entry = (term: string, repo: string): GlossaryEntry => ({
  slug: term, kind: 'term', term, aliases: [], names: [{ repo, name: term }], meaning: 'm', not: null, examples: [], detail: null,
  scope: ['workspace'], priority: 0, related: [], sources: [], status: 'active', createdAt: 0, updatedAt: 0, updatedBy: 't',
});
const note = (title: string, repos: string[]): KbIndexEntry => ({ id: title, title, tags: [], repos, kind: 'gotcha', status: 'active', lastConfirmedAt: 0 });

describe('namedRepos', () => {
  it('reads a folder name with spaces, hyphens or a path, whatever the case', () => {
    expect(namedRepos('fix the Client IO upload', REPOS)).toEqual(['Frontend/client-io']);
    expect(namedRepos('see Backend/apisvc and the charts repo', REPOS)).toEqual(['Backend/apisvc', 'Backend/charts']);
  });

  it('reads the longer name first, so webapp-sep is not also webapp', () => {
    expect(namedRepos('work in webapp-sep only', REPOS)).toEqual(['Frontend/webapp-sep']);
  });

  it('gives a folder name to the main repo when a linked worktree shares it', () => {
    expect(namedRepos('client-io', REPOS)).toEqual(['Frontend/client-io']);
    expect(namedRepos('Backend/client-io', REPOS)).toEqual(['Backend/client-io']);
  });

  it('finds nothing in a text that names none', () => {
    expect(namedRepos('happy path', REPOS)).toEqual([]);
  });
});

describe('codeTerms', () => {
  it('keeps file names and snake_case or camelCase identifiers, not prose or links', () => {
    expect(codeTerms('Move is_dark_mode_enabled in routeLanes.ts, see https://x.dev/some_long_path and the Shipmentmap page'))
      .toEqual(['routeLanes.ts', 'is_dark_mode_enabled']);
  });

  it('adds the long plain words of the title', () => {
    expect(codeTerms('', 'Shipmentmap UI for the inventory')).toEqual(['shipmentmap', 'inventory']);
  });
});

describe('pastShares', () => {
  const past = [
    ...['shipmentmap filters', 'shipmentmap route lanes', 'shipmentmap badge', 'login page'].map((text) => ({ repos: ['Frontend/webapp'], text })),
    ...['kafka outbox', 'kafka retry', 'kafka consumer', 'login token'].map((text) => ({ repos: ['Backend/apisvc'], text })),
    ...Array.from({ length: 40 }, (_, i) => ({ repos: ['Backend/charts'], text: `chart bump ${String(i)}` })),
  ];
  const model = pastModel(past, REPOS.map((r) => r.repo));

  it('gives a rare word to the repo whose past work has it', () => {
    const shares = pastShares('shipmentmap kafka outage', model);
    expect(shares.get('Frontend/webapp')?.words).toEqual(['shipmentmap']);
    expect(shares.get('Backend/apisvc')?.words).toEqual(['kafka']);
    expect(shares.has('Backend/charts')).toBe(false);
  });

  it('ignores a word that fewer than three past texts of a repo have', () => {
    expect(pastShares('login', model).size).toBe(0);
  });
});

describe('suggestRepos', () => {
  it('picks nothing when there is no evidence', () => {
    expect(suggestRepos(input({ text: 'reply with the word ready' }))).toEqual({ ranked: [], picks: [] });
  });

  it('picks the repo the text names and says why', () => {
    const { picks, ranked } = suggestRepos(input({ text: 'add a No-Op badge in the webapp' }));
    expect(picks).toEqual(['Frontend/webapp']);
    expect(ranked[0]).toMatchObject({ repo: 'Frontend/webapp', why: ['named in the text'] });
  });

  it('puts the repos the ticket ran in before first, above a named one', () => {
    const { picks } = suggestRepos(input({ text: 'charts cleanup', ticketRepos: ['Backend/apisvc'] }));
    expect(picks).toEqual(['Backend/apisvc', 'Backend/charts']);
  });

  it('leaves a linked worktree out unless the text names it or the ticket ran there', () => {
    const code = new Map([['is_dark_mode_enabled', ['Frontend/webapp-sep', 'Frontend/webapp']]]);
    expect(suggestRepos(input({ text: 'webapp', code })).ranked.map((r) => r.repo)).toEqual(['Frontend/webapp']);
    expect(suggestRepos(input({ text: 'webapp-sep' })).picks).toEqual(['Frontend/webapp-sep']);
    expect(suggestRepos(input({ ticketRepos: ['Frontend/webapp-sep'] })).picks).toEqual(['Frontend/webapp-sep']);
  });

  it('weighs a code term by how few repos have it', () => {
    const code = new Map([['find_task', ['Backend/apisvc']], ['task_id', ['Backend/apisvc', 'Frontend/webapp', 'Backend/charts']], ['FindTaskV2', ['Backend/apisvc']]]);
    const { picks, ranked } = suggestRepos(input({ code }));
    expect(picks).toEqual(['Backend/apisvc']);
    expect(ranked.map((r) => [r.repo, r.score])).toEqual([['Backend/apisvc', 7], ['Backend/charts', 1], ['Frontend/webapp', 1]]);
    expect(ranked[0]?.why).toEqual(['code has find_task, FindTaskV2, task_id']);
  });

  it('follows the parent ticket: the repo it names, and the share of the family that ran in each', () => {
    const family = new Map([['Backend/apisvc', 1], ['Backend/charts', 0.2]]);
    const { picks, ranked } = suggestRepos(input({ text: 'Slice 4: waiters', parentText: 'Admission semaphore in apisvc', familyRepos: family }));
    expect(picks).toEqual(['Backend/apisvc']);
    expect(ranked.map((r) => [r.repo, r.score, r.why])).toEqual([
      ['Backend/apisvc', 14, ['its parent or sibling tickets ran here', 'named in the parent ticket']],
      ['Backend/charts', 1.6, ['its parent or sibling tickets ran here']],
    ]);
  });

  it('adds a second repo more readily when tickets of the first often ran in it too', () => {
    const code = new Map([['a_term', ['Frontend/webapp']], ['b_term', ['Frontend/webapp']]]);
    const base = { ticketRepos: ['Backend/apisvc'], code };
    expect(suggestRepos(input(base)).picks).toEqual(['Backend/apisvc']);
    const pairs = new Map([['Backend/apisvc', new Map([['Frontend/webapp', 0.5]])]]);
    expect(suggestRepos(input({ ...base, pairs })).picks).toEqual(['Backend/apisvc', 'Frontend/webapp']);
  });

  it('counts glossary terms scoped to a repo and notes about it, neither enough alone to pick', () => {
    const { picks, ranked } = suggestRepos(input({
      text: 'the queue is stuck on prod deploy rollout',
      glossary: [entry('queue', 'Backend/apisvc'), { ...entry('stuck', 'Backend/apisvc'), kind: 'rule' }],
      notes: [note('prod deploy rollout fails', ['Backend/apisvc']), note('prod deploy rollout everywhere', ['*']), note('deploy only', ['Backend/apisvc'])],
    }));
    expect(picks).toEqual([]);
    expect(ranked).toEqual([{ repo: 'Backend/apisvc', score: 3, why: ['glossary: queue', '1 knowledge-base note'] }]);
  });

  it('picks at most three repos', () => {
    expect(suggestRepos(input({ text: 'apisvc webapp charts client-io' })).picks).toHaveLength(3);
  });
});
