import type { GlossaryEntry, GlossaryMatch, GlossaryRender } from '@taskmaster/shared';
import { renderEntryLine, repoLabel } from '@taskmaster/shared';
import { compareForRender, inScope, specificity } from './scope';

export { renderEntryLine };

// bytes and CAP count UTF-16 code units (JS length); Python must use len(s.encode('utf-16-le')) // 2.
export const CAP = 9_500;

const CLI = 'node /Users/meet/workspace/meet-taskmaster/server/bin/taskmaster.js';

const MIN_START_PRIORITY = 2;

// A session starts with the rules, the * terms and the terms of priority 2 or more; the rest come per prompt.
export const atStart = (entry: GlossaryEntry): boolean => entry.kind === 'rule' || entry.scope.includes('*') || entry.priority >= MIN_START_PRIORITY;

interface Parts { rules: string[]; terms: string[]; omitted: number; kbHint: string | null; label: string; }

function build(parts: Parts, termCount: number): string {
  const lines = parts.terms.slice(0, termCount);
  const marker = parts.omitted > 0 ? [`[taskmaster: ${parts.omitted} entries omitted; the board shows which]`] : [];
  const kb = parts.kbHint === null ? [] : parts.kbHint.replace(/\n+$/, '').split('\n');
  const sections: string[][] = [];
  if (parts.rules.length > 0) sections.push(['## Standing rules', ...parts.rules]);
  if (lines.length + marker.length > 0) sections.push(['## Terms', ...lines, ...marker]);
  if (parts.kbHint !== null) sections.push(['## Knowledge base', ...kb]);
  const count = parts.rules.length + lines.length;
  if (sections.length === 0) return '';
  const head = [
    `# Meet's vocabulary (taskmaster glossary, ${count} entries for ${parts.label})`,
    `Meet owns these. Use the words as defined; propose a new one with \`${CLI} vocab propose\`.`,
  ];
  return [head, ...sections].map((section) => section.join('\n')).join('\n\n') + '\n';
}

export function renderBlock(entries: GlossaryEntry[], repo: string | null, kbHintGiven: string | null): GlossaryRender {
  const kbHint = kbHintGiven === null || kbHintGiven.trim() === '' ? null : kbHintGiven;
  const shown = entries.filter((entry) => entry.status === 'active' && inScope(entry, repo) && atStart(entry)).sort((a, b) => compareForRender(a, b, repo));
  const rules = shown.filter((entry) => entry.kind === 'rule');
  const terms = shown.filter((entry) => entry.kind !== 'rule');
  const base = { rules: rules.map((entry) => renderEntryLine(entry, repo)), kbHint, label: repoLabel(repo) };
  const lines = terms.map((entry) => renderEntryLine(entry, repo));
  let fit = 0;
  while (fit < terms.length) {
    const next = build({ ...base, terms: lines, omitted: terms.length - fit - 1 }, fit + 1);
    if (next.length > CAP) break;
    fit += 1;
  }
  const block = build({ ...base, terms: lines, omitted: terms.length - fit }, fit);
  const omitted = terms.slice(fit).map((entry) => entry.slug);
  return {
    repo: repo ?? '', block, bytes: block.length, included: [...rules, ...terms.slice(0, fit)].map((entry) => entry.slug), omitted,
    overCap: omitted.length > 0 || block.length > CAP,
  };
}

interface Candidate { text: string; entry: GlossaryEntry; }

export function tryText(entries: GlossaryEntry[], text: string, repo: string | null): GlossaryMatch[] {
  const candidates: Candidate[] = [];
  for (const entry of entries) {
    if (entry.status !== 'active' || !inScope(entry, repo)) continue;
    for (const word of [entry.term, ...entry.aliases, ...entry.names.map((name) => name.name)]) candidates.push({ text: word, entry });
  }
  candidates.sort((a, b) => b.text.length - a.text.length);
  const found: GlossaryMatch[] = [];
  for (const { text: word, entry } of candidates) {
    const pattern = new RegExp(`(?<![A-Za-z0-9_])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'gi');
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (found.some((other) => start < other.end && other.start < end && (other.start !== start || other.end !== end))) continue;
      if (found.some((other) => other.slug === entry.slug && other.start === start && other.end === end)) continue;
      found.push({ slug: entry.slug, term: entry.term, word: match[0], start, end, infer: entry.examples[0]?.infer ?? entry.meaning });
    }
  }
  const rank = new Map(entries.map((entry) => [entry.slug, specificity(entry, repo)]));
  return found.sort((a, b) => a.start - b.start || b.end - a.end || (rank.get(b.slug) ?? 0) - (rank.get(a.slug) ?? 0) || (a.slug < b.slug ? -1 : 1));
}
