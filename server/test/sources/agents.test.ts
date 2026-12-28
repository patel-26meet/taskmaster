import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { parseAgentsJson, runAgentsJson, runAgentsJsonStrict } from '../../src/sources/agents';

const fixtureText = readFileSync(new URL('../fixtures/agents.json', import.meta.url), 'utf8');

const INTERACTIVE_ID = '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44';
const BACKGROUND_ID = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';

describe('parseAgentsJson', () => {
  it('returns both fixture entries, with waitingFor null on the one that is not waiting', () => {
    expect(parseAgentsJson(fixtureText)).toEqual([
      {
        id: null, // the CLI omits `id` on interactive entries
        sessionId: INTERACTIVE_ID,
        name: 'demo-app-a1',
        cwd: '/Users/meet/workspace/demo-app',
        pid: 41001,
        startedAt: 1790237010363,
        kind: 'interactive',
        state: null, // and `state`
        status: 'idle',
        waitingFor: null,
      },
      {
        id: 'b7d91e60',
        sessionId: BACKGROUND_ID,
        name: 'Fix flaky login test',
        cwd: '/Users/meet/workspace/demo-app',
        pid: 41002,
        startedAt: 1790237100000,
        kind: 'background',
        state: 'blocked',
        status: 'waiting',
        waitingFor: 'permission prompt',
      },
    ]);
  });

  it('returns [] for text that is not JSON', () => {
    expect(parseAgentsJson('not json')).toEqual([]);
    expect(parseAgentsJson('')).toEqual([]);
    expect(parseAgentsJson('[{"sessionId": "cut off mid-row"')).toEqual([]);
  });

  it('returns [] when the JSON is not an array', () => {
    expect(parseAgentsJson('{"agents": []}')).toEqual([]);
    expect(parseAgentsJson('null')).toEqual([]);
    expect(parseAgentsJson('42')).toEqual([]);
    expect(parseAgentsJson('"text"')).toEqual([]);
  });

  it('keeps a finished background entry that has no pid and no status', () => {
    const row = {
      id: 'ee725238',
      cwd: '/Users/meet/workspace/api',
      kind: 'background',
      startedAt: 1790678563867,
      sessionId: 'ee725238-95d5-4d26-8f92-e7a33efeb35d',
      name: 'Add pagination edge cases',
      state: 'done',
    };

    expect(parseAgentsJson(JSON.stringify([row]))).toEqual([
      {
        id: 'ee725238',
        sessionId: 'ee725238-95d5-4d26-8f92-e7a33efeb35d',
        name: 'Add pagination edge cases',
        cwd: '/Users/meet/workspace/api',
        pid: null,
        startedAt: 1790678563867,
        kind: 'background',
        state: 'done',
        status: null,
        waitingFor: null,
      },
    ]);
  });

  it('skips rows without a string sessionId and keeps the good ones around them', () => {
    const rows = [
      null,
      7,
      'a string',
      ['an array'],
      {},
      { sessionId: 12 },
      { sessionId: null },
      { sessionId: '' },
      { sessionId: 'good-1' },
      { name: 'no session id' },
      { sessionId: 'good-2' },
    ];

    expect(parseAgentsJson(JSON.stringify(rows)).map((entry) => entry.sessionId)).toEqual(['good-1', 'good-2']);
  });

  it('ignores unknown keys instead of passing them through', () => {
    const row = { sessionId: 's1', name: 'n', futureField: { nested: true }, anotherOne: 1, waitingFor: 'dialog open' };

    const [entry] = parseAgentsJson(JSON.stringify([row]));

    expect(entry).toEqual({
      id: null,
      sessionId: 's1',
      name: 'n',
      cwd: '',
      pid: null,
      startedAt: 0,
      kind: 'interactive',
      state: null,
      status: null,
      waitingFor: 'dialog open',
    });
  });

  it('fills defaults for a row that carries nothing but a sessionId', () => {
    expect(parseAgentsJson('[{"sessionId":"only-id"}]')).toEqual([
      {
        id: null,
        sessionId: 'only-id',
        name: '',
        cwd: '',
        pid: null,
        startedAt: 0,
        kind: 'interactive',
        state: null,
        status: null,
        waitingFor: null,
      },
    ]);
  });

  it('coerces startedAt to epoch ms: numbers pass, ISO strings parse, anything else is 0', () => {
    const rows = [
      { sessionId: 'ms', startedAt: 1790237010363 },
      { sessionId: 'iso', startedAt: '2026-10-22T08:00:00.000Z' },
      { sessionId: 'garbage', startedAt: 'yesterday' },
      // Date.parse alone reads these loose forms as dates (V8: "12" is December 2001), so only ISO-shaped strings reach it.
      { sessionId: 'twelve', startedAt: '12' },
      { sessionId: 'slashes', startedAt: '10/22/2026' },
      { sessionId: 'null', startedAt: null },
      { sessionId: 'object', startedAt: {} },
      { sessionId: 'missing' },
    ];

    const startedAt = Object.fromEntries(
      parseAgentsJson(JSON.stringify(rows)).map((entry) => [entry.sessionId, entry.startedAt]),
    );

    expect(startedAt).toEqual({
      ms: 1790237010363,
      iso: 1792656000000,
      garbage: 0,
      twelve: 0,
      slashes: 0,
      null: 0,
      object: 0,
      missing: 0,
    });
  });

  // One rule for text in every source (util/values.ts): blank is no text, and text is given trimmed.
  it('takes a string of nothing but whitespace for no text, and trims the rest', () => {
    const [entry] = parseAgentsJson(
      JSON.stringify([{ sessionId: '  s-1  ', id: '   ', name: ' Fix the login test ', cwd: '\n\t', state: '  blocked ', status: ' ', waitingFor: '\n' }]),
    );

    expect(entry).toEqual({
      id: null,
      sessionId: 's-1',
      name: 'Fix the login test',
      cwd: '',
      pid: null,
      startedAt: 0,
      kind: 'interactive',
      state: 'blocked',
      status: null,
      waitingFor: null,
    });
    expect(parseAgentsJson(JSON.stringify([{ sessionId: '   ' }, { sessionId: '\n' }]))).toEqual([]);
  });

  it('treats a pid that is not a positive integer as absent', () => {
    const rows = [
      { sessionId: 'ok', pid: 4242 },
      { sessionId: 'string', pid: '4242' },
      { sessionId: 'zero', pid: 0 },
      { sessionId: 'negative', pid: -3 },
      { sessionId: 'fraction', pid: 1.5 },
      { sessionId: 'null', pid: null },
    ];

    const pids = Object.fromEntries(parseAgentsJson(JSON.stringify(rows)).map((entry) => [entry.sessionId, entry.pid]));

    expect(pids).toEqual({ ok: 4242, string: null, zero: null, negative: null, fraction: null, null: null });
  });

  it('keeps unrecognised state and status strings, and turns empty or non-string ones into null', () => {
    const rows = [
      { sessionId: 'new-values', state: 'archived', status: 'sleeping', waitingFor: 'a new reason' },
      { sessionId: 'empty', state: '', status: '', waitingFor: '' },
      { sessionId: 'wrong-type', state: 3, status: true, waitingFor: ['x'] },
    ];

    const [newValues, empty, wrongType] = parseAgentsJson(JSON.stringify(rows));

    expect([newValues.state, newValues.status, newValues.waitingFor]).toEqual(['archived', 'sleeping', 'a new reason']);
    expect([empty.state, empty.status, empty.waitingFor]).toEqual([null, null, null]);
    expect([wrongType.state, wrongType.status, wrongType.waitingFor]).toEqual([null, null, null]);
  });
});

