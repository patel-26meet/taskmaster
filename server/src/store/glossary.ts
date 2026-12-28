import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GlossaryEntry, GlossaryKind, GlossaryMatch, GlossaryProposal, GlossaryRender } from '@taskmaster/shared';
import { monotonicFactory } from 'ulid';
import { renderBlock, tryText } from '../glossary/render';
import { inScope } from '../glossary/scope';
import { parseEntry, parseProposal } from '../glossary/validate';
import type { Ledger } from './ledger';

export interface GlossaryStoreDeps { dir: string; ledger: Ledger; workspaceRoot: string; now?: () => number; }

type Changed = { entries: GlossaryEntry[]; proposals: GlossaryProposal[] };

const isEmpty = (value: unknown): boolean => value === null || value === 0 || (Array.isArray(value) && value.length === 0);

/** The fields of `existing` that `proposed` leaves empty; the scope the parser fills in for an empty one counts as empty. */
function keepWhenEmpty(proposed: Pick<GlossaryEntry, 'kind' | 'not' | 'examples' | 'aliases' | 'names' | 'detail' | 'priority' | 'scope' | 'related' | 'sources'>, existing: GlossaryEntry): Partial<GlossaryEntry> {
  const kept: Partial<GlossaryEntry> = {};
  for (const key of ['not', 'examples', 'aliases', 'names', 'detail', 'priority', 'scope', 'related', 'sources'] as const) {
    const emptyScope = key === 'scope' && proposed.scope.length === 1 && proposed.scope[0] === (proposed.kind === 'rule' ? '*' : 'workspace');
    if (emptyScope || isEmpty(proposed[key])) Object.assign(kept, { [key]: existing[key] });
  }
  return kept;
}

export class GlossaryStore extends EventEmitter<{ changed: [Changed] }> {
  readonly invalid: { file: string; error: string }[] = [];
  readonly #dir: string;
  readonly #ledger: Ledger;
  readonly #now: () => number;
  readonly #nextUlid = monotonicFactory();
  #entries = new Map<string, GlossaryEntry>();
  #proposals = new Map<string, GlossaryProposal>();
  readonly #reported = new Set<string>();
  #loaded = false;

  constructor(deps: GlossaryStoreDeps) {
    super();
    this.#dir = deps.dir;
    this.#ledger = deps.ledger;
    this.#now = deps.now ?? Date.now;
  }

  get loaded(): boolean {
    return this.#loaded;
  }

  load(): void {
    this.#loaded = true;
    this.invalid.length = 0;
    this.#entries = new Map();
    this.#proposals = new Map();
    for (const name of this.#jsonFiles(this.#dir)) {
      const parsed = this.#read(join(this.#dir, name), name, parseEntry);
      if (parsed !== null) this.#entries.set(parsed.entry.slug, parsed.entry);
    }
    for (const name of this.#jsonFiles(join(this.#dir, 'proposals'))) {
      const parsed = this.#read(join(this.#dir, 'proposals', name), `proposals/${name}`, parseProposal);
      if (parsed !== null) this.#proposals.set(parsed.proposal.file, parsed.proposal);
    }
  }

