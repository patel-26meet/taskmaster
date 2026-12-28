import { basename } from 'node:path';
import type { GlossaryEntry, GlossaryExample, GlossaryName, GlossaryProposal } from '@taskmaster/shared';
import { isRecord, numberOrNull, textOrNull } from '../util/values';

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const PROPOSAL_FILE = /^(.+)-[0-9A-HJKMNP-TV-Z]{26}$/;

type Fields = Omit<GlossaryEntry, 'status'>;

function line(value: unknown, name: string): string | { error: string } {
  if (typeof value !== 'string' || value.trim() === '') return { error: `${name} must be a non-empty string` };
  if (/[\r\n]/.test(value)) return { error: `${name} must be one line` };
  return value.trim();
}

function pathItem(value: unknown, name: string): string | { error: string } {
  if (typeof value !== 'string' || value === '') return { error: `${name} is empty` };
  if (value !== value.trim()) return { error: `${name} "${value}" has surrounding whitespace` };
  if (value.startsWith('/')) return { error: `${name} "${value}" is absolute` };
  if (value.startsWith('./') || value.endsWith('/')) return { error: `${name} "${value}" must not start with ./ or end with /` };
  return value;
}

function lines(value: unknown, name: string): string[] | { error: string } {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return { error: `${name} must be a list` };
  const out: string[] = [];
  for (const item of value) {
    const one = line(item, `${name} item`);
    if (typeof one !== 'string') return one;
    out.push(one);
  }
  return out;
}

function optionalLine(value: unknown, name: string): string | null | { error: string } {
  if (value === undefined || value === null) return null;
  return line(value, name);
}

function fields(raw: unknown, slugOfFile: string): { fields: Fields; status: unknown } | { error: string } {
  if (!isRecord(raw)) return { error: 'not an object' };
  const slug = textOrNull(raw.slug);
  if (slug === null) return { error: 'missing slug' };
  if (!SLUG.test(slug)) return { error: `bad slug "${slug}"` };
  if (slug !== slugOfFile) return { error: `slug "${slug}" does not match the file name` };
  if (textOrNull(raw.term) === null) return { error: 'missing term' };
  if (textOrNull(raw.meaning) === null) return { error: 'missing meaning' };
  const kind = raw.kind === undefined ? 'term' : raw.kind;
  if (kind !== 'term' && kind !== 'rule') return { error: 'kind must be term or rule' };
  const term = line(raw.term, 'term');
  const meaning = line(raw.meaning, 'meaning');
  const aliases = lines(raw.aliases, 'aliases');
  const not = optionalLine(raw.not, 'not');
  for (const bad of [term, meaning, aliases, not]) if (typeof bad === 'object' && bad !== null && 'error' in bad) return bad;
  const names: GlossaryName[] = [];
  for (const item of raw.names === undefined ? [] : Array.isArray(raw.names) ? raw.names : [null]) {
    const repo = isRecord(item) ? pathItem(item.repo, 'names repo') : { error: 'names item must be { repo, name }' };
    const name = isRecord(item) ? line(item.name, 'names name') : repo;
    if (typeof repo !== 'string') return repo;
    if (typeof name !== 'string') return name;
    names.push({ repo, name });
  }
  const examples: GlossaryExample[] = [];
  for (const item of raw.examples === undefined ? [] : Array.isArray(raw.examples) ? raw.examples : [null]) {
    const say = isRecord(item) ? line(item.say, 'example say') : { error: 'example must be { say, infer }' };
    const infer = isRecord(item) ? line(item.infer, 'example infer') : say;
    if (typeof say !== 'string') return say;
    if (typeof infer !== 'string') return infer;
    examples.push({ say, infer });
  }
  let scope: string[] = [];
  if (raw.scope !== undefined) {
    if (!Array.isArray(raw.scope)) return { error: 'scope must be a list' };
    for (const item of raw.scope) {
      const one = pathItem(item, 'scope item');
      if (typeof one !== 'string') return one;
      scope.push(one);
    }
  }
  if (scope.length === 0) scope = [kind === 'rule' ? '*' : 'workspace'];
  const related = lines(raw.related, 'related');
  const sources = lines(raw.sources, 'sources');
  for (const bad of [related, sources]) if (!Array.isArray(bad)) return bad;
  return {
    status: raw.status,
    fields: {
      slug, kind, term: term as string, aliases: aliases as string[], names, meaning: meaning as string, not: not as string | null,
      examples, detail: textOrNull(raw.detail), scope, priority: numberOrNull(raw.priority) ?? 0,
      related: related as string[], sources: sources as string[],
      createdAt: numberOrNull(raw.createdAt) ?? 0, updatedAt: numberOrNull(raw.updatedAt) ?? 0, updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : '',
    },
  };
}

export function parseEntry(raw: unknown, file: string): { entry: GlossaryEntry } | { error: string } {
  const parsed = fields(raw, basename(file, '.json'));
  if ('error' in parsed) return parsed;
  if (parsed.status !== undefined && parsed.status !== 'active' && parsed.status !== 'retired') return { error: 'status must be active or retired' };
  return { entry: { ...parsed.fields, status: parsed.status === 'retired' ? 'retired' : 'active' } };
}

export function parseProposal(raw: unknown, file: string): { proposal: GlossaryProposal } | { error: string } {
  const name = basename(file, '.json');
  const slug = PROPOSAL_FILE.exec(name)?.[1];
  if (slug === undefined) return { error: 'proposal file name must be <slug>-<ulid>.json' };
  const parsed = fields(raw, slug);
  if ('error' in parsed) return parsed;
  const source = raw as Record<string, unknown>;
  const by = isRecord(source.proposedBy) ? source.proposedBy : {};
  return {
    proposal: {
      ...parsed.fields, status: 'proposed', file: basename(file),
      proposedBy: { sessionId: textOrNull(by.sessionId), repo: textOrNull(by.repo), agentType: textOrNull(by.agentType), model: textOrNull(by.model) },
      proposedAt: numberOrNull(source.proposedAt) ?? 0, evidence: textOrNull(source.evidence),
      ...(textOrNull(source.lesson) === null ? {} : { lesson: textOrNull(source.lesson) as string }),
    },
  };
}
