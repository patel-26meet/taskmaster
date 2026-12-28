import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Dispatch, DispatchRun } from '@taskmaster/shared';
import { describe, expect, it, vi } from 'vitest';
import { DispatchStore } from '../../src/dispatch/store';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-dispatch-');
const start = { title: 'Fix it', repo: 'Backend/x', brief: 'do the thing', route: 'auto' as const, model: null, effort: null, permissionMode: 'acceptEdits' as const, useWorktree: true, repoDir: '/r/x' };
const run = (over: Partial<DispatchRun>): DispatchRun => ({ n: 1, engine: 'claude', startedAt: 1, endedAt: null, sessionId: null, agentsId: null, chatId: null, pid: null, logFile: null, outcome: null, reason: null, ...over });

function rig() {
  const root = tempDir();
  const dir = join(root, 'dispatch');
  const ledger = new Ledger(join(root, 'ledger'));
  let t = 1000;
  const make = () => new DispatchStore({ dir, ledger, now: () => t++ });
  return { dir, ledger, make };
}

describe('DispatchStore', () => {
  it('loads a file written before extra repos as []; create keeps branch and extra repos', () => {
    const { dir, make } = rig();
    const d = make().create({ ...start, branch: 'feat/x', extraRepos: [{ repo: 'Backend/y', repoDir: '/r/y', worktree: null, branch: null }] });
    expect(d).toMatchObject({ branch: 'feat/x', extraRepos: [{ repo: 'Backend/y' }] });
    const old = { ...d } as Partial<Dispatch>;
    delete old.extraRepos;
    writeFileSync(join(dir, `${d.id}.json`), JSON.stringify(old));
    expect(make().get(d.id)?.extraRepos).toEqual([]);
  });

  it('loads a file written before resumedFrom as null', () => {
    const { dir, make } = rig();
    const d = make().create(start);
    expect(d.resumedFrom).toBeNull();
    const old = { ...d } as Partial<Dispatch>;
    delete old.resumedFrom;
    writeFileSync(join(dir, `${d.id}.json`), JSON.stringify(old));
    expect(make().get(d.id)?.resumedFrom).toBeNull();
  });

  it('create writes the file and a dispatch.created row with the brief', () => {
    const { dir, ledger, make } = rig();
    const d = make().create(start);
    expect(d).toMatchObject({ status: 'starting', title: 'Fix it', repoDir: '/r/x', runs: [], queue: [], cwd: null });
    const onDisk = JSON.parse(readFileSync(join(dir, `${d.id}.json`), 'utf8')) as Dispatch;
    expect(onDisk.id).toBe(d.id);
    const rows = ledger.query({ event: 'dispatch.created' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ brief: 'do the thing' });
  });

  it('update merges, persists, bumps updatedAt and emits', () => {
    const { make } = rig();
    const store = make();
    const seen = vi.fn();
    store.on('changed', seen);
    const d = store.create(start);
    const next = store.update(d.id, { status: 'running' });
    expect(next.status).toBe('running');
    expect(next.updatedAt).toBeGreaterThan(d.updatedAt);
    expect(seen).toHaveBeenCalled();
    expect(store.get(d.id)?.status).toBe('running');
  });

  it('a new store on the same dir loads files and skips a corrupt one', () => {
    const { dir, make } = rig();
    const d = make().create(start);
    writeFileSync(join(dir, 'bad.json'), '{nope');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const again = make();
    expect(again.get(d.id)?.title).toBe('Fix it');
    expect(again.list()).toHaveLength(1);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('bySession finds by any run, list is newest first', () => {
    const { make } = rig();
    const store = make();
    const a = store.create(start);
    const b = store.create({ ...start, title: 'Two' });
    store.update(a.id, { runs: [run({ sessionId: 's-old' }), run({ n: 2, sessionId: 's-new' })] });
    expect(store.bySession('s-old')?.id).toBe(a.id);
    expect(store.bySession('s-new')?.id).toBe(a.id);
    expect(store.bySession('zzz')).toBeUndefined();
    expect(store.list().map((d) => d.id)).toEqual([b.id, a.id]);
  });

  it('M9: bySession also matches a run whose agents id is the short id of the session, or the agents id given', () => {
    const { make } = rig();
    const store = make();
    const a = store.create(start);
    store.update(a.id, { runs: [run({ agentsId: '1ee98f2a' })] });
    expect(store.bySession('1ee98f2a-0000-4000-8000-000000000000')?.id).toBe(a.id);
    expect(store.bySession('other-session', '1ee98f2a')?.id).toBe(a.id);
    expect(store.bySession('other-session', 'ffffffff')).toBeUndefined();
    expect(store.bySession('other-session')).toBeUndefined();
  });

  it('log puts the latest run session on the row', () => {
    const { ledger, make } = rig();
    const store = make();
    const d = store.update(store.create(start).id, { runs: [run({ sessionId: 's1' }), run({ n: 2, sessionId: 's2' })] });
    store.log('dispatch.note', d, { a: 1 });
    expect(ledger.query({ event: 'dispatch.note' })[0]).toMatchObject({ sessionId: 's2', repo: 'Backend/x' });
  });

  it('boot skips a file without runs or createdAt, with one console.error', () => {
    const { dir, make } = rig();
    const d = make().create(start);
    const good = JSON.parse(readFileSync(join(dir, `${d.id}.json`), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(dir, 'noruns.json'), JSON.stringify({ ...good, id: 'x1', runs: 'nope' }));
    writeFileSync(join(dir, 'nocreated.json'), JSON.stringify({ ...good, id: 'x2', createdAt: 'yesterday' }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const again = make();
    expect(again.list().map((x) => x.id)).toEqual([d.id]);
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  it('bySession does not sort the list', () => {
    const { make } = rig();
    const store = make();
    const a = store.create(start);
    store.update(a.id, { runs: [run({ sessionId: 's9' })] });
    const list = vi.spyOn(store, 'list');
    expect(store.bySession('s9')?.id).toBe(a.id);
    expect(list).not.toHaveBeenCalled();
  });

  it('branchMade defaults to empty, also for an old file', () => {
    const { dir, make } = rig();
    const d = make().create(start);
    expect(d.branchMade).toEqual([]);
    const old = { ...d } as Partial<Dispatch>;
    delete old.branchMade;
    writeFileSync(join(dir, `${d.id}.json`), JSON.stringify(old));
    expect(make().get(d.id)?.branchMade).toEqual([]);
  });

  it('extraPrefix defaults to empty, also for an old file', () => {
    const { dir, make } = rig();
    const d = make().create(start);
    expect(d.extraPrefix).toBe('');
    const old = { ...d } as Partial<Dispatch>;
    delete old.extraPrefix;
    writeFileSync(join(dir, `${d.id}.json`), JSON.stringify(old));
    expect(make().get(d.id)?.extraPrefix).toBe('');
  });

  it('extraReposOf resolves a run session, a dispatch: id, and a cwd inside the main worktree', () => {
    const { make } = rig();
    const store = make();
    const extra = [{ repo: 'Backend/y', repoDir: '/r/y', worktree: null, branch: null }];
    const d = store.create({ ...start, extraRepos: extra });
    store.update(d.id, { worktree: '/r/x/.claude/worktrees/f', runs: [run({ sessionId: 's-1' })] });
    expect(store.extraReposOf('s-1', '/elsewhere')).toEqual(['Backend/y']);
    expect(store.extraReposOf(`dispatch:${d.id}`, '/elsewhere')).toEqual(['Backend/y']);
    expect(store.extraReposOf('s-new', '/r/x/.claude/worktrees/f')).toEqual(['Backend/y']);
    expect(store.extraReposOf('s-new', '/r/x/.claude/worktrees/f/sub')).toEqual(['Backend/y']);
    expect(store.extraReposOf('s-new', '/r/x/.claude/worktrees/f2')).toEqual([]);
    expect(store.extraReposOf('s-new', '/r/x')).toEqual([]);
    expect(store.extraReposOf('dispatch:nope', '/r/x')).toEqual([]);
    for (const status of ['stopped', 'failed'] as const) {
      store.update(d.id, { status });
      expect(store.extraReposOf('s-new', '/r/x/.claude/worktrees/f')).toEqual([]);
      expect(store.extraReposOf('s-1', '/elsewhere')).toEqual(['Backend/y']);
    }
  });
});