describe('runAgentsJson', () => {
  it('resolves [] when the exec rejects (missing binary, non-zero exit, timeout)', async () => {
    const exec = vi.fn(async () => {
      throw new Error('spawn claude ENOENT');
    });

    await expect(runAgentsJson(exec)).resolves.toEqual([]);
    expect(exec).toHaveBeenCalledOnce();
  });

  it('resolves [] when the exec throws before returning a promise', async () => {
    const exec = () => {
      throw new Error('synchronous failure');
    };

    await expect(runAgentsJson(exec)).resolves.toEqual([]);
  });

  it('resolves [] when the command succeeds but prints something that is not JSON', async () => {
    await expect(runAgentsJson(async () => ({ stdout: 'not json' }))).resolves.toEqual([]);
  });

  it('runs `claude agents --json --all` with a 5 s SIGKILL timeout and a roomy buffer, and parses its stdout', async () => {
    const exec = vi.fn(
      async (_file: string, _args: string[], _options: { timeout: number; maxBuffer: number; killSignal: string }) => ({
        stdout: fixtureText,
      }),
    );

    const entries = await runAgentsJson(exec);

    expect(entries.map((entry) => entry.sessionId)).toEqual([INTERACTIVE_ID, BACKGROUND_ID]);
    expect(exec).toHaveBeenCalledOnce();
    const [file, args, options] = exec.mock.calls[0];
    expect(file).toBe('claude');
    expect(args).toEqual(['agents', '--json', '--all']);
    expect(options.timeout).toBe(5000);
    // The default SIGTERM can be ignored by a hung `claude`, which would leave the promise (and every refresh) pending.
    expect(options.killSignal).toBe('SIGKILL');
    expect(options.maxBuffer).toBeGreaterThanOrEqual(8 * 1024 * 1024);
  });
});

