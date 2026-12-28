import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutopilotRun } from '@taskmaster/shared';
import { describe, expect, it, vi } from 'vitest';
import { AutopilotStore } from '../../src/autopilot/store';

const run = (over: Partial<AutopilotRun> = {}): AutopilotRun => ({
  key: 'AS-657', summary: 's', hold: false, released: false, stage: 'building', resumeStage: null,
  buildDispatchId: 'd1', reviewDispatchId: null, brief: 'b', specPath: null, branch: 'b', repos: ['r'],
  stageAt: 1, nudgedAt: null, idleSince: null, reviewHeads: null, card: null, startedAt: 1, updatedAt: 1, endedAt: null, ...over,
});
const tmp = () => mkdtempSync(join(tmpdir(), 'ap-store-'));

describe('AutopilotStore', () => {
  it('saves with a stamped updatedAt, emits changed, and a new store reads the file back', () => {
    const dir = tmp();
    const store = new AutopilotStore({ dir, now: () => 500 });
    const changed = vi.fn();
    store.on('changed', changed);

    const saved = store.save(run());

    expect(saved.updatedAt).toBe(500);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(join(dir, 'AS-657.json'), 'utf8')).stage).toBe('building');
    expect(new AutopilotStore({ dir }).get('AS-657')).toMatchObject({ key: 'AS-657', updatedAt: 500 });
  });

  it('lists newest start first', () => {
    const store = new AutopilotStore({ dir: tmp() });
    store.save(run({ key: 'AS-1', startedAt: 1 }));
    store.save(run({ key: 'AS-2', startedAt: 2 }));
    expect(store.list().map((r) => r.key)).toEqual(['AS-2', 'AS-1']);
  });

  it('skips a bad file with a console.error and keeps the good ones', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'AS-1.json'), '{nope');
    writeFileSync(join(dir, 'AS-2.json'), JSON.stringify({ hello: 1 }));
    writeFileSync(join(dir, 'AS-657.json'), JSON.stringify(run()));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    const store = new AutopilotStore({ dir });

    expect(store.list().map((r) => r.key)).toEqual(['AS-657']);
    expect(err).toHaveBeenCalledTimes(2);
    err.mockRestore();
  });

  it('refuses a key that is not a plain ticket key', () => {
    expect(() => new AutopilotStore({ dir: tmp() }).save(run({ key: '../x' }))).toThrow(/bad autopilot key/);
  });
});
