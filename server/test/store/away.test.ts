import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AwayState } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { AwayStore } from '../../src/store/away';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-away-');

function rig(dir = tempDir()) {
  const ledger = new Ledger(join(dir, 'ledger'));
  const file = join(dir, 'inbox', 'away.json');
  const store = new AwayStore({ file, ledger, now: () => 1000 });
  return { dir, file, ledger, store, rows: () => ledger.query({ event: 'away.changed' }).map((row) => row.payload) };
}

describe('AwayStore', () => {
  it('is off when nothing is saved, or the file is not what it wrote', () => {
    const { store, file, dir } = rig();
    expect(store.get()).toEqual({ on: false, changedAt: null, by: null });
    store.set(true, 'board');
    writeFileSync(file, '{"on":"yes"}');
    expect(rig(dir).store.get().on).toBe(false);
  });

  it('a flip is saved, ledgered once, emitted, and still there after a restart', () => {
    const { store, file, rows, dir } = rig();
    const seen: AwayState[] = [];
    store.on('changed', (state) => seen.push(state));
    expect(store.set(true, 'board')).toEqual({ on: true, changedAt: 1000, by: 'board' });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ on: true, changedAt: 1000, by: 'board' });
    expect(rows()).toEqual([{ on: true, by: 'board' }]);
    expect(seen).toEqual([{ on: true, changedAt: 1000, by: 'board' }]);
    expect(rig(dir).store.get()).toEqual({ on: true, changedAt: 1000, by: 'board' });
  });

  it('setting it to what it already is writes no row and emits nothing', () => {
    const { store, rows } = rig();
    let emitted = 0;
    store.on('changed', () => (emitted += 1));
    store.set(false, 'board');
    store.set(true, 'slack');
    store.set(true, 'board');
    expect(rows()).toEqual([{ on: true, by: 'slack' }]);
    expect(emitted).toBe(1);
    expect(store.get().by).toBe('slack');
  });
});
