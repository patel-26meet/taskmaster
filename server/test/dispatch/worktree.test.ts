import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Exec } from '../../src/dispatch/exec';
import { ensureWorktrees, excludeWorktrees } from '../../src/dispatch/worktree';

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks(); });

const temp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'wt-'));
  made.push(d);
  return d;
};
const repo = (withInfo: boolean, content = '# x\n'): string => {
  const d = temp();
  mkdirSync(join(d, '.git', 'info'), { recursive: true });
  if (withInfo) writeFileSync(join(d, '.git', 'info', 'exclude'), content);
  return d;
};
const excl = (d: string): string => readFileSync(join(d, '.git', 'info', 'exclude'), 'utf8');

type Answer = { stdout?: string; stderr?: string; code?: number };
/** Answers git by its subcommand; every call is kept as [args, cwd]. */
function git(answers: Record<string, Answer | Answer[]>) {
  const calls: [string[], string][] = [];
  const seen = new Map<string, number>();
  const exec: Exec = async (_f, args, o) => {
    calls.push([args, o.cwd]);
    const key = args[2] === 'rev-parse' ? (args[3] === '--git-common-dir' ? 'common-dir' : 'rev-parse') : `${args[2]} ${args[3]}`;
    const list = answers[key];
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    const a = (Array.isArray(list) ? list[Math.min(n, list.length - 1)] : list) ?? {};
    return { stdout: a.stdout ?? '', stderr: a.stderr ?? '', code: a.code ?? 0 };
  };
  return { exec, calls };
}
const plain = () => git({ 'rev-parse': { stdout: '.git/info/exclude\n' } });

