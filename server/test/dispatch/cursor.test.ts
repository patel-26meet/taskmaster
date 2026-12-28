import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Dispatch } from '@taskmaster/shared';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CursorRunner, cursorArgs, cursorTerminalArgs, cursorTmuxName, readCursorLog } from '../../src/dispatch/cursor';
import type { Exec, Spawn } from '../../src/dispatch/exec';

const fx = (n: string): string => readFileSync(join(__dirname, '../fixtures', n), 'utf8');
const d = (over: Partial<Dispatch> = {}): Dispatch => ({ id: 'D1', cwd: '/w/wt', worktree: '/w/wt', extraRepos: [], ...over } as Dispatch);
const BASE = ['-p', '--output-format', 'stream-json', '--force'];

describe('cursorArgs', () => {
  it('puts -- before the prompt so a leading dash is safe', () => {
    expect(cursorArgs({ model: null, chatId: null, prompt: '-x', addDirs: [] })).toEqual([...BASE, '--', '-x']);
    expect(cursorArgs({ model: 'm', chatId: 'c', prompt: 'p', addDirs: [] })).toEqual([...BASE, '--model', 'm', '--resume', 'c', '--', 'p']);
  });
});

describe('readCursorLog', () => {
  it('reads the run fixture', () => {
    const text = fx('cursor-run.jsonl');
    const log = readCursorLog(text);
    expect(log.chatId).toBe('11111111-2222-3333-4444-555555555555');
    expect(log.rows.map((r) => r.role)).toEqual(['user', 'tool', 'tool', 'assistant']);
    expect(log.rows[0]!.text).toBe('write a.txt with hi, then say done');
    expect(log.rows[1]!.tool).toEqual({ name: 'editToolCall', summary: 'success', id: 'toolu_01' });
    expect(log.rows[2]!.tool!.name).toBe('shellToolCall');
    expect(log.rows[2]!.result).toEqual({ forToolUseId: 'toolu_02', summary: 'rejected', isError: true });
    expect(log.rows[3]!.text).toBe('Done');
    expect(log.result).toEqual({ ok: true, text: 'Done' });
    expect(log.errorText).toBeNull();
    expect(log.lines).toHaveLength(7);
    const cutAt = text.lastIndexOf('\n') + 1;
    expect(log.bytes).toBe(Buffer.byteLength(text.slice(0, cutAt)));
  });
  it('is_error true is not ok', () => {
    const l = '{"type":"result","subtype":"success","is_error":true,"result":"boom","session_id":"s"}\n';
    expect(readCursorLog(l).result).toEqual({ ok: false, text: 'boom' });
  });
  it('bad key stderr is errorText only', () => {
    const text = fx('cursor-bad-key.txt');
    const log = readCursorLog(text);
    expect(log.result).toBeNull();
    expect(log.rows).toEqual([]);
    expect(log.errorText).toBe(text.trimEnd());
  });
  it('a complete bad line is kept; a parsed last line without newline counts', () => {
    const log = readCursorLog('oops\n{"type":"result","subtype":"success","result":"ok"}');
    expect(log.errorText).toBe('oops');
    expect(log.result).toEqual({ ok: true, text: 'ok' });
  });
});

describe('cursorArgs with addDirs', () => {
  it('puts each --add-dir pair before --', () => {
    expect(cursorArgs({ model: 'm', chatId: null, prompt: 'p', addDirs: ['/a', '/b'] })).toEqual([...BASE, '--model', 'm', '--add-dir', '/a', '--add-dir', '/b', '--', 'p']);
  });
});

