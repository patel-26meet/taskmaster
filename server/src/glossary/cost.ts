import type { BlockCost, GlossaryEntry, RuleSize } from '@taskmaster/shared';
import { CAP, renderBlock, renderEntryLine } from './render';
import { inScope } from './scope';

type Candidate = Omit<GlossaryEntry, 'status'>;

// The repos the candidate reaches: its own paths, "." for workspace, every repo named anywhere for "*", outside too.
function reposOf(entries: GlossaryEntry[], candidate: Candidate): (string | null)[] {
  const named = (entry: Candidate): string[] => [...entry.scope.filter((item) => item !== '*' && item !== 'workspace'), ...entry.names.map((name) => name.repo)];
  const repos = new Set<string>(named(candidate));
  if (candidate.scope.includes('workspace')) repos.add('.');
  const everywhere = candidate.scope.includes('*');
  if (everywhere) {
    repos.add('.');
    for (const entry of entries) for (const repo of named(entry)) repos.add(repo);
  }
  const ordered: (string | null)[] = [...repos].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return everywhere ? [...ordered, null] : ordered;
}

/** Per repo in the candidate's scope: the start block before and after it joins the glossary (it replaces the entry of its slug). */
export function blockCost(entries: GlossaryEntry[], candidate: Candidate, kbHintFor: (repo: string | null) => string | null): BlockCost[] {
  const added: GlossaryEntry = { ...candidate, status: 'active' };
  const after = [...entries.filter((entry) => entry.slug !== candidate.slug), added];
  return reposOf(entries, candidate).map((repo) => {
    const hint = kbHintFor(repo);
    const was = renderBlock(entries, repo, hint);
    const now = renderBlock(after, repo, hint);
    return {
      repo: now.repo, before: was.bytes, after: now.bytes, cap: CAP, fits: now.bytes <= CAP, inBlock: now.included.includes(candidate.slug),
      pushedOut: now.omitted.filter((slug) => !was.omitted.includes(slug) && slug !== candidate.slug),
      alreadyCut: was.omitted.filter((slug) => slug !== candidate.slug).length,
    };
  });
}

/** The active rules a session in `repo` gets, longest line first. */
export function ruleSizes(entries: GlossaryEntry[], repo: string | null): RuleSize[] {
  return entries
    .filter((entry) => entry.kind === 'rule' && entry.status === 'active' && inScope(entry, repo))
    .map((entry) => ({ slug: entry.slug, chars: renderEntryLine(entry, repo).length }))
    .sort((a, b) => b.chars - a.chars || (a.slug < b.slug ? -1 : 1));
}
