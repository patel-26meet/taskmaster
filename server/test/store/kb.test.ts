import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KbIndex } from '@taskmaster/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlossaryStore } from '../../src/store/glossary';
import { KbStore, KbValidationError } from '../../src/store/kb';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-kb-');
const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'kb');

function setup(withGlossary = false) {
  const root = tempDir();
  const dir = join(root, 'kb');
  const ledger = new Ledger(join(root, 'ledger'));
  let clock = 1_800_000_000_000;
  const now = () => (clock += 1000);
  const glossary = new GlossaryStore({ dir: join(root, 'glossary'), ledger, workspaceRoot: root, now });
  const store = new KbStore({ dir, ledger, now, ...(withGlossary ? { glossary } : {}) });
  const events = () => ledger.query({}).map((row) => row.event).sort();
  return { root, dir, ledger, glossary, store, events };
}

const input = (over: Record<string, unknown> = {}) => ({
  title: 'Zip the build, not the folder', kind: 'gotcha' as const, when: { repos: ['Backend/pipelines'], moment: null },
  body: 'Zip contents\nnot the folder.', why: 'The handler nests one level down.', verify: null, tags: ['zip-root'],
  createdBy: { sessionId: 's1', repo: 'Backend/pipelines', agentType: null, model: null }, ...over,
});

function copyNotes(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(FIXTURES).filter((file) => /^[0-9A-Z]{26}\.json$/.test(file))) cpSync(join(FIXTURES, name), join(dir, name));
}

afterEach(() => vi.restoreAllMocks());

