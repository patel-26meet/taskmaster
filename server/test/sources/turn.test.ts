import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { branchAt, isCheck, outcomeOf, TEST_OR_BUILD, turnFacts } from '../../src/sources/turn';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-turn-');
const T0 = Date.UTC(2026, 9, 30, 9, 0, 0);

function rows(name: string): unknown[] {
  return readFileSync(join(__dirname, '..', 'fixtures', name), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

describe('turnFacts', () => {
  it('collects edits, a commit, the push, the failed test and the last message', () => {
    expect(turnFacts(rows('turn-full.jsonl'))).toEqual({
      startedAt: T0 + 1000, endedAt: null, toolCalls: 6, filesEdited: ['/repo/a.ts', '/repo/b.ts'],
      commits: [{ sha: '1a2b3c4', message: 'fix(x): y' }], pushed: true, failedCommand: 'npm test',
      lastMessage: 'Two files changed, tests fail in a.test.ts.', lastText: 'Two files changed, tests fail in a.test.ts.',
    });
  });

  it('is null without a prompt, and counts no tools for a plain answer', () => {
    expect(turnFacts([])).toBeNull();
    expect(turnFacts(rows('turn-none.jsonl'))).toMatchObject({ toolCalls: 0, filesEdited: [], pushed: false });
  });

  it('keeps only the last prompt\'s turn', () => {
    expect(turnFacts(rows('turn-two.jsonl'))).toMatchObject({ startedAt: T0 + 10_000, filesEdited: ['/repo/c.ts'], lastMessage: 'Second done.' });
  });

  it('starts again after /clear', () => {
    const facts = turnFacts(rows('turn-clear.jsonl'));
    expect(facts).toMatchObject({ startedAt: T0 + 11_000, filesEdited: ['/repo/c.ts'], toolCalls: 1 });
    expect(turnFacts(rows('turn-clear.jsonl').slice(0, 5))).toBeNull();
  });

  it('does not call a push or a test failed when the result is not an error', () => {
    const ok = rows('turn-full.jsonl').map((row: any) =>
      JSON.stringify(row).includes('FAIL') ? { ...row, message: { ...row.message, content: [{ ...row.message.content[0], is_error: false }] } } : row);
    expect(turnFacts(ok)).toMatchObject({ failedCommand: null, pushed: true });
  });

  it('does not count a push whose result is an error', () => {
    const bad = rows('turn-full.jsonl').map((row: any) =>
      row.message?.content?.[0]?.tool_use_id === 't5' ? { ...row, message: { ...row.message, content: [{ ...row.message.content[0], is_error: true }] } } : row);
    expect(turnFacts(bad)).toMatchObject({ pushed: false });
  });

  it('clears the failed command when a later run passes', () => {
    expect(turnFacts(rows('turn-recovered.jsonl'))).toMatchObject({ failedCommand: null, filesEdited: ['/repo/a.ts'] });
  });

  it('reads commits from any result line: root commit, detached HEAD, hook output first', () => {
    expect(turnFacts(rows('turn-commit.jsonl'))?.commits).toEqual([{ sha: '9f8e7d6', message: 'feat: init' }, { sha: 'abcdef1', message: 'wip' }]);
  });

  it('starts a turn at a slash command row that begins with <command-message>', () => {
    expect(turnFacts(rows('turn-command.jsonl'))).toMatchObject({ startedAt: T0 + 10_000, filesEdited: ['/repo/r.ts'], lastMessage: 'Reviewed.' });
  });

  it('keeps an edit with no result, and a question as the last message', () => {
    expect(turnFacts(rows('turn-killed.jsonl'))).toMatchObject({ toolCalls: 2, filesEdited: ['/repo/a.ts'], failedCommand: null, lastMessage: null, lastText: null });
    expect(turnFacts(rows('turn-question.jsonl'))?.lastMessage).toBe('Done with the edit. Should I also fix b.ts?');
  });

  it('ignores rows of a subagent and rows that are not objects', () => {
    const noisy = [...rows('turn-none.jsonl'), 'x', null, { type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', id: 's', name: 'Edit', input: { file_path: '/z' } }] } }];
    expect(turnFacts(noisy)).toMatchObject({ toolCalls: 0, filesEdited: [] });
  });
});

describe('TEST_OR_BUILD', () => {
  it('matches the commands of the spec and not others', () => {
    for (const command of ['npm test', 'pnpm run build', 'npx vitest run', 'go test ./...', 'pytest -x', 'make all', 'tsc --noEmit']) expect(TEST_OR_BUILD.test(command)).toBe(true);
    for (const command of ['ls -la', 'git status', 'npm install']) expect(TEST_OR_BUILD.test(command)).toBe(false);
  });
});

describe('outcomeOf', () => {
  const turn = { startedAt: 100, endedAt: 200, toolCalls: 1, filesEdited: [], commits: [], pushed: false, failedCommand: null, lastMessage: null, lastText: null };
  it('is badly for a process that is gone or an API error inside the turn', () => {
    expect(outcomeOf(turn, 'process gone', null)).toBe('badly');
    expect(outcomeOf(turn, null, { at: 150 })).toBe('badly');
    expect(outcomeOf(turn, null, { at: 50 })).toBe('done');
    expect(outcomeOf(turn, null, { at: 250 })).toBe('done');
    expect(outcomeOf({ ...turn, endedAt: null }, null, { at: 250 })).toBe('badly');
  });
  it('is failures with a failed command, else done', () => {
    expect(outcomeOf({ ...turn, failedCommand: 'npm test' }, 'exit', null)).toBe('failures');
    expect(outcomeOf(turn, null, null)).toBe('done');
  });
});

describe('branchAt', () => {
  it('reads an attached and a detached HEAD, walking up', () => {
    const dir = tempDir();
    mkdirSync(join(dir, '.git'));
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feat/x\n');
    expect(branchAt(join(dir, 'a', 'b'))).toBe('feat/x');
    writeFileSync(join(dir, '.git', 'HEAD'), '1234567890abcdef1234567890abcdef12345678\n');
    expect(branchAt(dir)).toBe('detached@1234567');
  });

  it('follows the gitdir pointer of a worktree', () => {
    const dir = tempDir();
    const real = join(dir, 'main', '.git', 'worktrees', 'wt');
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, 'HEAD'), 'ref: refs/heads/wt-branch\n');
    mkdirSync(join(dir, 'wt'));
    writeFileSync(join(dir, 'wt', '.git'), `gitdir: ${real}\n`);
    expect(branchAt(join(dir, 'wt'))).toBe('wt-branch');
  });

  it('is null outside a repository, for a bad pointer and for nothing', () => {
    const dir = tempDir();
    expect(branchAt(dir)).toBeNull();
    writeFileSync(join(dir, '.git'), 'garbage');
    expect(branchAt(dir)).toBeNull();
    expect(branchAt('')).toBeNull();
    expect(branchAt(join(dir, 'missing', 'deep'))).toBeNull();
  });

  it('reads a real repository', () => {
    const dir = tempDir();
    execFileSync('git', ['init', '-q', '-b', 'trunk', dir]);
    expect(branchAt(dir)).toBe('trunk');
  });
});

describe('isCheck', () => {
  it('counts a test or build at the start of a command or after && ; || |', () => {
    for (const command of ['npm test', 'cd web && npm run build', 'ls; make all', 'a || pytest', 'cat x | tsc', 'CI=1 npx vitest run', 'npm test && git commit -m x']) expect(isCheck(command)).toBe(true);
  });

  it('ignores words inside quotes, mid-command words and any git commit', () => {
    for (const command of ['git commit -m "make tests pass"', "echo 'npm test'", 'git add . && git commit -m "tsc fix"', 'cat makefile', 'ls tsc-notes']) expect(isCheck(command)).toBe(false);
  });
});

describe('a commit message that says make', () => {
  const call = (id: string, command: string, isError: boolean, at: number) => [
    { type: 'assistant', timestamp: new Date(T0 + at).toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } },
    { type: 'user', timestamp: new Date(T0 + at + 1).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: isError ? 'hook failed' : 'ok' }] } },
  ];
  const prompt = { type: 'user', timestamp: new Date(T0).toISOString(), origin: { kind: 'human' }, message: { role: 'user', content: 'go' } };

  it('leaves a failed test alone when only the commit fails', () => {
    const turn = turnFacts([prompt, ...call('a', 'npm test', true, 10), ...call('b', 'git commit -m "make tests pass"', false, 20)]);
    expect(turn?.failedCommand).toBe('npm test');
  });

  it('does not make a failed commit a failed command', () => {
    expect(turnFacts([prompt, ...call('b', 'git commit -m "make tests pass"', true, 20)])?.failedCommand).toBeNull();
  });
});
