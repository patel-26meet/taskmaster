import type { CriteriaLine } from '@taskmaster/shared';

const MARKER = /^(?:[-*]|\d+\.)[ \t]+(.*)$/;
const VERDICT = /^(not met|met):[ \t]*([\s\S]*)$/i;

export function listItems(text: string): string[] {
  const items: string[][] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = MARKER.exec(line);
    if (m !== null) items.push([m[1]!.trimEnd()]);
    else if (/^\s+\S/.test(line) && items.length > 0) items[items.length - 1]!.push(line.trim());
  }
  return items.map((lines) => lines.join('\n'));
}

export function criteriaLines(text: string): CriteriaLine[] {
  const out: CriteriaLine[] = [];
  for (const item of listItems(text)) {
    const m = VERDICT.exec(item);
    if (m !== null) out.push({ met: m[1]!.toLowerCase() === 'met', text: m[2]!.trim() });
  }
  return out;
}

export function successCriteria(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##[ \t]+success criteria[ \t]*$/i.test(l));
  if (start < 0) return [];
  let end = lines.findIndex((l, i) => i > start && /^##[ \t]/.test(l));
  if (end < 0) end = lines.length;
  return listItems(lines.slice(start + 1, end).join('\n'));
}

export function hasCriteriaHeading(plain: string): boolean {
  return plain.split(/\r?\n/).some((l) => /^\s*success criteria\s*:?\s*$/i.test(l));
}
