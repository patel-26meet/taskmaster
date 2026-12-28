import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { ObservationSource } from '@taskmaster/shared';
import { isSecretLikeStrict } from '../glossary/secrets';
import { listMemory } from '../sources/memory';
import { isHarnessText } from '../sources/transcript';
import type { Ledger } from '../store/ledger';
import { clip, isRecord, lastChars, oneLine, textOrNull } from '../util/values';

export const MAX_PROMPT = 600;
export const QUOTE = 200;
const DAY = 86_400_000;

export interface Candidate {
  ref: string;            // the ledger row id, or the path of a memory file
  source: ObservationSource;
  at: number; sessionId: string | null; repo: string | null;
  text: string;           // at most 600 characters
  tail: string | null;    // what the assistant said just before: the last 600 characters
}

export interface CollectDeps { ledger: Ledger; claudeHome: string; since: number; skip?: (ref: string) => boolean; }

/** The repo without a worktree below it: a session in a worktree counts for the repo it came from. */
export function baseRepo(repo: string | null): string | null {
  return repo === null ? null : (repo.split('/.claude/worktrees/')[0] ?? repo);
}

/** The project folder name of a memory file path, else null. */
export function memoryProject(path: string): string | null {
  const parent = dirname(dirname(path));
  return basename(dirname(path)) === 'memory' ? basename(parent) : null;
}

const breathe = (): Promise<void> => new Promise((done) => setImmediate(done));

/** Collects in time order. Rows are read in chunks with a pause between, so a first run over the whole ledger does not block the server. */
export async function collect(deps: CollectDeps): Promise<Candidate[]> {
  const { ledger, since } = deps;
  const skip = deps.skip ?? (() => false);
  const out: Candidate[] = [];

  // The first prompt of a session is its brief, so the earliest prompt row of every session is needed, whatever the watermark.
  const first = new Map<string, { at: number; id: string }>();
  const fresh: { ref: string; at: number; sessionId: string; repo: string | null; text: string }[] = [];
  let seen = 0;
  for (const row of ledger.scan({ event: 'prompt' })) {
    if (++seen % 2000 === 0) await breathe();
    if (row.sessionId === null || row.agentId !== null) continue;
    const known = first.get(row.sessionId);
    if (known === undefined || row.at < known.at || (row.at === known.at && row.id < known.id)) first.set(row.sessionId, { at: row.at, id: row.id });
    const text = row.payload.text;
    if (row.at < since || typeof text !== 'string') continue;
    fresh.push({ ref: row.id, at: row.at, sessionId: row.sessionId, repo: row.repo, text });
  }

  const stops = new Map<string, { at: number; text: string }[]>();
  for (const row of ledger.scan({ event: 'hook.Stop', since: since - DAY })) {
    if (++seen % 2000 === 0) await breathe();
    const text = row.payload.last_assistant_message;
    if (row.sessionId === null || row.agentId !== null || typeof text !== 'string' || text === '') continue;
    const list = stops.get(row.sessionId) ?? [];
    list.push({ at: row.at, text });
    stops.set(row.sessionId, list);
  }

  for (const item of fresh) {
    const text = item.text.trim();
    if (first.get(item.sessionId)?.id === item.ref || text === '' || text.length > MAX_PROMPT || isHarnessText(text) || isSecretLikeStrict(text) || skip(item.ref)) continue;
    const before = (stops.get(item.sessionId) ?? []).filter((stop) => stop.at <= item.at).sort((a, b) => b.at - a.at)[0];
    const tailText = before === undefined ? null : lastChars(before.text, MAX_PROMPT);
    const tail = tailText === null || isSecretLikeStrict(tailText) ? null : tailText;
    out.push({ ref: item.ref, source: 'prompt', at: item.at, sessionId: item.sessionId, repo: baseRepo(item.repo), text, tail });
  }

  await breathe();
  for (const row of ledger.scan({ event: 'decision.answered', since })) {
    const answer = row.payload.answer;
    if (!isRecord(answer) || skip(row.id)) continue;
    const denied = answer.kind === 'permission' && answer.behavior === 'deny';
    const rejected = answer.kind === 'plan' && answer.approve === false;
    const text = textOrNull(denied ? answer.message : rejected ? answer.feedback : null);
    if ((!denied && !rejected) || text === null || isSecretLikeStrict(text) || isSecretLikeStrict(clip(text, MAX_PROMPT))) continue;
    out.push({ ref: row.id, source: denied ? 'deny' : 'plan', at: row.at, sessionId: row.sessionId, repo: baseRepo(row.repo), text: clip(text, MAX_PROMPT), tail: null });
  }

  for (const file of listMemory(deps.claudeHome)) {
    if (file.updatedAt <= since || !file.name.endsWith('.md') || skip(file.path)) continue;
    const text = feedbackText(file.path);
    if (text !== null && !isSecretLikeStrict(text)) out.push({ ref: file.path, source: 'memory', at: file.updatedAt, sessionId: null, repo: null, text, tail: null });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The description and body of a memory file whose front matter says `type: feedback`, on one line; null for any other file. */
export function feedbackText(path: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (match === null || !/^\s*type:\s*["']?feedback["']?\s*$/m.test(match[1] ?? '')) return null;
  const description = /^description:\s*(.*)$/m.exec(match[1] ?? '')?.[1]?.replace(/^["']|["']$/g, '') ?? '';
  const text = oneLine(`${description} ${match[2] ?? ''}`);
  return text === '' ? null : clip(text, MAX_PROMPT);
}
