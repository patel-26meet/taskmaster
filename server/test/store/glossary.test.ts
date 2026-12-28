import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GlossaryEntry, GlossaryProposal } from '@taskmaster/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlossaryStore } from '../../src/store/glossary';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-glossary-');

function setup() {
  const root = tempDir();
  const dir = join(root, 'glossary');
  const ledger = new Ledger(join(root, 'ledger'));
  let clock = 1_800_000_000_000;
  const store = new GlossaryStore({ dir, ledger, workspaceRoot: root, now: () => (clock += 1000) });
  const events = () => ledger.query({}).map((row) => row.event).sort();
  return { root, dir, ledger, store, events };
}

function entry(slug: string, over: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    slug, kind: 'term', term: slug, aliases: [], names: [], meaning: `meaning of ${slug}`, not: null, examples: [], detail: null,
    scope: ['workspace'], priority: 0, related: [], sources: [], status: 'active', createdAt: 0, updatedAt: 0, updatedBy: '', ...over,
  };
}

function proposalInput(slug: string, over: Partial<GlossaryEntry> = {}): Omit<GlossaryProposal, 'file' | 'status' | 'proposedAt'> {
  const { status: _status, ...fields } = entry(slug, over);
  return { ...fields, proposedBy: { sessionId: 's1', repo: 'Backend/x', agentType: null, model: null }, evidence: 'Meet said so' };
}

afterEach(() => vi.restoreAllMocks());

