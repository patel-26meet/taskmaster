import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { useTempDirs } from './helpers/temp';

// The statusline wrapper is a Python script that Claude Code runs on every refresh of its status line, with the status JSON on stdin.
// These tests run the real script the way the installed command does (python3 -I -S <script> --data <dir> --then <command>), over temp
// directories, and compare what a chained command does under it with what the same command does when bash runs it alone.

const SCRIPT = fileURLToPath(new URL('../../hooks/taskmaster_statusline.py', import.meta.url));
const PYTHON_FLAGS = ['-I', '-S'];   // as the installed command runs it
const SID = '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44';
const KB = 1024;
const MB = 1024 * KB;

const tempDir = useTempDirs('taskmaster-statusline-');

/** The JSON Claude Code gives a statusLine command (the documented fields; Claude Code sends more), for the session `sessionId`. */
function statusJson(sessionId: unknown = SID, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    hook_event_name: 'Status',
    session_id: sessionId,
    transcript_path: `/Users/meet/.claude/projects/-Users-meet-workspace-meet-taskmaster/${String(sessionId)}.jsonl`,
    cwd: '/Users/meet/workspace/meet-taskmaster',
    model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
    workspace: { current_dir: '/Users/meet/workspace/meet-taskmaster', project_dir: '/Users/meet/workspace/meet-taskmaster' },
    version: '2.1.308',
    output_style: { name: 'default' },
    cost: { total_cost_usd: 0.42, total_duration_ms: 45_000, total_api_duration_ms: 2_300, total_lines_added: 156, total_lines_removed: 23 },
    context_window: {
      total_input_tokens: 15_234,
      total_output_tokens: 4_521,
      context_window_size: 1_000_000,
      used_percentage: 13.2,
      remaining_percentage: 86.8,
      current_usage: { input_tokens: 8_500, output_tokens: 1_200, cache_creation_input_tokens: 5_000, cache_read_input_tokens: 118_000 },
    },
    exceeds_200k_tokens: false,
    ...over,
  });
}

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: string;
  ms: number;
}

interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
}

async function collect(child: ReturnType<typeof spawn>, stdin: string | Buffer): Promise<RunResult> {
  const started = performance.now();
  const out: Buffer[] = [];
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  child.stdin?.on('error', () => undefined);   // a command that exits before it has read its stdin must not fail the test
  child.stdin?.end(stdin);
  const [code, signal] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null];
  return { code, signal, stdout: Buffer.concat(out), stderr, ms: performance.now() - started };
}

/** The wrapper, run as the installed command runs it, with `args` after the script. */
function wrapper(args: string[], stdin: string | Buffer, options: RunOptions = {}): Promise<RunResult> {
  const child = spawn('python3', [...PYTHON_FLAGS, SCRIPT, ...args], { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: 'pipe' });
  return collect(child, stdin);
}

/** The command run by bash itself, without the wrapper: what the wrapper has to pass through. */
function bashAlone(command: string, stdin: string | Buffer, options: RunOptions = {}): Promise<RunResult> {
  const child = spawn('/bin/bash', ['-c', command], { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: 'pipe' });
  return collect(child, stdin);
}

/** A statusline directory as the installer names it, <dataDir>/statusline, made unless `make` is false. */
function statuslineDir(make = true): string {
  const dir = join(tempDir(), 'statusline');
  if (make) mkdirSync(dir);
  return dir;
}

// ---------------------------------------------------------------------------------------------------------------------
// The file it writes
// ---------------------------------------------------------------------------------------------------------------------