  list(opts: { repo?: string | null; kind?: GlossaryKind; includeRetired?: boolean } = {}): GlossaryEntry[] {
    return [...this.#entries.values()]
      .filter((entry) => (opts.includeRetired === true || entry.status === 'active')
        && (opts.kind === undefined || entry.kind === opts.kind)
        && (opts.repo === undefined || inScope(entry, opts.repo)))
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  }

  get(slug: string): GlossaryEntry | null {
    return this.#entries.get(slug) ?? null;
  }

  put(entry: GlossaryEntry, by: string): GlossaryEntry {
    const stored = this.#store(entry, by);
    this.#ledger.append(this.#row('glossary.updated', { slug: stored.slug, by, status: stored.status, entry: stored }));
    this.#changed();
    return stored;
  }

  retire(slug: string, by: string): GlossaryEntry | null {
    const existing = this.#entries.get(slug);
    if (existing === undefined) return null;
    const stored = this.#store({ ...existing, status: 'retired' }, by);
    this.#ledger.append(this.#row('glossary.updated', { slug, by, status: 'retired', entry: stored }));
    this.#changed();
    return stored;
  }

  proposals(): GlossaryProposal[] {
    return [...this.#proposals.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  }

  propose(input: Omit<GlossaryProposal, 'file' | 'status' | 'proposedAt'>, at?: number): GlossaryProposal {
    const proposedAt = at ?? this.#now();
    const file = `${input.slug}-${this.#nextUlid(proposedAt)}.json`;
    const candidate = { ...input, status: 'proposed', file, proposedAt };
    const parsed = parseProposal(candidate, file);
    if ('error' in parsed) throw new Error(parsed.error);
    this.#write(join(this.#dir, 'proposals', file), parsed.proposal);
    this.#proposals.set(file, parsed.proposal);
    const by = parsed.proposal.proposedBy;
    this.#ledger.append({
      ...this.#row('glossary.proposed', { slug: input.slug, term: parsed.proposal.term, file, proposedBy: by, evidence: parsed.proposal.evidence }, proposedAt),
      sessionId: by.sessionId, repo: by.repo, agentType: by.agentType,
    });
    this.#changed();
    return parsed.proposal;
  }

  approve(file: string, edits: Partial<GlossaryEntry> | null, by: string): GlossaryEntry {
    const proposal = this.#proposals.get(file);
    if (proposal === undefined) throw new Error(`no proposal ${file}`);
    const { file: _file, proposedBy: _by, proposedAt: _at, evidence: _evidence, ...fields } = proposal;
    const existing = this.#entries.get(proposal.slug);
    const kept = existing === undefined ? {} : keepWhenEmpty(fields, existing);
    const merged = { ...fields, ...kept, ...edits, slug: proposal.slug, status: 'active' as const, createdAt: existing?.createdAt ?? 0 };
    const stored = this.#store(merged, by);
    rmSync(join(this.#dir, 'proposals', file), { force: true });
    this.#proposals.delete(file);
    this.#ledger.append(this.#row('glossary.approved', { slug: stored.slug, file, by, updatedExisting: existing !== undefined, edited: edits !== null, entry: stored }));
    this.#changed();
    return stored;
  }

  reject(file: string, by: string, reason: string | null): void {
    const proposal = this.#proposals.get(file);
    if (proposal === undefined) throw new Error(`no proposal ${file}`);
    rmSync(join(this.#dir, 'proposals', file), { force: true });
    this.#proposals.delete(file);
    this.#ledger.append(this.#row('glossary.rejected', { slug: proposal.slug, file, by, reason }));
    this.#changed();
  }

  render(repo: string | null, kbHint: string | null): GlossaryRender {
    return renderBlock(this.list(), repo, kbHint);
  }

  renderAll(kbHintFor: (repo: string | null) => string | null): GlossaryRender[] {
    const repos = new Set<string>(['.']);
    for (const entry of this.list()) {
      for (const item of [...entry.scope, ...entry.names.map((name) => name.repo)]) if (item !== '*' && item !== 'workspace') repos.add(item);
    }
    const ordered: (string | null)[] = [...[...repos].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), null];
    return ordered.map((repo) => this.render(repo, kbHintFor(repo)));
  }

  try(text: string, repo: string | null): GlossaryMatch[] {
    return tryText(this.list(), text, repo);
  }

  reload(): void {
    const before = JSON.stringify([this.#snapshot(), this.invalid]);
    this.load();
    if (JSON.stringify([this.#snapshot(), this.invalid]) !== before) this.#changed();
  }

  #skip(file: string, error: string): void {
    this.invalid.push({ file, error });
    const key = `${file}\0${error}`;
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    console.error(`taskmaster: skipped glossary file ${file}: ${error}`);
  }

  #snapshot(): Changed {
    return { entries: this.list({ includeRetired: true }), proposals: this.proposals() };
  }

  #changed(): void {
    this.emit('changed', this.#snapshot());
  }

  #store(entry: GlossaryEntry, by: string): GlossaryEntry {
    const now = this.#now();
    const existing = this.#entries.get(entry.slug);
    const candidate = { ...entry, createdAt: existing?.createdAt ?? (entry.createdAt > 0 ? entry.createdAt : now), updatedAt: now, updatedBy: by };
    const parsed = parseEntry(candidate, `${entry.slug}.json`);
    if ('error' in parsed) throw new Error(parsed.error);
    this.#write(join(this.#dir, `${entry.slug}.json`), parsed.entry);
    this.#entries.set(parsed.entry.slug, parsed.entry);
    return parsed.entry;
  }

  #row(event: string, payload: Record<string, unknown>, at?: number) {
    return { event, sessionId: null, repo: null, agentId: null, agentType: null, cliVersion: null, payload, ...(at === undefined ? {} : { at }) };
  }

  #write(file: string, value: unknown): void {
    mkdirSync(join(file, '..'), { recursive: true });
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temporary, file);
  }

  #jsonFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir, { withFileTypes: true }).filter((item) => item.isFile() && item.name.endsWith('.json')).map((item) => item.name).sort();
    } catch (error) {
      this.#skip(dir === this.#dir ? '.' : 'proposals', `cannot read directory: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  #read<T>(path: string, shown: string, parse: (raw: unknown, file: string) => T | { error: string }): T | null {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      this.#skip(shown, `not JSON: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    const parsed = parse(raw, shown);
    if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
      this.#skip(shown, String((parsed as { error: string }).error));
      return null;
    }
    return parsed;
  }
}
