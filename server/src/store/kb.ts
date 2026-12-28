import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GlossaryProposal, KbIndex, KbKind, KbNote, KbSearchHit } from '@taskmaster/shared';
import { monotonicFactory } from 'ulid';
import { indexEntry, repoMatches, search } from '../kb/search';
import { parseNote } from '../kb/validate';
import { oneLine } from '../util/values';
import type { GlossaryStore } from './glossary';
import type { Ledger } from './ledger';

export interface KbStoreDeps { dir: string; ledger: Ledger; glossary?: GlossaryStore; now?: () => number; }

export class KbValidationError extends Error {}

type NewNote = Omit<KbNote, 'id' | 'createdAt' | 'updatedAt' | 'lastConfirmedAt' | 'confirmations' | 'history' | 'status'>;
type Patch = Partial<Pick<KbNote, 'title' | 'body' | 'why' | 'verify' | 'tags' | 'when' | 'kind'>>;

const STALE_MS = 60 * 86_400_000;
const SLUG_MAX = 48;
const PROMOTED_TO = 'promotedTo: ';

export function slugOf(title: string, id: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_MAX).replace(/-+$/, '');
  return slug === '' ? `note-${id.toLowerCase()}` : slug;
}

// The proposal file a note is still waiting on: the last promotedTo with no promoted/rejected entry after it.
function pendingFile(note: KbNote): string | null {
  let file: string | null = null;
  for (const item of note.history) {
    if (item.change.startsWith(PROMOTED_TO)) file = item.change.slice(PROMOTED_TO.length);
    else if (item.change.startsWith('promoted: ') || item.change.startsWith('promotion rejected: ')) file = null;
  }
  return file;
}

export class KbStore extends EventEmitter<{ changed: [{ notes: KbNote[] }] }> {
  readonly invalid: { file: string; error: string }[] = [];
  readonly #dir: string;
  readonly #ledger: Ledger;
  readonly #now: () => number;
  readonly #nextUlid = monotonicFactory();
  readonly #watched = new Set<GlossaryStore>();
  readonly #reported = new Set<string>();
  #notes = new Map<string, KbNote>();
  #builtAt: number | null = null;

  constructor(deps: KbStoreDeps) {
    super();
    this.#dir = deps.dir;
    this.#ledger = deps.ledger;
    this.#now = deps.now ?? Date.now;
    if (deps.glossary !== undefined) this.#watch(deps.glossary);
  }