describe('taskmaster_statusline.py: the file it writes', () => {
  it('writes stdin, byte for byte, to <data>/<session_id>.json, and prints nothing and exits 0 when there is no --then', async () => {
    const data = statuslineDir();
    // Not the way JSON.stringify writes it: the file is what came on stdin, not the JSON read and written again.
    const stdin = Buffer.from(`{ "session_id" : "${SID}",\n  "model": {"id": "claude-opus-5-5", "display_name": "Opus — 5.5 😀"},\t"context_window": {"context_window_size": 1000000} }\n`, 'utf8');

    const run = await wrapper(['--data', data], stdin);

    expect(run).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(run.stdout.length).toBe(0);
    expect(readdirSync(data)).toEqual([`${SID}.json`]);
    expect(readFileSync(join(data, `${SID}.json`)).equals(stdin)).toBe(true);
  });

  it('keeps one file per session, the last refresh of each', async () => {
    const data = statuslineDir();
    const other = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';

    await wrapper(['--data', data], statusJson(SID, { version: 'first' }));
    await wrapper(['--data', data], statusJson(other));
    await wrapper(['--data', data], statusJson(SID, { version: 'second' }));

    expect(readdirSync(data).toSorted()).toEqual([`${SID}.json`, `${other}.json`].toSorted());
    expect(readFileSync(join(data, `${SID}.json`), 'utf8')).toBe(statusJson(SID, { version: 'second' }));
    expect(readFileSync(join(data, `${other}.json`), 'utf8')).toBe(statusJson(other));
  });

  it('replaces the file in one step: each refresh is a new file renamed over the last, and nothing else is left beside it', async () => {
    const data = statuslineDir();
    await wrapper(['--data', data], statusJson(SID, { version: 'first' }));
    const inode = statSync(join(data, `${SID}.json`)).ino;

    await wrapper(['--data', data], statusJson(SID, { version: 'second' }));

    expect(statSync(join(data, `${SID}.json`)).ino).not.toBe(inode);   // what a reader had open was the old file, whole
    expect(readdirSync(data)).toEqual([`${SID}.json`]);
  });

  it('is never seen half written: a reader that keeps reading the file through 30 refreshes of 256 KB only ever reads a whole one', async () => {
    const data = statuslineDir();
    const file = join(data, `${SID}.json`);
    const payloads = ['a', 'b'].map((letter) => statusJson(SID, { filler: letter.repeat(256 * KB) }));
    await wrapper(['--data', data], payloads[0] ?? '');
    let writing = true;
    const writes = (async () => {
      for (let i = 1; i <= 30; i += 1) await wrapper(['--data', data], payloads[i % 2] ?? '');
    })().finally(() => (writing = false));

    let reads = 0;
    let torn = 0;
    while (writing) {
      const text = readFileSync(file, 'utf8');
      if (!payloads.includes(text)) torn += 1;
      reads += 1;
      await new Promise((resolve) => setImmediate(resolve));
    }
    await writes;

    expect(torn).toBe(0);
    expect(reads).toBeGreaterThan(30);
    expect(readdirSync(data)).toEqual([`${SID}.json`]);
  });

  it('makes the statusline directory when it is not there yet, but no directory above it', async () => {
    const data = statuslineDir(false);
    const missingParent = join(tempDir(), 'no-data-dir', 'statusline');

    const made = await wrapper(['--data', data], statusJson());
    const notMade = await wrapper(['--data', missingParent], statusJson());

    expect(readFileSync(join(data, `${SID}.json`), 'utf8')).toBe(statusJson());
    expect(existsSync(join(missingParent, '..'))).toBe(false);
    for (const run of [made, notMade]) expect(run).toMatchObject({ code: 0, signal: null, stderr: '' });
  });

  it('writes nothing for a session_id that is not made of letters, digits, _ and - only', async () => {
    const data = statuslineDir();
    const ids: unknown[] = ['', 'a/b', '../escape', 'a.b', '.hidden', 'a b', `${SID}\n`, `\n${SID}`, 'é', 'a\u0000b', 'x'.repeat(300), 7, null, true, ['a'], { id: 'a' }];
    const inputs = [statusJson(SID, { session_id: undefined }), ...ids.map((id) => statusJson(id))];   // the first has no session_id at all

    for (const stdin of inputs) {
      const run = await wrapper(['--data', data], stdin);

      expect(run, stdin.slice(0, 60)).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(run.stdout.length, stdin.slice(0, 60)).toBe(0);
    }
    expect(readdirSync(data)).toEqual([]);
    expect(readdirSync(join(data, '..'))).toEqual(['statusline']);   // nothing got out of the directory either
  });

  it('writes nothing for stdin that is not a JSON object, and says nothing about it', async () => {
    const data = statuslineDir();
    const inputs: (string | Buffer)[] = ['', 'not json', `{"session_id": "${SID}"`, '[1, 2]', `["${SID}"]`, '"text"', 'null', '7', Buffer.from([0xff, 0xfe, 0x00, 0x80]), '['.repeat(100_000)];

    for (const stdin of inputs) {
      const run = await wrapper(['--data', data], stdin);

      expect(run, String(stdin).slice(0, 40)).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(run.stdout.length).toBe(0);
    }
    expect(readdirSync(data)).toEqual([]);
  });

  it('writes nothing, and makes nothing, without --data or with a relative one', async () => {
    const cwd = tempDir();

    const without = await wrapper([], statusJson(), { cwd });
    const relative = await wrapper(['--data', 'statusline'], statusJson(), { cwd });
    const dangling = await wrapper(['--data'], statusJson(), { cwd });

    for (const run of [without, relative, dangling]) expect(run).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(readdirSync(cwd)).toEqual([]);
  });

  it('is silent when the file cannot be written, and leaves no file of its own behind', async () => {
    const aFile = join(tempDir(), 'statusline');
    writeFileSync(aFile, 'not a directory');
    const taken = statuslineDir();
    mkdirSync(join(taken, `${SID}.json`));   // a directory where the file goes: the rename fails

    const notADirectory = await wrapper(['--data', aFile], statusJson());
    const notAFile = await wrapper(['--data', taken], statusJson());

    for (const run of [notADirectory, notAFile]) {
      expect(run).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(run.stdout.length).toBe(0);
    }
    expect(readFileSync(aFile, 'utf8')).toBe('not a directory');
    expect(readdirSync(taken)).toEqual([`${SID}.json`]);
    expect(statSync(join(taken, `${SID}.json`)).isDirectory()).toBe(true);
  });

  // A directory that cannot be written to refuses the new file, but root writes to it anyway.
  it.skipIf(process.getuid?.() === 0)('is silent when the directory is read-only', async () => {
    const data = statuslineDir();
    chmodSync(data, 0o555);
    try {
      const run = await wrapper(['--data', data, '--then', 'cat'], statusJson());

      expect(run).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(run.stdout.toString('utf8')).toBe(statusJson());
      expect(readdirSync(data)).toEqual([]);
    } finally {
      chmodSync(data, 0o755);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The command it wraps
// ---------------------------------------------------------------------------------------------------------------------

describe('taskmaster_statusline.py --then <command>', () => {
  it('runs the command on the same stdin and passes its stdout through, byte for byte', async () => {
    const data = statuslineDir();
    const stdin = Buffer.from(statusJson(SID, { note: 'naïve café — 日本語 😀 "quoted" \\ back\nslash' }), 'utf8');

    const run = await wrapper(['--data', data, '--then', 'cat'], stdin);

    expect(run).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(run.stdout.equals(stdin)).toBe(true);
    expect(readFileSync(join(data, `${SID}.json`)).equals(stdin)).toBe(true);   // and the file is written too
  });

  it('passes the exit code through: --then "exit 3" exits 3 and prints nothing', async () => {
    const run = await wrapper(['--data', statuslineDir(), '--then', 'exit 3'], statusJson());

    expect(run).toMatchObject({ code: 3, signal: null, stderr: '' });
    expect(run.stdout.length).toBe(0);
  });

  it('passes stdout, stderr and the exit code through together, as bash alone gives them', async () => {
    const command = 'read -r first; printf "%s|" "${first:0:15}"; echo out; echo err >&2; exit 7';

    const wrapped = await wrapper(['--data', statuslineDir(), '--then', command], statusJson());
    const alone = await bashAlone(command, statusJson());

    expect(wrapped.code).toBe(7);
    expect(wrapped.stdout.toString('utf8')).toBe('{"hook_event_na|out\n');
    expect(wrapped.stderr).toBe('err\n');
    expect([wrapped.code, wrapped.signal, wrapped.stdout.toString('utf8'), wrapped.stderr]).toEqual([alone.code, alone.signal, alone.stdout.toString('utf8'), alone.stderr]);
  });

  it('runs the command with /bin/bash -c, in the directory and with the environment it was started with', async () => {
    const cwd = tempDir();

    const run = await wrapper(['--data', statuslineDir(), '--then', 'echo "$0"; pwd -P; echo "$TASKMASTER_PROBE"; [[ -n "$BASH_VERSION" ]] && echo bash'], statusJson(), {
      cwd,
      env: { TASKMASTER_PROBE: 'probe value' },
    });

    expect(run).toMatchObject({ code: 0, stderr: '' });
    expect(run.stdout.toString('utf8')).toBe(`/bin/bash\n${realpathSync(cwd)}\nprobe value\nbash\n`);
  });

  it('runs the command once the file is written: the command can read the file of this refresh', async () => {
    const data = statuslineDir();

    const run = await wrapper(['--data', data, '--then', `cat "${join(data, `${SID}.json`)}"`], statusJson(SID, { version: 'this refresh' }));

    expect(run.stdout.toString('utf8')).toBe(statusJson(SID, { version: 'this refresh' }));
  });

  it('gives the command the whole of a stdin that is larger than a pipe holds', async () => {
    const big = statusJson(SID, { filler: 'z'.repeat(MB) });

    const counted = await wrapper(['--data', statuslineDir(), '--then', 'wc -c'], big);
    const echoed = await wrapper(['--data', statuslineDir(), '--then', 'cat'], big);

    expect(counted).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(counted.stdout.toString('utf8').trim()).toBe(String(Buffer.byteLength(big)));
    expect(echoed.stdout.toString('utf8')).toBe(big);
  });

  it('does not wait for a command that reads none of a large stdin, and leaves nothing running that holds its output open', async () => {
    const big = statusJson(SID, { filler: 'z'.repeat(MB) });

    const run = await wrapper(['--data', statuslineDir(), '--then', 'exit 3'], big);

    expect(run).toMatchObject({ code: 3, signal: null, stderr: '' });
    expect(run.ms).toBeLessThan(5_000);

    // 'close' comes once stdout and stderr are closed by every process that had them. A command that leaves a job running that holds neither is over when it
    // is over. Bash gives a job it starts with & /dev/null for its stdin, so the second command keeps the pipe of the stdin open in a job of its own, unread:
    // the helper that writes the rest of the stdin into that pipe is then still writing when the command is over, and it must not hold the output either.
    for (const command of ['sleep 2 >/dev/null 2>&1 & echo hi', 'exec 3<&0; sleep 2 <&3 >/dev/null 2>&1 & echo hi']) {
      const background = await wrapper(['--data', statuslineDir(), '--then', command], big);

      expect(background, command).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(background.stdout.toString('utf8'), command).toBe('hi\n');
      expect(background.ms, command).toBeLessThan(1_000);
    }
  });

  it('leaves SIGPIPE to the command as bash alone does: yes | head -n 1 says nothing of a broken pipe', async () => {
    const command = 'yes | head -n 1';

    const wrapped = await wrapper(['--data', statuslineDir(), '--then', command], statusJson());
    const alone = await bashAlone(command, statusJson());

    expect(wrapped.stdout.toString('utf8')).toBe('y\n');
    expect(wrapped.stderr).toBe('');
    expect({ code: wrapped.code, signal: wrapped.signal, stderr: wrapped.stderr }).toEqual({ code: alone.code, signal: alone.signal, stderr: alone.stderr });
  });

  it('ends the way the command ends when a signal kills it', async () => {
    const command = 'kill -TERM $$';

    const wrapped = await wrapper(['--data', statuslineDir(), '--then', command], statusJson());
    const alone = await bashAlone(command, statusJson());

    expect(alone.signal).toBe('SIGTERM');
    expect({ code: wrapped.code, signal: wrapped.signal }).toEqual({ code: alone.code, signal: alone.signal });
  });

  it('still runs the command, on the same stdin, when the taskmaster part fails or has nothing to do', async () => {
    const aFile = join(tempDir(), 'statusline');
    writeFileSync(aFile, 'not a directory');
    const cases: { args: string[]; stdin: string | Buffer }[] = [
      { args: ['--data', statuslineDir()], stdin: 'not json at all' },
      { args: ['--data', statuslineDir()], stdin: statusJson('../escape') },
      { args: ['--data', statuslineDir()], stdin: Buffer.from([0xff, 0xfe, 0x00, 0x80]) },
      { args: ['--data', statuslineDir()], stdin: '' },
      { args: ['--data', aFile], stdin: statusJson() },
      { args: ['--data', join(tempDir(), 'missing', 'statusline')], stdin: statusJson() },
      { args: [], stdin: statusJson() },
    ];

    for (const { args, stdin } of cases) {
      const run = await wrapper([...args, '--then', 'cat'], stdin);

      expect(run, args.join(' ')).toMatchObject({ code: 0, signal: null, stderr: '' });
      expect(run.stdout.equals(Buffer.from(stdin)), args.join(' ')).toBe(true);
    }
  });

  it('runs an empty command as bash does: nothing printed, exit 0', async () => {
    const run = await wrapper(['--data', statuslineDir(), '--then', ''], statusJson());

    expect(run).toMatchObject({ code: 0, signal: null, stderr: '' });
    expect(run.stdout.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The script itself
// ---------------------------------------------------------------------------------------------------------------------

describe('taskmaster_statusline.py itself', () => {
  it('is a python3 script that imports only the standard library, and nothing that runs a child to wait for: it becomes the command', () => {
    const source = readFileSync(SCRIPT, 'utf8');

    expect(source.startsWith('#!/usr/bin/env python3\n')).toBe(true);
    const imported = [...source.matchAll(/^\s*(?:import|from)\s+([\w.]+)/gm)].map((match) => (match[1] ?? '').split('.')[0]);
    expect(new Set(imported)).toEqual(new Set(['os', 'sys', 'json', 're', 'signal']));
  });
});
