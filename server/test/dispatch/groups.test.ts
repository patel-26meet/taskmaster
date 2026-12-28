import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RepoBases } from '../../src/dispatch/bases';
import { RepoGroupStore } from '../../src/dispatch/groups';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-groups-');

function rig() {
  const root = tempDir();
  const ledger = new Ledger(join(root, 'ledger'));
  const dir = join(root, 'groups');
  return { root, dir, ledger, store: () => new RepoGroupStore({ dir, ledger }) };
}

describe('RepoGroupStore', () => {
  it('saves, lists sorted by name and deletes, ledgering each', () => {
    const { dir, ledger, store } = rig();
    const s = store();
    expect(s.save({ name: 'Zed', repos: ['a', 'b'] })).toEqual({ slug: 'zed', name: 'Zed', repos: ['a', 'b'] });
    s.save({ name: 'Fe and Be', repos: ['Frontend/storefront-web', 'Backend/storefront-server'] });
    expect(s.list().map((g) => g.slug)).toEqual(['fe-and-be', 'zed']);
    expect(readdirSync(dir).sort()).toEqual(['fe-and-be.json', 'zed.json']);
    expect(store().list()).toHaveLength(2);
    expect(s.delete('zed')).toBe(true);
    expect(s.delete('zed')).toBe(false);
    expect(ledger.query({ event: 'repoGroup.saved' })).toHaveLength(2);
    expect(ledger.query({ event: 'repoGroup.deleted' })).toHaveLength(1);
  });

  it('replaces a group with the same slug', () => {
    const { store } = rig();
    const s = store();
    s.save({ name: 'Fe Be', repos: ['a'] });
    s.save({ name: 'fe  be', repos: ['b', 'c'] });
    expect(s.list()).toEqual([{ slug: 'fe-be', name: 'fe  be', repos: ['b', 'c'] }]);
  });

  it('skips a corrupt file', () => {
    const { dir, store } = rig();
    const s = store();
    s.save({ name: 'ok', repos: ['a'] });
    writeFileSync(join(dir, 'bad.json'), '{ nope');
    writeFileSync(join(dir, 'odd.json'), JSON.stringify({ slug: 'odd', name: 'odd', repos: 'a' }));
    expect(store().list().map((g) => g.slug)).toEqual(['ok']);
  });

  it('skips a file whose slug differs from its name, and delete never leaves the folder', () => {
    const { root, dir, store } = rig();
    const s = store();
    s.save({ name: 'ok', repos: ['a'] });
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ slug: 'b', name: 'b', repos: ['a'] }));
    writeFileSync(join(dir, 'evil.json'), JSON.stringify({ slug: '../outside', name: 'x', repos: ['a'] }));
    writeFileSync(join(root, 'outside.json'), '{}');
    const again = store();
    expect(again.list().map((g) => g.slug)).toEqual(['ok']);
    expect(again.delete('../outside')).toBe(false);
    expect(existsSync(join(root, 'outside.json'))).toBe(true);
  });

  it('refuses a bad name or repo list', () => {
    const s = rig().store();
    expect(() => s.save({ name: '', repos: ['a'] })).toThrow();
    expect(() => s.save({ name: 'x'.repeat(41), repos: ['a'] })).toThrow();
    expect(() => s.save({ name: '!!!', repos: ['a'] })).toThrow();
    expect(() => s.save({ name: 'n', repos: [] })).toThrow();
    expect(() => s.save({ name: 'n', repos: ['a', 'a'] })).toThrow();
    expect(() => s.save({ name: 'n', repos: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })).toThrow();
    expect(() => s.save({ name: 'n', repos: ['a', 'b', 'c', 'd', 'e', 'f'] })).not.toThrow();
  });
});

describe('RepoBases', () => {
  it('round-trips set and get, ledgers repoBase.saved, and reloads', () => {
    const { root, ledger } = rig();
    const file = join(root, 'bases.json');
    const b = new RepoBases({ file, ledger });
    expect(b.get('Frontend/x')).toBeNull();
    b.set('Frontend/x', 'develop');
    expect(b.get('Frontend/x')).toBe('develop');
    expect(new RepoBases({ file, ledger }).all()).toEqual({ 'Frontend/x': 'develop' });
    expect(ledger.query({ event: 'repoBase.saved' })).toHaveLength(1);
  });

  it('starts empty on a missing or corrupt file', () => {
    const { root, ledger } = rig();
    const file = join(root, 'bases.json');
    expect(new RepoBases({ file, ledger }).all()).toEqual({});
    writeFileSync(file, '[1');
    expect(new RepoBases({ file, ledger }).all()).toEqual({});
  });
});