describe('CursorRunner', () => {
  it('passes the extra repos worktrees, or their dirs, as --add-dir', () => {
    const calls: string[][] = [];
    const spawn: Spawn = (_f, a) => { calls.push(a); return { pid: 1 }; };
    const r = new CursorRunner({ spawn, exec: async () => ({ stdout: '', stderr: '', code: 0 }), bin: 'c', model: null, logDir: '/l' });
    r.start(d({ extraRepos: [
      { repo: 'a', repoDir: '/w/a', worktree: '/w/a/.claude/worktrees/x', branch: 'x' }, { repo: 'b', repoDir: '/w/b', worktree: null, branch: null },
    ] }), 1, 'go', null);
    expect(calls[0]).toEqual([...BASE, '--add-dir', '/w/a/.claude/worktrees/x', '--add-dir', '/w/b', '--', 'go']);
  });
  it('spawns with the args and a per-run log file', () => {
    const calls: unknown[][] = [];
    const spawn: Spawn = (f, a, o) => { calls.push([f, a, o]); return { pid: 77 }; };
    const r = new CursorRunner({ spawn, exec: async () => ({ stdout: '', stderr: '', code: 0 }), bin: 'cursor-agent', model: 'm', logDir: '/logs' });
    expect(r.start(d(), 2, 'go', 'chat')).toEqual({ pid: 77, logFile: '/logs/D1/run-2.jsonl' });
    expect(calls).toEqual([['cursor-agent', cursorArgs({ model: 'm', chatId: 'chat', prompt: 'go', addDirs: [] }), { cwd: '/w/wt', logFile: '/logs/D1/run-2.jsonl' }]]);
  });
  it('spawns in the worktree even when cwd differs', () => {
    const calls: { cwd: string }[] = [];
    const spawn: Spawn = (_f, _a, o) => { calls.push(o); return { pid: 1 }; };
    const r = new CursorRunner({ spawn, exec: async () => ({ stdout: '', stderr: '', code: 0 }), bin: 'c', model: null, logDir: '/l' });
    r.start(d({ cwd: '/w/repo', worktree: '/w/repo/.claude/worktrees/x' }), 1, 'p', null);
    expect(calls[0]!.cwd).toBe('/w/repo/.claude/worktrees/x');
  });
  it('refuses without a worktree', () => {
    const r = new CursorRunner({ spawn: () => ({ pid: 1 }), exec: async () => ({ stdout: '', stderr: '', code: 0 }), bin: 'c', model: null, logDir: '/l' });
    expect(() => r.start(d({ worktree: null }), 1, 'p', null)).toThrow('cursor needs a worktree');
  });
  it('installed: exit 0 true, 127 false, timeout false', async () => {
    const mk = (exec: Exec) => new CursorRunner({ spawn: () => ({ pid: 1 }), exec, bin: 'c', model: null, logDir: '/l' });
    expect(await mk(async () => ({ stdout: '1', stderr: '', code: 0 })).installed()).toBe(true);
    expect(await mk(async () => ({ stdout: '', stderr: '', code: 127 })).installed()).toBe(false);
    expect(await mk(async () => ({ stdout: '', stderr: 'timed out', code: 1 })).installed()).toBe(false);
  });
});

