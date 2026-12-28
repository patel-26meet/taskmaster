import { basename } from 'node:path';
import type { KbKind, KbNote } from '@taskmaster/shared';
import { isRecord, numberOrNull, textOrNull } from '../util/values';

export const KB_KINDS: readonly KbKind[] = ['gotcha', 'fact', 'decision', 'temp'];

function strings(value: unknown, name: string): string[] | { error: string } {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) return { error: `${name} must be a list of non-empty strings` };
  return value.map((item: string) => item.trim());
}

export function parseNote(raw: unknown, file: string): { note: KbNote } | { error: string } {
  if (!isRecord(raw)) return { error: 'not an object' };
  const id = textOrNull(raw.id);
  if (id === null) return { error: 'missing id' };
  if (id !== basename(file, '.json')) return { error: `id "${id}" does not match the file name` };
  const title = textOrNull(raw.title);
  if (title === null) return { error: 'missing title' };
  const body = textOrNull(raw.body);
  if (body === null) return { error: 'missing body' };
  const kind = raw.kind;
  if (typeof kind !== 'string' || !KB_KINDS.includes(kind as KbKind)) return { error: `kind must be one of ${KB_KINDS.join(', ')}` };
  const why = textOrNull(raw.why);
  if (kind === 'gotcha' && why === null) return { error: 'why is required for a gotcha' };
  const when = isRecord(raw.when) ? raw.when : {};
  const repos = strings(when.repos, 'when.repos');
  if (!Array.isArray(repos)) return repos;
  if (repos.length === 0) return { error: 'when.repos must be a non-empty list of strings' };
  const tags = strings(raw.tags, 'tags');
  if (!Array.isArray(tags)) return tags;
  const status = raw.status === undefined ? 'active' : raw.status;
  if (status !== 'active' && status !== 'retired' && status !== 'promoted') return { error: 'status must be active, retired or promoted' };
  const by = isRecord(raw.createdBy) ? raw.createdBy : {};
  const createdAt = numberOrNull(raw.createdAt) ?? 0;
  const confirmations = (Array.isArray(raw.confirmations) ? raw.confirmations : []).filter(isRecord)
    .map((item) => ({ at: numberOrNull(item.at) ?? 0, sessionId: textOrNull(item.sessionId) }));
  const history = (Array.isArray(raw.history) ? raw.history : []).filter(isRecord)
    .map((item) => ({ at: numberOrNull(item.at) ?? 0, by: typeof item.by === 'string' ? item.by : '', change: typeof item.change === 'string' ? item.change : '' }));
  return {
    note: {
      id, title, kind: kind as KbKind, when: { repos, moment: textOrNull(when.moment) }, body, why, verify: textOrNull(raw.verify), tags, status,
      createdBy: { sessionId: textOrNull(by.sessionId), repo: textOrNull(by.repo), agentType: textOrNull(by.agentType), model: textOrNull(by.model) },
      createdAt, updatedAt: numberOrNull(raw.updatedAt) ?? createdAt, lastConfirmedAt: numberOrNull(raw.lastConfirmedAt) ?? createdAt,
      confirmations, history,
    },
  };
}