  load(): void {
    this.invalid.length = 0;
    this.#notes = new Map();
    for (const name of this.#jsonFiles()) {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(join(this.#dir, name), 'utf8'));
      } catch (error) {
        this.#skip(name, `not JSON: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const parsed = parseNote(raw, name);
      if ('error' in parsed) this.#skip(name, parsed.error);
      else this.#notes.set(parsed.note.id, parsed.note);
    }
    for (const glossary of this.#watched) if (glossary.loaded) this.#resolvePromotions(glossary);
    try {
      this.writeIndex();
    } catch (error) {
      this.#skip('index.json', `cannot write: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  reload(): void {
    const before = JSON.stringify([this.#snapshot(), this.invalid]);
    this.load();
    if (JSON.stringify([this.#snapshot(), this.invalid]) !== before) this.#changed();
  }

  list(opts: { repo?: string | null; kind?: KbKind; status?: KbNote['status']; since?: number } = {}): KbNote[] {
    return [...this.#notes.values()]
      .filter((note) => (opts.repo === undefined || repoMatches(note.when.repos, opts.repo))
        && (opts.kind === undefined || note.kind === opts.kind)
        && (opts.status === undefined || note.status === opts.status)
        && (opts.since === undefined || note.updatedAt >= opts.since))
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  }

  get(id: string): KbNote | null {
    return this.#notes.get(id) ?? null;
  }

  add(input: NewNote): KbNote {
    const at = this.#now();
    const id = this.#nextUlid(at);
    const note = this.#valid({ ...input, id, status: 'active', createdAt: at, updatedAt: at, lastConfirmedAt: at, confirmations: [], history: [] });
    this.#save(note);
    this.#log('kb.written', note, { id, title: note.title, kind: note.kind, repos: note.when.repos }, at);
    this.#changed();
    return note;
  }

  update(id: string, patch: Patch, by: string): KbNote {
    const existing = this.#need(id);
    const at = this.#now();
    const fields = Object.keys(patch).filter((key) => patch[key as keyof Patch] !== undefined);
    const note = this.#valid({
      ...existing, ...patch, updatedAt: at,
      history: [...existing.history, { at, by, change: `updated: ${fields.join(', ')}` }],
    });
    this.#save(note);
    this.#log('kb.updated', note, { id, by, fields }, at);
    this.#changed();
    return note;
  }

  confirm(id: string, sessionId: string | null): KbNote {
    const existing = this.#need(id);
    const at = this.#now();
    const note = { ...existing, lastConfirmedAt: at, confirmations: [...existing.confirmations, { at, sessionId }] };
    this.#save(note);
    this.#log('kb.confirmed', note, { id, sessionId }, at, sessionId);
    this.#changed();
    return note;
  }

  retire(id: string, by: string): KbNote {
    const existing = this.#need(id);
    const at = this.#now();
    const note: KbNote = { ...existing, status: 'retired', updatedAt: at, history: [...existing.history, { at, by, change: 'retired' }] };
    this.#save(note);
    this.#log('kb.retired', note, { id, by }, at);
    this.#changed();
    return note;
  }

  promote(id: string, glossary: GlossaryStore, by: string): GlossaryProposal {
    const existing = this.#need(id);
    if (existing.status !== 'active') throw new Error(`note ${id} is ${existing.status}, not active`);
    if (pendingFile(existing) !== null) throw new KbValidationError(`note ${id} already has a pending promotion`);
    const slug = slugOf(existing.title, id);
    if (glossary.get(slug) !== null) throw new KbValidationError(`glossary entry "${slug}" already exists`);
    this.#watch(glossary);
    const proposal = glossary.propose({
      slug, kind: 'term', term: oneLine(existing.title), aliases: [], names: [], meaning: oneLine(existing.body), not: null, examples: [], detail: null,
      scope: existing.when.repos, priority: 0, related: [], sources: [], createdAt: 0, updatedAt: 0, updatedBy: by,
      proposedBy: existing.createdBy, evidence: existing.why,
    });
    const at = this.#now();
    const note: KbNote = { ...existing, updatedAt: at, history: [...existing.history, { at, by, change: `${PROMOTED_TO}${proposal.file}` }] };
    this.#save(note);
    this.#log('kb.promoted', note, { id, by, slug, file: proposal.file }, at);
    this.#changed();
    return proposal;
  }

  index(): KbIndex {
    return { v: 1, builtAt: this.#builtAt ?? this.#now(), notes: [...this.#notes.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(indexEntry) };
  }

  // The file keeps its builtAt while its notes are unchanged, so a start-up does not dirty a tracked index.json.
  writeIndex(): void {
    const file = join(this.#dir, 'index.json');
    const next = this.index();
    try {
      const old = JSON.parse(readFileSync(file, 'utf8')) as KbIndex;
      if (typeof old.builtAt === 'number' && JSON.stringify(old.notes) === JSON.stringify(next.notes)) {
        this.#builtAt = old.builtAt;
        return;
      }
    } catch { /* no usable index yet: write one */ }
    this.#builtAt = this.#now();
    this.#write(file, { ...next, builtAt: this.#builtAt });
  }

  search(query: string, opts: { repo?: string | null; limit?: number } = {}): KbSearchHit[] {
    return search([...this.#notes.values()], query, opts);
  }

  staleBefore(now: number): number {
    return now - STALE_MS;
  }

  #need(id: string): KbNote {
    const note = this.#notes.get(id);
    if (note === undefined) throw new Error(`no note ${id}`);
    return note;
  }

  #valid(candidate: KbNote): KbNote {
    const parsed = parseNote(candidate, `${candidate.id}.json`);
    if ('error' in parsed) throw new KbValidationError(parsed.error);
    return parsed.note;
  }

  #watch(glossary: GlossaryStore): void {
    if (this.#watched.has(glossary)) return;
    this.#watched.add(glossary);
    glossary.on('changed', () => { if (this.#resolvePromotions(glossary)) this.#changed(); });
  }

  #resolvePromotions(glossary: GlossaryStore): boolean {
    const open = new Set(glossary.proposals().map((proposal) => proposal.file));
    let moved = false;
    for (const note of [...this.#notes.values()]) {
      const file = note.status === 'active' ? pendingFile(note) : null;
      if (file === null || open.has(file)) continue;
      const slug = file.replace(/-[0-9A-HJKMNP-TV-Z]{26}\.json$/, '');
      const at = this.#now();
      const promoted = glossary.get(slug) !== null;
      const change = promoted ? `promoted: ${slug}` : `promotion rejected: ${file}`;
      const next: KbNote = { ...note, status: promoted ? 'promoted' : 'active', updatedAt: at, history: [...note.history, { at, by: 'glossary', change }] };
      this.#save(next);
      this.#log('kb.updated', next, { id: note.id, by: 'glossary', change }, at);
      moved = true;
    }
    return moved;
  }

  #snapshot(): { notes: KbNote[] } {
    return { notes: this.list() };
  }

  #changed(): void {
    this.emit('changed', this.#snapshot());
  }

  #save(note: KbNote): void {
    this.#write(join(this.#dir, `${note.id}.json`), note);
    this.#notes.set(note.id, note);
    this.writeIndex();
  }

  #log(event: string, note: KbNote, payload: Record<string, unknown>, at: number, sessionId: string | null = note.createdBy.sessionId): void {
    this.#ledger.append({ event, sessionId, repo: note.createdBy.repo, agentId: null, agentType: note.createdBy.agentType, cliVersion: null, payload, at });
  }

  #skip(file: string, error: string): void {
    this.invalid.push({ file, error });
    const key = `${file}\0${error}`;
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    console.error(`taskmaster: skipped kb file ${file}: ${error}`);
  }

  #write(file: string, value: unknown): void {
    mkdirSync(this.#dir, { recursive: true });
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temporary, file);
  }

  #jsonFiles(): string[] {
    if (!existsSync(this.#dir)) return [];
    try {
      return readdirSync(this.#dir, { withFileTypes: true }).filter((item) => item.isFile() && item.name.endsWith('.json') && item.name !== 'index.json').map((item) => item.name).sort();
    } catch (error) {
      this.#skip('.', `cannot read directory: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }
}