describe('GlossaryStore', () => {
  it('loads valid files, skips an invalid one and lists it', () => {
    const { dir, store } = setup();
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mkdirSync(join(dir, 'proposals'), { recursive: true });
    writeFileSync(join(dir, 'good.json'), JSON.stringify({ slug: 'good', term: 'good', meaning: 'm' }));
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ slug: 'bad', term: 'bad' }));
    writeFileSync(join(dir, 'broken.json'), '{ nope');
    writeFileSync(join(dir, 'mismatch.json'), JSON.stringify({ slug: 'other', term: 't', meaning: 'm' }));
    writeFileSync(join(dir, 'proposals', 'weird.json'), '{}');
    store.load();
    expect(store.list().map((item) => item.slug)).toEqual(['good']);
    expect(store.invalid.map((item) => item.file).sort()).toEqual(['bad.json', 'broken.json', 'mismatch.json', 'proposals/weird.json']);
    expect(store.invalid.find((item) => item.file === 'bad.json')?.error).toBe('missing meaning');
    expect(stderr).toHaveBeenCalledTimes(4);
    expect(stderr).toHaveBeenCalledWith('taskmaster: skipped glossary file bad.json: missing meaning');
    store.reload();
    expect(stderr).toHaveBeenCalledTimes(4);
  });

  it('does not throw when the glossary directory cannot be read', () => {
    const { dir, store } = setup();
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mkdirSync(join(dir, 'proposals'), { recursive: true });
    chmodSync(join(dir, 'proposals'), 0o000);
    try {
      expect(() => store.load()).not.toThrow();
    } finally {
      chmodSync(join(dir, 'proposals'), 0o755);
    }
    expect(store.invalid).toHaveLength(1);
    expect(store.invalid[0].file).toBe('proposals');
    expect(stderr).toHaveBeenCalledTimes(1);
  });

  it('puts, gets and retires an entry, writing the file and the ledger rows', () => {
    const { dir, store, events } = setup();
    const changed = vi.fn();
    store.on('changed', changed);
    const stored = store.put(entry('qc'), 'meet');
    expect(stored.updatedBy).toBe('meet');
    expect(stored.createdAt).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(dir, 'qc.json'), 'utf8'))).toEqual(stored);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(store.get('qc')).toEqual(stored);
    const retired = store.retire('qc', 'meet');
    expect(retired?.status).toBe('retired');
    expect(retired?.createdAt).toBe(stored.createdAt);
    expect(store.list()).toEqual([]);
    expect(store.list({ includeRetired: true })).toHaveLength(1);
    expect(store.retire('missing', 'meet')).toBeNull();
    expect(events()).toEqual(['glossary.updated', 'glossary.updated']);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('refuses to put an invalid entry', () => {
    const { store } = setup();
    expect(() => store.put(entry('Bad Slug'), 'meet')).toThrow(/slug/);
  });

  it('filters the list by repo and kind', () => {
    const { store } = setup();
    store.put(entry('a'), 'm');
    store.put(entry('b', { scope: ['*'] }), 'm');
    store.put(entry('r', { kind: 'rule', scope: ['*'] }), 'm');
    expect(store.list({ repo: null }).map((item) => item.slug)).toEqual(['b', 'r']);
    expect(store.list({ repo: '.', kind: 'rule' }).map((item) => item.slug)).toEqual(['r']);
  });

  it('writes a proposal as <slug>-<ulid>.json with status proposed', () => {
    const { dir, store, events, ledger } = setup();
    const changed = vi.fn();
    store.on('changed', changed);
    const proposal = store.propose(proposalInput('club-together'), 1_800_000_000_500);
    expect(proposal.file).toMatch(/^club-together-[0-9A-HJKMNP-TV-Z]{26}\.json$/);
    expect(proposal.status).toBe('proposed');
    expect(proposal.proposedAt).toBe(1_800_000_000_500);
    expect(JSON.parse(readFileSync(join(dir, 'proposals', proposal.file), 'utf8')).status).toBe('proposed');
    expect(store.proposals()).toEqual([proposal]);
    expect(events()).toEqual(['glossary.proposed']);
    const row = ledger.query({ event: 'glossary.proposed' })[0];
    expect(row.payload).toMatchObject({ slug: 'club-together', term: 'club-together', file: proposal.file, proposedBy: { sessionId: 's1', repo: 'Backend/x' } });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('approves a proposal: the file moves into the dir and the entry is active', () => {
    const { dir, store, events } = setup();
    const proposal = store.propose(proposalInput('qc'));
    const approved = store.approve(proposal.file, null, 'meet');
    expect(approved.status).toBe('active');
    expect(approved.updatedBy).toBe('meet');
    expect(existsSync(join(dir, 'proposals', proposal.file))).toBe(false);
    expect(existsSync(join(dir, 'qc.json'))).toBe(true);
    expect(store.proposals()).toEqual([]);
    expect(store.get('qc')).toEqual(approved);
    expect(events()).toEqual(['glossary.approved', 'glossary.proposed']);
  });

  it('applies edits when approving', () => {
    const { store } = setup();
    const proposal = store.propose(proposalInput('qc'));
    const approved = store.approve(proposal.file, { meaning: 'edited', priority: 4 }, 'meet');
    expect(approved.meaning).toBe('edited');
    expect(approved.priority).toBe(4);
  });

  it('updates the existing entry when a proposal has its slug, keeping createdAt', () => {
    const { store } = setup();
    const first = store.put(entry('qc', { meaning: 'old' }), 'meet');
    const proposal = store.propose(proposalInput('qc', { meaning: 'new' }));
    const approved = store.approve(proposal.file, null, 'meet');
    expect(approved.meaning).toBe('new');
    expect(approved.createdAt).toBe(first.createdAt);
    expect(store.list()).toHaveLength(1);
  });

  it('keeps each field of the existing entry that the proposal leaves empty', () => {
    const { store } = setup();
    const names = [{ repo: 'Backend/x', name: 'thr' }];
    const examples = [{ say: 'raise the throttle', infer: 'raise the limit' }];
    store.put(entry('throttle', { not: 'not a retry', examples, detail: 'long form', priority: 7, aliases: ['limit'], names, scope: ['Backend'], related: ['retry'], sources: ['Backend/x/README.md'] }), 'meet');
    const proposal = store.propose(proposalInput('throttle', { meaning: 'new', scope: [] }));
    const approved = store.approve(proposal.file, null, 'meet');
    expect(approved).toMatchObject({ meaning: 'new', not: 'not a retry', examples, detail: 'long form', priority: 7, aliases: ['limit'], names, scope: ['Backend'], related: ['retry'], sources: ['Backend/x/README.md'] });
    const second = store.propose(proposalInput('throttle', { not: 'not a cap', priority: 2, scope: ['Frontend'] }));
    expect(store.approve(second.file, null, 'meet')).toMatchObject({ not: 'not a cap', priority: 2, scope: ['Frontend'], detail: 'long form' });
  });

  it('rejects a proposal: the file is deleted and a row is written', () => {
    const { dir, store, ledger } = setup();
    const proposal = store.propose(proposalInput('qc'));
    store.reject(proposal.file, 'meet', 'too vague');
    expect(existsSync(join(dir, 'proposals', proposal.file))).toBe(false);
    expect(store.proposals()).toEqual([]);
    const row = ledger.query({ event: 'glossary.rejected' })[0];
    expect(row.payload).toMatchObject({ slug: 'qc', by: 'meet', reason: 'too vague' });
    expect(() => store.reject(proposal.file, 'meet', null)).toThrow(/no proposal/);
    expect(() => store.approve('nope.json', null, 'meet')).toThrow(/no proposal/);
  });

  it('reloads from disk and emits changed only when something differs', () => {
    const { dir, store } = setup();
    store.put(entry('qc'), 'meet');
    const changed = vi.fn();
    store.on('changed', changed);
    store.reload();
    expect(changed).not.toHaveBeenCalled();
    writeFileSync(join(dir, 'new.json'), JSON.stringify({ slug: 'new', term: 'new', meaning: 'm' }));
    store.reload();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(store.get('new')).not.toBeNull();
  });

  it('renders for a repo, for every repo and for a sentence', () => {
    const { store } = setup();
    store.put(entry('qc', { priority: 2 }), 'm');
    store.put(entry('gate', { names: [{ repo: 'Backend/p', name: 'checkpoint' }], scope: ['Frontend/w'] }), 'm');
    store.put(entry('r', { kind: 'rule', scope: ['*'] }), 'm');
    expect(store.render('.', null).included).toEqual(['r', 'qc']);
    const all = store.renderAll((repo) => (repo === null ? 'hint' : null));
    expect(all.map((item) => item.repo)).toEqual(['.', 'Backend/p', 'Frontend/w', '']);
    expect(all[3].block).toContain('## Knowledge base\nhint\n');
    expect(store.try('run qc now', '.').map((match) => match.slug)).toEqual(['qc']);
  });
});