describe('cursor in tmux', () => {
  const calls: { file: string; args: string[]; cwd: string }[] = [];
  const pasted: string[] = [];
  const mk = (codes: Record<string, number> = {}, chatsDir?: string) => {
    calls.length = 0;
    pasted.length = 0;
    const exec: Exec = async (file, args, o) => {
      calls.push({ file, args, cwd: o.cwd });
      if (args[0] === 'load-buffer') pasted.push(readFileSync(args.at(-1)!, 'utf8'));
      return { stdout: args[0] === 'capture-pane' ? 'screen' : '', stderr: 'no server', code: codes[args[0]!] ?? 0 };
    };
    const logDir = mkdtempSync(join(tmpdir(), 'wb-logs-'));
    return new CursorRunner({ spawn: () => ({ pid: 1 }), exec, bin: 'cursor-agent', model: 'm', logDir, sleep: async () => undefined, ...(chatsDir ? { chatsDir } : {}) });
  };

  it.skipIf(spawnSync('tmux', ['-V']).status !== 0)('the status bar is really off in a real tmux session', async () => {
    const real = (args: string[]) => spawnSync('tmux', args, { encoding: 'utf8' });
    const id = `T${String(process.pid)}`;
    const name = cursorTmuxName(id, 1);
    const exec: Exec = async (_file, args) => {
      if (args[0] === 'new-session') return { stdout: '', stderr: '', code: real(['new-session', '-d', '-s', name, '--', 'sleep', '30']).status ?? 1 };
      if (args[0] === 'set-option') {
        const r = real(args);
        return { stdout: r.stdout, stderr: r.stderr, code: r.status ?? 1 };
      }
      return { stdout: 'screen', stderr: '', code: 0 };
    };
    const runner = new CursorRunner({ spawn: () => ({ pid: 1 }), exec, bin: 'cursor-agent', model: null, logDir: tmpdir(), sleep: async () => undefined });
    try {
      await runner.startTerminal(d({ id }), 1, 'go', null);
      expect(real(['show-options', '-v', '-t', `=${name}:`, 'status']).stdout.trim()).toBe('off');
    } finally {
      real(['kill-session', '-t', `=${name}`]);
    }
  });

  it('names the session after the dispatch and run', () => {
    expect(cursorTmuxName('D1', 2)).toBe('wb-D1-2');
  });

  it('cursorTerminalArgs: exact argv, no prompt', () => {
    expect(cursorTerminalArgs({ bin: 'cursor-agent', name: 'wb-D1-1', cwd: '/w/wt', model: 'm', chatId: 'c', addDirs: ['/a', '/b'] })).toEqual([
      'new-session', '-d', '-s', 'wb-D1-1', '-c', '/w/wt', '-x', '200', '-y', '50', '--', 'cursor-agent', '--trust',
      '--model', 'm', '--resume', 'c', '--add-dir', '/a', '--add-dir', '/b',
    ]);
    expect(cursorTerminalArgs({ bin: 'cursor-agent', name: 'n', cwd: '/w', model: null, chatId: null, addDirs: [] })).toEqual([
      'new-session', '-d', '-s', 'n', '-c', '/w', '-x', '200', '-y', '50', '--', 'cursor-agent', '--trust',
    ]);
  });

  it('startTerminal runs new-session in the worktree, turns the status bar off, then pastes the prompt', async () => {
    const r = mk();
    expect(await r.startTerminal(d(), 2, 'go', 'chat')).toEqual({ tmux: 'wb-D1-2' });
    expect(calls[0]!.args).toEqual(cursorTerminalArgs({ bin: 'cursor-agent', name: 'wb-D1-2', cwd: '/w/wt', model: 'm', chatId: 'chat', addDirs: [] }));
    expect(calls[0]!.cwd).toBe('/w/wt');
    expect(calls[1]!.args).toEqual(['set-option', '-t', '=wb-D1-2:', 'status', 'off']);
    expect(calls.slice(2).map((c) => c.args[0])).toEqual(['capture-pane', 'capture-pane', 'load-buffer', 'paste-buffer', 'send-keys']);
  });

  it('sendPrompt waits for two equal reads, then loads, pastes and presses Enter', async () => {
    const r = mk();
    await r.sendPrompt('wb-D1-1', 'hello');
    expect(calls.map((c) => c.args.slice(0, -1).join(' '))).toEqual([
      'capture-pane -p -t', 'capture-pane -p -t', 'load-buffer -b wb-D1-1',
      'paste-buffer -p -d -b wb-D1-1 -t', 'send-keys -t =wb-D1-1:',
    ]);
    expect(calls[0]!.args.at(-1)).toBe('=wb-D1-1:');
    expect(calls[3]!.args.at(-1)).toBe('=wb-D1-1:');
    expect(calls[4]!.args.at(-1)).toBe('Enter');
    expect(pasted).toEqual(['hello']);
  });

  it('sendPrompt passes a 100 KB prompt and a leading dash through unchanged and removes the file', async () => {
    const r = mk();
    const big = `-x${'a'.repeat(100_000)}`;
    await r.sendPrompt('wb-D1-1', big);
    expect(pasted).toEqual([big]);
    const file = calls.find((c) => c.args[0] === 'load-buffer')!.args.at(-1)!;
    expect(existsSync(file)).toBe(false);
    expect(calls.every((c) => c.args.join(' ').length < 200)).toBe(true);
  });

  it('startTerminal kills the new session when the prompt cannot be pasted', async () => {
    const r = mk({ 'paste-buffer': 1 });
    await expect(r.startTerminal(d(), 1, 'go', null)).rejects.toThrow('tmux could not paste the prompt');
    expect(calls.at(-1)!.args).toEqual(['kill-session', '-t', '=wb-D1-1']);
  });

  it('startTerminal throws when tmux fails or there is no worktree', async () => {
    await expect(mk({ 'new-session': 1 }).startTerminal(d(), 1, 'go', null)).rejects.toThrow('tmux could not start cursor: no server');
    await expect(mk().startTerminal(d({ worktree: null }), 1, 'go', null)).rejects.toThrow('cursor needs a worktree');
  });

  it('alive asks has-session and kill kills the session', async () => {
    expect(await mk().alive('wb-D1-1')).toBe(true);
    expect(calls[0]!.args).toEqual(['has-session', '-t', '=wb-D1-1']);
    expect(await mk({ 'has-session': 1 }).alive('wb-D1-1')).toBe(false);
    await mk().kill('wb-D1-1');
    expect(calls[0]!.args).toEqual(['kill-session', '-t', '=wb-D1-1']);
  });

  it('chatIdFor picks the newest chat of the cwd created since the run began', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-chats-'));
    const chat = (hash: string, id: string, cwd: string, createdAtMs: number) => {
      mkdirSync(join(root, hash, id), { recursive: true });
      writeFileSync(join(root, hash, id, 'meta.json'), JSON.stringify({ cwd, createdAtMs }));
    };
    chat('h1', 'old', '/w/wt', 100);
    chat('h1', 'mine', '/w/wt', 500);
    chat('h2', 'newer', '/w/wt', 900);
    chat('h2', 'other', '/w/else', 950);
    const r = mk({}, root);
    expect(r.chatIdFor('/w/wt', 400)).toBe('newer');
    expect(r.chatIdFor('/w/wt', 1000)).toBeNull();
    expect(mk({}, join(root, 'missing')).chatIdFor('/w/wt', 0)).toBeNull();
  });
});