describe('KbStore', () => {
  it('add writes the note file and index.json, and ledgers kb.written', () => {
    const { dir, store, events } = setup();
    const note = store.add(input());
    expect(note.status).toBe('active');
    expect(note.lastConfirmedAt).toBe(note.createdAt);
    expect(JSON.parse(readFileSync(join(dir, `${note.id}.json`), 'utf8')).title).toBe(note.title);
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as KbIndex;
    expect(index.notes.map((item) => item.id)).toEqual([note.id]);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(events()).toEqual(['kb.written']);
  });

  it('refuses a gotcha without why and empty repos, naming the field', () => {
    const { store } = setup();
    expect(() => store.add(input({ why: '  ' }))).toThrow(KbValidationError);
    expect(() => store.add(input({ why: null }))).toThrow(/why/);
    expect(() => store.add(input({ when: { repos: [], moment: null } }))).toThrow(/when\.repos/);
    expect(() => store.add(input({ title: ' ' }))).toThrow(/title/);
    expect(store.list()).toEqual([]);
  });

  it('update appends history and revalidates', () => {
    const { store, events } = setup();
    const note = store.add(input());
    const next = store.update(note.id, { title: 'New title', tags: ['a'] }, 'meet');
    expect(next.title).toBe('New title');
    expect(next.history).toEqual([{ at: next.updatedAt, by: 'meet', change: 'updated: title, tags' }]);
    expect(() => store.update(note.id, { why: null }, 'meet')).toThrow(/why/);
    expect(store.get(note.id)?.why).not.toBeNull();
    expect(() => store.update('nope', {}, 'meet')).toThrow('no note nope');
    expect(events()).toEqual(['kb.updated', 'kb.written']);
  });

  it('confirm moves lastConfirmedAt and records the confirmation; retire retires', () => {
    const { store, events } = setup();
    const note = store.add(input());
    const confirmed = store.confirm(note.id, 's2');
    expect(confirmed.lastConfirmedAt).toBeGreaterThan(note.lastConfirmedAt);
    expect(confirmed.confirmations).toEqual([{ at: confirmed.lastConfirmedAt, sessionId: 's2' }]);
    expect(store.retire(note.id, 'meet').status).toBe('retired');
    expect(store.list({ status: 'active' })).toEqual([]);
    expect(store.search('zip')).toEqual([]);
    expect(events()).toEqual(['kb.confirmed', 'kb.retired', 'kb.written']);
  });

  it('lists newest updatedAt first and filters by repo, kind and since', () => {
    const { store } = setup();
    const a = store.add(input({ title: 'A' }));
    const b = store.add(input({ title: 'B', kind: 'fact', when: { repos: ['Frontend'], moment: null } }));
    expect(store.list().map((n) => n.id)).toEqual([b.id, a.id]);
    expect(store.list({ repo: 'Frontend/web' }).map((n) => n.id)).toEqual([b.id]);
    expect(store.list({ kind: 'gotcha' }).map((n) => n.id)).toEqual([a.id]);
    expect(store.list({ since: b.updatedAt }).map((n) => n.id)).toEqual([b.id]);
    expect(store.staleBefore(100 * 86_400_000)).toBe(40 * 86_400_000);
  });

  it('promote proposes with the mapped fields and marks the note promoted once approved', () => {
    const { root, store, glossary, events } = setup();
    const note = store.add(input({ title: 'Zip: the Build! Not  the folder' }));
    const proposal = store.promote(note.id, glossary, 'meet');
    expect(proposal).toMatchObject({ slug: 'zip-the-build-not-the-folder', term: 'Zip: the Build! Not the folder', meaning: 'Zip contents not the folder.', kind: 'term', scope: ['Backend/pipelines'], evidence: note.why });
    expect(existsSync(join(root, 'glossary', 'proposals', proposal.file))).toBe(true);
    expect(store.get(note.id)?.status).toBe('active');
    expect(store.get(note.id)?.history.at(-1)?.change).toBe(`promotedTo: ${proposal.file}`);
    glossary.approve(proposal.file, null, 'meet');
    expect(store.get(note.id)?.status).toBe('promoted');
    expect(store.get(note.id)?.history.at(-1)?.change).toBe('promoted: zip-the-build-not-the-folder');
    expect(events()).toContain('kb.promoted');
  });

  it('keeps the note active with a rejection entry when the proposal is rejected', () => {
    const { store, glossary } = setup(true);
    const note = store.add(input());
    const proposal = store.promote(note.id, glossary, 'meet');
    glossary.reject(proposal.file, 'meet', null);
    expect(store.get(note.id)?.status).toBe('active');
    expect(store.get(note.id)?.history.at(-1)?.change).toBe(`promotion rejected: ${proposal.file}`);
  });

  it('refuses to promote when the slug exists or a promotion is pending', () => {
    const { store, glossary } = setup();
    const note = store.add(input());
    store.promote(note.id, glossary, 'meet');
    expect(() => store.promote(note.id, glossary, 'meet')).toThrow(/pending promotion/);
    const other = store.add(input({ title: 'Other one' }));
    const proposal = glossary.proposals()[0];
    if (proposal === undefined) throw new Error('no proposal');
    glossary.approve(proposal.file, null, 'meet');
    glossary.put({ ...glossary.get(proposal.slug)!, slug: 'other-one' }, 'meet');
    expect(() => store.promote(other.id, glossary, 'meet')).toThrow(/already exists/);
  });

  it('resolves a promotion approved while it was not listening, on load', () => {
    const { dir, ledger, glossary, store } = setup();
    const note = store.add(input());
    const proposal = store.promote(note.id, glossary, 'meet');
    glossary.removeAllListeners('changed');
    glossary.approve(proposal.file, null, 'meet');
    expect(store.get(note.id)?.status).toBe('active');
    glossary.load();
    const fresh = new KbStore({ dir, ledger, glossary });
    fresh.load();
    expect(fresh.get(note.id)?.status).toBe('promoted');
    expect(fresh.get(note.id)?.history.at(-1)?.change).toBe('promoted: zip-the-build-not-the-folder');
  });

  it('leaves a pending promotion alone while the glossary is not loaded, then resolves it', () => {
    const { root, dir, ledger, glossary, store } = setup();
    const note = store.add(input());
    const proposal = store.promote(note.id, glossary, 'meet');
    glossary.removeAllListeners('changed');
    glossary.approve(proposal.file, null, 'meet');
    const later = new GlossaryStore({ dir: join(root, 'glossary'), ledger, workspaceRoot: root });
    const fresh = new KbStore({ dir, ledger, glossary: later });
    fresh.load();
    expect(fresh.get(note.id)?.history.at(-1)?.change).toMatch(/^promotedTo: /);
    expect(fresh.get(note.id)?.status).toBe('active');
    later.load();
    fresh.reload();
    expect(fresh.get(note.id)?.status).toBe('promoted');
  });

  it('keeps index.json and its builtAt while the notes are unchanged', () => {
    const { dir, store, ledger } = setup();
    const note = store.add(input());
    const first = readFileSync(join(dir, 'index.json'), 'utf8');
    const again = new KbStore({ dir, ledger, now: () => 1_950_000_000_000 });
    again.load();
    expect(readFileSync(join(dir, 'index.json'), 'utf8')).toBe(first);
    expect(again.index().builtAt).toBe((JSON.parse(first) as KbIndex).builtAt);
    again.confirm(note.id, null);
    expect((JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as KbIndex).builtAt).toBeGreaterThan((JSON.parse(first) as KbIndex).builtAt);
  });

  it('caps the slug at 48 characters without a trailing dash', () => {
    const { store, glossary } = setup();
    const note = store.add(input({ title: `${'a'.repeat(47)} bbbbbb` }));
    expect(store.promote(note.id, glossary, 'meet').slug).toBe('a'.repeat(47));
  });

  it('load lists an invalid file once, skips it, and survives an unreadable dir', () => {
    const { dir, store } = setup();
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    copyNotes(dir);
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ id: 'bad', title: 't' }));
    writeFileSync(join(dir, 'broken.json'), '{ nope');
    store.load();
    store.load();
    expect(store.list()).toHaveLength(6);
    expect(store.invalid.map((item) => item.file)).toEqual(['bad.json', 'broken.json']);
    expect(store.invalid[0]?.error).toBe('missing body');
    expect(stderr).toHaveBeenCalledTimes(2);
    expect(stderr).toHaveBeenCalledWith('taskmaster: skipped kb file bad.json: missing body');
    chmodSync(dir, 0o000);
    try {
      expect(() => store.load()).not.toThrow();
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  it('builds the fixture index from the fixture notes', () => {
    const { dir, store } = setup();
    copyNotes(dir);
    const expected = JSON.parse(readFileSync(join(FIXTURES, 'index.json'), 'utf8')) as KbIndex;
    const fixed = new KbStore({ dir, ledger: new Ledger(join(dir, '..', 'l2')), now: () => expected.builtAt });
    fixed.load();
    expect(fixed.index()).toEqual(expected);
    expect(store.list()).toEqual([]);
  });

  it('reload picks up an externally written note once', () => {
    const { dir, store } = setup();
    store.load();
    const changed = vi.fn();
    store.on('changed', changed);
    mkdirSync(dir, { recursive: true });
    const raw = JSON.parse(readFileSync(join(FIXTURES, '01K8M000000000000000000001.json'), 'utf8'));
    writeFileSync(join(dir, `${raw.id}.json`), JSON.stringify(raw));
    store.reload();
    store.reload();
    expect(store.list().map((n) => n.id)).toEqual([raw.id]);
    expect(changed).toHaveBeenCalledTimes(1);
    expect((JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as KbIndex).notes).toHaveLength(1);
  });
});