describe('runAgentsJsonStrict', () => {
  it('rejects with the error of the exec when the command cannot run (missing binary, non-zero exit, timeout)', async () => {
    const failure = new Error('spawn claude ENOENT');
    const exec = vi.fn(async () => {
      throw failure;
    });

    await expect(runAgentsJsonStrict(exec)).rejects.toBe(failure);
    expect(exec).toHaveBeenCalledOnce();
  });

  it('rejects when the exec throws before returning a promise', async () => {
    const exec = () => {
      throw new Error('synchronous failure');
    };

    await expect(runAgentsJsonStrict(exec)).rejects.toThrow('synchronous failure');
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['empty output', ''],
    ['an array that was cut off', '[{"sessionId": "cut off mid-row"'],
  ])('rejects when the output is %s', async (_label, stdout) => {
    await expect(runAgentsJsonStrict(async () => ({ stdout }))).rejects.toBeInstanceOf(SyntaxError);
  });

  it.each(['{"agents": []}', 'null', '42', '"text"', 'true'])('rejects when the output is JSON but not an array: %s', async (stdout) => {
    await expect(runAgentsJsonStrict(async () => ({ stdout }))).rejects.toThrow(/JSON array/);
  });

  it('resolves the entries of good output, the same ones parseAgentsJson gives', async () => {
    const entries = await runAgentsJsonStrict(async () => ({ stdout: fixtureText }));

    expect(entries.map((entry) => entry.sessionId)).toEqual([INTERACTIVE_ID, BACKGROUND_ID]);
    expect(entries).toEqual(parseAgentsJson(fixtureText));
  });

  it('resolves [] for an empty array: a clean answer of "no sessions" is not a failure', async () => {
    await expect(runAgentsJsonStrict(async () => ({ stdout: '[]\n' }))).resolves.toEqual([]);
  });

  it('skips rows that are not sessions and still resolves the good ones, as the tolerant parser does', async () => {
    const stdout = JSON.stringify([null, 7, {}, { sessionId: '' }, { sessionId: 'good-1' }, { name: 'no id' }, { sessionId: 'good-2' }]);

    const entries = await runAgentsJsonStrict(async () => ({ stdout }));

    expect(entries.map((entry) => entry.sessionId)).toEqual(['good-1', 'good-2']);
  });

  it('runs the same command with the same options as runAgentsJson', async () => {
    const exec = vi.fn(
      async (_file: string, _args: string[], _options: { timeout: number; maxBuffer: number; killSignal: string; encoding: string }) => ({
        stdout: '[]',
      }),
    );

    await runAgentsJsonStrict(exec);
    await runAgentsJson(exec);

    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[0]).toEqual(exec.mock.calls[1]);
    const [file, args, options] = exec.mock.calls[0] as [string, string[], { timeout: number; maxBuffer: number; killSignal: string; encoding: string }];
    expect(file).toBe('claude');
    expect(args).toEqual(['agents', '--json', '--all']);
    expect(options).toMatchObject({ timeout: 5000, killSignal: 'SIGKILL', encoding: 'utf8' });
    expect(options.maxBuffer).toBeGreaterThanOrEqual(8 * 1024 * 1024);
  });

  it('is the failure runAgentsJson hides: the tolerant variant resolves [] for everything the strict one rejects', async () => {
    const rejecting = async (): Promise<{ stdout: string }> => {
      throw new Error('spawn claude ENOENT');
    };

    await expect(runAgentsJsonStrict(rejecting)).rejects.toThrow();
    await expect(runAgentsJson(rejecting)).resolves.toEqual([]);
    await expect(runAgentsJsonStrict(async () => ({ stdout: '{"not":"an array"}' }))).rejects.toThrow();
    await expect(runAgentsJson(async () => ({ stdout: '{"not":"an array"}' }))).resolves.toEqual([]);
  });
});