describe('worktree', () => {
  it('excludes once, at the path git gives, resolved against the repo', async () => {
    const d = repo(true);
    const g = plain();
    await excludeWorktrees(g.exec, d);
    await excludeWorktrees(g.exec, d);
    expect(excl(d)).toBe('# x\n.claude/worktrees/\n');
    expect(g.calls[0]).toEqual([['-C', d, 'rev-parse', '--git-path', 'info/exclude'], d]);
  });
  it('adds a newline before the line when the file lacks one', async () => {
    const d = repo(true, '# x');
    await excludeWorktrees(plain().exec, d);
    expect(excl(d)).toBe('# x\n.claude/worktrees/\n');
  });
  it('creates a missing exclude file', async () => {
    const d = repo(false);
    await excludeWorktrees(plain().exec, d);
    expect(excl(d)).toBe('.claude/worktrees/\n');
  });
  it('I2: a repo whose .git is a file excludes in the dir git names', async () => {
    const d = temp();
    const common = temp();
    writeFileSync(join(d, '.git'), `gitdir: ${join(common, 'worktrees', 'x')}\n`);
    const file = join(common, 'info', 'exclude');
    await excludeWorktrees(git({ 'rev-parse': { stdout: `${file}\n` } }).exec, d);
    expect(readFileSync(file, 'utf8')).toBe('.claude/worktrees/\n');
  });
  it('I2: a failing rev-parse throws, and writes nothing', async () => {
    const d = temp();
    writeFileSync(join(d, '.git'), 'gitdir: /nowhere\n');
    await expect(excludeWorktrees(git({ 'rev-parse': { code: 128, stderr: 'fatal: not a git repository' } }).exec, d)).rejects.toThrow('not a git repository');
    expect(existsSync(join(d, '.git', 'info'))).toBe(false);
  });
  const repos = [{ repo: 'a', repoDir: '/w/a' }, { repo: 'b', repoDir: '/w/b' }];
  const bases = { a: 'main', b: 'master' };
  const notLocal = { 'rev-parse': { code: 1 } };
  const argv = (g: { calls: [string[], string][] }): string[] => g.calls.map(([a]) => a.slice(0, 1).concat(a.slice(2)).join(' '));
  const acts = (g: { calls: [string[], string][] }): string[] => argv(g).filter((l) => !l.includes('remote get-url') && !l.includes('rev-parse') && !l.includes('ls-remote'));

  it('fetches the base then adds a new untracked branch from origin/base in each repo, main first', async () => {
    const g = git(notLocal);
    const out = await ensureWorktrees(g.exec, repos, 'feat/x-y', bases, false);
    expect(out).toEqual([
      { repo: 'a', repoDir: '/w/a', cwd: '/w/a/.claude/worktrees/feat-x-y', created: true, reused: false },
      { repo: 'b', repoDir: '/w/b', cwd: '/w/b/.claude/worktrees/feat-x-y', created: true, reused: false },
    ]);
    expect(acts(g)).toEqual([
      '-C fetch origin main', '-C worktree add --no-track -b feat/x-y /w/a/.claude/worktrees/feat-x-y origin/main',
      '-C fetch origin master', '-C worktree add --no-track -b feat/x-y /w/b/.claude/worktrees/feat-x-y origin/master',
    ]);
  });
  it('R195: a repo with no origin uses its local base and does not fetch', async () => {
    const g = git({ ...notLocal, 'remote get-url': { code: 2, stderr: 'error: No such remote' } });
    await ensureWorktrees(g.exec, [repos[0]!], 'feat/x', bases, false);
    expect(acts(g)).toEqual(['-C worktree add --no-track -b feat/x /w/a/.claude/worktrees/feat-x main']);
  });
  it('refuses a branch that exists on origin without reuse, and rolls back', async () => {
    const g = git({ ...notLocal, 'ls-remote --heads': [{}, { stdout: 'abc123\trefs/heads/feat/x\n' }] });
    await expect(ensureWorktrees(g.exec, repos, 'feat/x', bases, false)).rejects.toThrow('branch feat/x exists on origin; tick reuse to work on it');
    expect(argv(g)).toContain('-C ls-remote --heads origin feat/x');
    expect(argv(g)).toContain('-C worktree remove -f -f /w/a/.claude/worktrees/feat-x');
    expect(g.calls.filter(([a]) => a[2] === 'worktree' && a[3] === 'add')).toHaveLength(1);
  });
  it('R195: a repo with no origin skips the ls-remote', async () => {
    const g = git({ ...notLocal, 'remote get-url': { code: 2 } });
    await ensureWorktrees(g.exec, [repos[0]!], 'feat/x', bases, false);
    expect(argv(g).some((l) => l.includes('ls-remote'))).toBe(false);
  });
  it('reusing a local branch adds the worktree on it, with no fetch', async () => {
    const g = git({});
    await ensureWorktrees(g.exec, [repos[0]!], 'feat/x', bases, true);
    expect(acts(g)).toEqual(['-C worktree add /w/a/.claude/worktrees/feat-x feat/x']);
  });
  it('reusing a branch that is only on origin fetches it and makes an untracked local one', async () => {
    const g = git(notLocal);
    await ensureWorktrees(g.exec, [repos[0]!], 'feat/x', bases, true);
    expect(acts(g)).toEqual(['-C fetch origin +refs/heads/feat/x:refs/remotes/origin/feat/x', '-C worktree add /w/a/.claude/worktrees/feat-x -b feat/x --no-track origin/feat/x']);
  });
  it('reports a branch made by a new start and by a reuse from origin, not by a reuse of a local branch', async () => {
    expect((await ensureWorktrees(git({}).exec, [repos[0]!], 'feat/x', bases, true))[0]?.created).toBe(false);
    expect((await ensureWorktrees(git(notLocal).exec, [repos[0]!], 'feat/x', bases, true))[0]?.created).toBe(true);
    expect((await ensureWorktrees(git(notLocal).exec, [repos[0]!], 'feat/x', bases, false))[0]?.created).toBe(true);
  });
  it('a failure removes the worktrees and branches made so far and throws the git message', async () => {
    const g = git({ ...notLocal, 'worktree add': [{}, { stderr: "fatal: a branch named 'feat/x' already exists\n", code: 128 }] });
    await expect(ensureWorktrees(g.exec, repos, 'feat/x', bases, false)).rejects.toThrow("a branch named 'feat/x' already exists");
    expect(argv(g)).toContain('-C worktree remove -f -f /w/a/.claude/worktrees/feat-x');
    expect(g.calls.filter(([a]) => a[2] === 'worktree' && a[3] === 'remove').map(([, cwd]) => cwd)).toEqual(['/w/a']);
    expect(g.calls.filter(([a]) => a[2] === 'branch').map(([, cwd]) => cwd)).toEqual(['/w/b', '/w/a']);
  });
  it('a failed add in a repo where the branch did not exist deletes the branch git may have made', async () => {
    const g = git({ ...notLocal, 'worktree add': { stderr: "fatal: '/w/a/.claude/worktrees/feat-x' already exists\n", code: 128 } });
    await expect(ensureWorktrees(g.exec, [repos[0]!], 'feat/x', bases, false)).rejects.toThrow('already exists');
    expect(g.calls.filter(([a]) => a[2] === 'branch').map(([a, cwd]) => [a.slice(3).join(' '), cwd])).toEqual([['-D feat/x', '/w/a']]);
  });
  it('a branch that existed before is never deleted', async () => {
    const g = git({ 'worktree add': [{}, { stderr: 'fatal: nope', code: 128 }] });
    await expect(ensureWorktrees(g.exec, repos, 'feat/x', bases, false)).rejects.toThrow('nope');
    expect(argv(g).some((l) => l.includes('branch -D'))).toBe(false);
    const r = git({ 'worktree add': [{}, { stderr: 'fatal: nope', code: 128 }] });
    await expect(ensureWorktrees(r.exec, repos, 'feat/x', bases, true)).rejects.toThrow('nope');
    expect(argv(r).some((l) => l.includes('branch -D'))).toBe(false);
  });
  it('a branch made from origin during a reuse is deleted on rollback', async () => {
    const g = git({ ...notLocal, 'worktree add': [{}, { stderr: 'fatal: nope', code: 128 }] });
    await expect(ensureWorktrees(g.exec, repos, 'feat/x', bases, true)).rejects.toThrow('nope');
    expect(g.calls.filter(([a]) => a[2] === 'branch').map(([, cwd]) => cwd)).toEqual(['/w/b', '/w/a']);
  });
  it('a failed fetch throws git\'s message', async () => {
    const g = git({ ...notLocal, 'fetch origin': { stderr: 'fatal: could not read from remote\n', code: 128 } });
    await expect(ensureWorktrees(g.exec, repos, 'feat/x', bases, false)).rejects.toThrow('could not read from remote');
  });
  it('a later repo that is a linked worktree of an earlier one gets no worktree and is passed as is', async () => {
    const g = git({ 'common-dir': [{ stdout: '.git\n' }, { stdout: '/w/a/.git\n' }] });
    const out = await ensureWorktrees(g.exec, repos, 'feat/x', bases, true);
    expect(out).toEqual([
      { repo: 'a', repoDir: '/w/a', cwd: '/w/a/.claude/worktrees/feat-x', created: false, reused: false },
      { repo: 'b', repoDir: '/w/b', cwd: null, created: false, reused: false, sharedWith: 'a' },
    ]);
    expect(acts(g)).toEqual(['-C worktree add /w/a/.claude/worktrees/feat-x feat/x']);
  });
  it('a failure after a shared repo rolls back only the worktrees made', async () => {
    const g = git({ 'common-dir': [{ stdout: '.git\n' }, { stdout: '/w/a/.git\n' }, { stdout: '.git\n' }], 'worktree add': [{}, { stderr: 'fatal: nope', code: 128 }] });
    await expect(ensureWorktrees(g.exec, [...repos, { repo: 'c', repoDir: '/w/c' }], 'feat/x', { ...bases, c: 'main' }, true)).rejects.toThrow('nope');
    expect(acts(g).filter((l) => l.includes('remove'))).toEqual(['-C worktree remove -f -f /w/a/.claude/worktrees/feat-x']);
  });
  it('a repo with no base throws before any git call', async () => {
    const g = git({});
    await expect(ensureWorktrees(g.exec, repos, 'feat/x', { a: 'main' }, false)).rejects.toThrow('no prod branch known for b');
    expect(g.calls).toEqual([]);
  });

  describe('a worktree path that already exists', () => {
    const listing = (path: string, branch: string | null): Answer => ({ stdout: `worktree /elsewhere\nHEAD abc\nbranch refs/heads/main\n\nworktree ${path}\nHEAD def\n${branch === null ? 'detached' : `branch refs/heads/${branch}`}\n\n` });
    const setup = (): { dir: string; cwd: string } => {
      const dir = temp();
      const cwd = join(dir, '.claude', 'worktrees', 'feat-x');
      mkdirSync(cwd, { recursive: true });
      return { dir, cwd };
    };
    it('is reused when its HEAD is the branch, with no worktree add', async () => {
      const { dir, cwd } = setup();
      const g = git({ 'worktree list': listing(cwd, 'feat/x') });
      const out = await ensureWorktrees(g.exec, [{ repo: 'a', repoDir: dir }], 'feat/x', bases, false);
      expect(out).toEqual([{ repo: 'a', repoDir: dir, cwd, created: false, reused: true }]);
      expect(g.calls.some(([a]) => a[2] === 'worktree' && a[3] === 'add')).toBe(false);
    });
    it('is refused, with the reason, when it is on another branch', async () => {
      const { dir, cwd } = setup();
      const g = git({ 'worktree list': listing(cwd, 'other') });
      await expect(ensureWorktrees(g.exec, [{ repo: 'a', repoDir: dir }], 'feat/x', bases, true)).rejects.toThrow(`worktree ${cwd} is on other, not feat/x`);
      expect(g.calls.some(([a]) => a[2] === 'worktree' && a[3] === 'add')).toBe(false);
    });
    it('is refused when it is detached', async () => {
      const { dir, cwd } = setup();
      const g = git({ 'worktree list': listing(cwd, null) });
      await expect(ensureWorktrees(g.exec, [{ repo: 'a', repoDir: dir }], 'feat/x', bases, false)).rejects.toThrow(`worktree ${cwd} is on a detached HEAD, not feat/x`);
    });
    it('is refused when git does not know it as a worktree', async () => {
      const { dir, cwd } = setup();
      const g = git({ 'worktree list': { stdout: 'worktree /elsewhere\nHEAD abc\nbranch refs/heads/feat/x\n\n' } });
      await expect(ensureWorktrees(g.exec, [{ repo: 'a', repoDir: dir }], 'feat/x', bases, false)).rejects.toThrow(`${cwd} exists but is not a worktree`);
    });
    it('is left in place, with its branch, when a later repo fails', async () => {
      const { dir, cwd } = setup();
      const g = git({ 'worktree list': listing(cwd, 'feat/x'), 'worktree add': { stderr: 'fatal: nope', code: 128 }, 'rev-parse': { code: 1 } });
      await expect(ensureWorktrees(g.exec, [{ repo: 'a', repoDir: dir }, { repo: 'b', repoDir: '/w/b' }], 'feat/x', bases, false)).rejects.toThrow('nope');
      expect(g.calls.filter(([a]) => a[2] === 'worktree' && a[3] === 'remove' && a[1] === dir)).toEqual([]);
      expect(g.calls.filter(([a]) => a[2] === 'branch' && a[1] === dir)).toEqual([]);
    });
  });
});
