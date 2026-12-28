import { existsSync, realpathSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { kebab } from '@taskmaster/shared';
import type { Exec } from './exec';

const LINE = '.claude/worktrees/';
const GIT_MS = 30_000;
export const WORKTREE_DIR = (repoDir: string, name: string): string => join(repoDir, '.claude', 'worktrees', name);

async function git(exec: Exec, repoDir: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  return exec('git', ['-C', repoDir, ...args], { cwd: repoDir, timeoutMs: GIT_MS });
}

/** Git names the exclude file: `.git` is a file in a linked worktree or a submodule. */
export async function excludeWorktrees(exec: Exec, repoDir: string): Promise<void> {
  const r = await git(exec, repoDir, ['rev-parse', '--git-path', 'info/exclude']);
  const path = r.stdout.trim();
  if (r.code !== 0 || path === '') throw new Error(r.stderr.trim() || `git rev-parse exited ${r.code}`);
  const file = resolve(repoDir, path);
  let text = '';
  try { text = await readFile(file, 'utf8'); } catch { await mkdir(dirname(file), { recursive: true }); }
  if (text.split('\n').some((l) => l.trim() === LINE)) return;
  await appendFile(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}${LINE}\n`);
}

export interface WorktreeRepo { repo: string; repoDir: string }
/** cwd is null for a repo that is a linked worktree of an earlier one (sharedWith): it is used as it is. */
export interface MadeWorktree { repo: string; repoDir: string; cwd: string | null; created: boolean; reused: boolean; sharedWith?: string }

async function ok(exec: Exec, repoDir: string, args: string[]): Promise<void> {
  const r = await git(exec, repoDir, args);
  if (r.code !== 0) throw new Error(r.stderr.trim() || r.stdout.trim() || `git ${args[0]!} exited ${r.code}`);
}

const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };

/** The git dir the repo's branches live in: one per repository, shared by all its linked worktrees. */
async function commonDir(exec: Exec, repoDir: string): Promise<string | null> {
  const r = await git(exec, repoDir, ['rev-parse', '--git-common-dir']);
  const out = r.stdout.trim();
  return r.code !== 0 || out === '' ? null : real(resolve(repoDir, out));
}

/** The branch git says the worktree at `cwd` is on: null when detached, undefined when git does not list the path. */
async function branchOfWorktree(exec: Exec, repoDir: string, cwd: string): Promise<string | null | undefined> {
  const r = await git(exec, repoDir, ['worktree', 'list', '--porcelain']);
  if (r.code !== 0) throw new Error(r.stderr.trim() || `git worktree list exited ${r.code}`);
  const want = real(cwd);
  for (const block of r.stdout.split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const path = lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
    if (path === undefined || real(path) !== want) continue;
    return lines.find((l) => l.startsWith('branch '))?.slice('branch refs/heads/'.length) ?? null;
  }
  return undefined;
}

/** Every repo gets a worktree of the one branch, main first; a failure undoes the ones made and throws git's message. */
export async function ensureWorktrees(exec: Exec, repos: WorktreeRepo[], branch: string, bases: Record<string, string>, reuse: boolean): Promise<MadeWorktree[]> {
  const missing = repos.find((r) => bases[r.repo] === undefined || bases[r.repo] === '');
  if (missing !== undefined) throw new Error(`no prod branch known for ${missing.repo}`);
  const made: MadeWorktree[] = [];
  const owners = new Map<string, string>();
  let created = false;
  let working: WorktreeRepo | null = null;
  try {
    for (const item of repos) {
      working = item;
      const { repo, repoDir } = item;
      const base = bases[repo]!;
      const common = await commonDir(exec, repoDir);
      const owner = common === null ? undefined : owners.get(common);
      if (owner !== undefined) {
        made.push({ repo, repoDir, cwd: null, created: false, reused: false, sharedWith: owner });
        working = null;
        continue;
      }
      if (common !== null) owners.set(common, repo);
      const cwd = WORKTREE_DIR(repoDir, kebab(branch));
      const hasOrigin = (await git(exec, repoDir, ['remote', 'get-url', 'origin'])).code === 0;
      const isLocal = (await git(exec, repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
      created = false;
      if (existsSync(cwd)) {
        const on = await branchOfWorktree(exec, repoDir, cwd);
        if (on === undefined) throw new Error(`${cwd} exists but is not a worktree`);
        if (on !== branch) throw new Error(`worktree ${cwd} is on ${on ?? 'a detached HEAD'}, not ${branch}`);
        made.push({ repo, repoDir, cwd, created: false, reused: true });
        working = null;
        continue;
      }
      if (reuse && isLocal) {
        await ok(exec, repoDir, ['worktree', 'add', cwd, branch]);
      } else if (reuse) {
        if (hasOrigin) await ok(exec, repoDir, ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
        created = !isLocal;
        await ok(exec, repoDir, ['worktree', 'add', cwd, '-b', branch, '--no-track', `origin/${branch}`]);
      } else {
        if (hasOrigin) {
          const remote = await git(exec, repoDir, ['ls-remote', '--heads', 'origin', branch]);
          if (remote.code === 0 && remote.stdout.trim() !== '') throw new Error(`branch ${branch} exists on origin; tick reuse to work on it`);
          await ok(exec, repoDir, ['fetch', 'origin', base]);
        }
        created = !isLocal;
        await ok(exec, repoDir, ['worktree', 'add', '--no-track', '-b', branch, cwd, hasOrigin ? `origin/${base}` : base]);
      }
      made.push({ repo, repoDir, cwd, created, reused: false });
      working = null;
    }
  } catch (e) {
    // git creates the branch before it fails on a path in the way
    if (working !== null && created) await git(exec, working.repoDir, ['branch', '-D', branch]).catch(() => undefined);
    for (const m of made.toReversed()) {
      if (m.reused || m.cwd === null) continue;
      await git(exec, m.repoDir, ['worktree', 'remove', '-f', '-f', m.cwd]).catch(() => undefined);
      if (m.created) await git(exec, m.repoDir, ['branch', '-D', branch]).catch(() => undefined);
    }
    throw e;
  }
  return made;
}
