import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listRepos } from '../../src/dispatch/repos';

let root = '';
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('listRepos', () => {
  it('finds repos three levels down, so Backend/pipelines/* can be picked', () => {
    root = mkdtempSync(join(tmpdir(), 'wb-repos-'));
    for (const p of ['Backend/pipelines/background-job-runner/.git', 'Backend/auth/.git', 'a/b/c/d/.git']) mkdirSync(join(root, p), { recursive: true });
    expect(listRepos(root).map((r) => r.repo)).toEqual(['Backend/auth', 'Backend/pipelines/background-job-runner']);
  });

  it('lists real repos at depth 2 and skips noise', () => {
    root = mkdtempSync(join(tmpdir(), 'wb-repos-'));
    for (const p of ['a/.git', 'b/c/.git', 'node_modules/x/.git', '.hidden/.git', 'a/.claude/worktrees/w/.git', 'd/e/f/.git']) {
      mkdirSync(join(root, p), { recursive: true });
    }
    expect(listRepos(root, 2).sort((x, y) => x.repo.localeCompare(y.repo))).toEqual([
      { repo: 'a', dir: join(root, 'a') },
      { repo: 'b/c', dir: join(root, 'b/c') },
    ]);
  });
});
