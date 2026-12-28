import { NOTIFICATION_DEFAULTS } from '@taskmaster/shared';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerHookRoutes } from '../src/api/hooks';
import { Bus } from '../src/bus';
import type { Config } from '../src/config';
import { Ledger } from '../src/store/ledger';
import { SessionStore } from '../src/store/sessions';

// The relay hook is a Python script that Claude Code runs on every hook event. These tests run the real script with python3.
// The path comes from this file's location, not from process.cwd(), so they work from any directory.

const SCRIPT = fileURLToPath(new URL('../../hooks/taskmaster_hook.py', import.meta.url));
const KB = 1024;
const MB = 1024 * KB;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ms: number;
}

interface RunOptions {
  stdin?: string | Buffer | null;   // null: leave stdin open and never write to it
  args?: string[];
  env?: Record<string, string | undefined>;
  stdio0?: 'pipe' | 'ignore';
}

/** The environment of a hook run: ours, without anything that would change the script's behaviour, plus `env`. */
function hookEnv(env: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const { TASKMASTER_DISABLE: _disable, TASKMASTER_PORT: _port, ...rest } = process.env;
  return { ...rest, ...env };
}

async function runHook(options: RunOptions = {}): Promise<RunResult> {
  const started = performance.now();
  const child = spawn('python3', [SCRIPT, ...(options.args ?? ['PreToolUse'])], {
    env: hookEnv(options.env ?? {}),
    stdio: [options.stdio0 ?? 'pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  if (child.stdin !== null) {
    child.stdin.on('error', () => undefined);   // a script that exits before reading its stdin must not fail the test
    if (options.stdin === null) {
      cleanups.push(() => void child.stdin?.end());
    } else {
      child.stdin.end(options.stdin ?? '');
    }
  }
  const [code, signal] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null];
  return { code, signal, stdout, stderr, ms: performance.now() - started };
}

/** Runs python3 with its own arguments (not the script), for tests that look inside the script's behaviour. */
async function runPython(args: string[], stdin: string | null, env: Record<string, string | undefined>): Promise<RunResult> {
  const started = performance.now();
  const child = spawn('python3', args, { env: hookEnv(env), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  child.stdin.on('error', () => undefined);
  child.stdin.end(stdin ?? '');
  const [code, signal] = (await once(child, 'close')) as [number | null, NodeJS.Signals | null];
  return { code, signal, stdout, stderr, ms: performance.now() - started };
}

/** A port that nothing listens on: one that was just free, and is closed again. */
async function deadPort(): Promise<number> {
  const server = createTcpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

interface Capture {
  port: number;
  requests: { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders; body: string }[];
}

/** A server that records what it is sent and answers 204, as the real route does. */
async function captureServer(respond: 'ok' | 'hang' | 'error' = 'ok'): Promise<Capture> {
  const requests: Capture['requests'] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (respond === 'hang') return;   // never answers: the relay has to give up by itself
      res.statusCode = respond === 'error' ? 500 : 204;
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });
  return { port: (server.address() as AddressInfo).port, requests };
}

/** A JSON object of about `size` bytes, shaped like a hook payload. */
function payloadOf(size: number): Record<string, unknown> {
  const base = { session_id: 's1', cwd: '/Users/meet/workspace/Backend/x', tool_name: 'Bash', tool_input: { description: 'List files' }, filler: '' };
  base.filler = 'f'.repeat(Math.max(0, size - JSON.stringify(base).length));
  return base;
}

// ---------------------------------------------------------------------------------------------------------------------
// Review Focus 5: with the server down the hook exits 0 in under 300 ms and prints nothing
// ---------------------------------------------------------------------------------------------------------------------

describe('taskmaster_hook.py with the server down', () => {
  it('exits 0, prints nothing, and takes under 300 ms, for a 10 KB payload', async () => {
    const env = { TASKMASTER_PORT: String(await deadPort()) };
    const stdin = JSON.stringify(payloadOf(10 * KB));
    expect(stdin.length).toBeGreaterThanOrEqual(10 * KB);

    await runHook({ stdin, env });   // a first run warms the file cache, so the timed runs measure the script and not the disk
    const runs: RunResult[] = [];
    for (let i = 0; i < 5; i += 1) runs.push(await runHook({ stdin, env }));

    for (const run of runs) {
      expect(run.signal).toBeNull();
      expect(run.code).toBe(0);
      expect(run.stdout).toBe('');
      expect(run.stderr).toBe('');
    }
    // Every run, not the middle one: the hook runs before Claude Code goes on, for every event, so what has to hold is the worst run.
    for (const run of runs) expect(run.ms).toBeLessThan(300);
  });

  it('is just as quiet and quick when stdin carries no JSON, a 2 MB body, or nothing at all', async () => {
    const env = { TASKMASTER_PORT: String(await deadPort()) };

    const results = [
      await runHook({ stdin: 'this is not json', env }),
      await runHook({ stdin: JSON.stringify(payloadOf(2 * MB)), env }),
      await runHook({ stdin: '', env }),
      await runHook({ stdin: Buffer.from([0xff, 0xfe, 0x00, 0x80]), env }),
      await runHook({ stdin: null, stdio0: 'ignore', env }),
    ];

    for (const run of results) {
      expect(run.code).toBe(0);
      expect(run.stdout).toBe('');
      expect(run.stderr).toBe('');
      expect(run.ms).toBeLessThan(1_000);
    }
  });

  it('exits 0 and prints nothing with a bad or missing event name, and with a port that is not a port', async () => {
    const dead = String(await deadPort());
    const stdin = JSON.stringify(payloadOf(KB));

    // Every run here goes to a closed port or to none (a port that is not a port fails before anything is connected). An empty
    // TASKMASTER_PORT would mean the default port 4242, where the real server may be listening: that case runs under a stand-in below.
    const results = [
      await runHook({ args: [], stdin, env: { TASKMASTER_PORT: dead } }),
      await runHook({ args: ['', 'extra', 'arguments'], stdin, env: { TASKMASTER_PORT: dead } }),
      await runHook({ args: ['PreToolUse'], stdin, env: { TASKMASTER_PORT: 'not-a-port' } }),
      await runHook({ args: ['PreToolUse'], stdin, env: { TASKMASTER_PORT: '99999999' } }),
    ];

    for (const run of results) {
      expect(run.code).toBe(0);
      expect(run.stdout).toBe('');
      expect(run.stderr).toBe('');
    }
  });

  it('gives up on a server that accepts the request and never answers, in well under a second, still silent', async () => {
    const server = await captureServer('hang');

    const run = await runHook({ stdin: JSON.stringify(payloadOf(KB)), env: { TASKMASTER_PORT: String(server.port) } });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('');
    expect(run.ms).toBeLessThan(1_500);
    expect(server.requests).toHaveLength(1);
  });

  it('is silent when the server answers with an error', async () => {
    const server = await captureServer('error');

    const run = await runHook({ stdin: JSON.stringify(payloadOf(KB)), env: { TASKMASTER_PORT: String(server.port) } });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What the script sends when the server is up
// ---------------------------------------------------------------------------------------------------------------------

describe('taskmaster_hook.py with the server up', () => {
  it('still honours the old WORKBUS_PORT and WORKBUS_DISABLE names', async () => {
    const server = await captureServer();

    await runHook({ stdin: JSON.stringify({ a: 1 }), env: { WORKBUS_PORT: String(server.port) } });
    await runHook({ stdin: JSON.stringify({ a: 2 }), env: { WORKBUS_DISABLE: '1', WORKBUS_PORT: String(server.port) } });

    expect(server.requests).toHaveLength(1);
  });

  it('POSTs { event, payload } as JSON to /api/hook on TASKMASTER_PORT, and exits 0 silently', async () => {
    const server = await captureServer();
    const payload = payloadOf(10 * KB);

    const run = await runHook({ args: ['PostToolUse'], stdin: JSON.stringify(payload), env: { TASKMASTER_PORT: String(server.port) } });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('');
    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/api/hook');
    expect(request?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(request?.body ?? '')).toEqual({ event: 'PostToolUse', payload });
  });

  it('goes straight to the server even when an http proxy is set in the environment', async () => {
    const server = await captureServer();
    const proxy = `http://127.0.0.1:${String(await deadPort())}`;   // a proxy that is not there: a request sent to it would fail

    const run = await runHook({
      stdin: JSON.stringify({ a: 1 }),
      env: { TASKMASTER_PORT: String(server.port), http_proxy: proxy, HTTP_PROXY: proxy, all_proxy: proxy, ALL_PROXY: proxy, no_proxy: '', NO_PROXY: '' },
    });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('');
    expect(server.requests).toHaveLength(1);
  });

  it('keeps unicode, escapes and nesting intact', async () => {
    const server = await captureServer();
    const payload = { prompt: 'héllo € 😀 "quoted" \\ back\nslash\ttab', tool_input: { nested: [1, null, true, { deep: 'x' }] }, lone: '\ud800' };

    await runHook({ args: ['UserPromptSubmit'], stdin: JSON.stringify(payload), env: { TASKMASTER_PORT: String(server.port) } });

    expect(JSON.parse(server.requests[0]?.body ?? '')).toEqual({ event: 'UserPromptSubmit', payload });
  });

  it('reads stdin as UTF-8 bytes, whatever the locale', async () => {
    const server = await captureServer();
    const stdin = Buffer.from(JSON.stringify({ prompt: 'naïve café — 日本語 😀' }), 'utf8');

    await runHook({ stdin, env: { TASKMASTER_PORT: String(server.port), LC_ALL: 'C', LANG: 'C', PYTHONUTF8: '0' } });

    expect(JSON.parse(server.requests[0]?.body ?? '')).toEqual({ event: 'PreToolUse', payload: { prompt: 'naïve café — 日本語 😀' } });
  });

  it('sends the event "Unknown" when no event name is given', async () => {
    const server = await captureServer();

    const run = await runHook({ args: [], stdin: JSON.stringify({ a: 1 }), env: { TASKMASTER_PORT: String(server.port) } });

    expect(run.code).toBe(0);
    expect(JSON.parse(server.requests[0]?.body ?? '')).toEqual({ event: 'Unknown', payload: { a: 1 } });
  });

  it('sends stdin that is not JSON as { _unparsed: <text> }, cut to 64 KB', async () => {
    const server = await captureServer();
    const env = { TASKMASTER_PORT: String(server.port) };

    await runHook({ stdin: 'definitely { not json', env });
    await runHook({ stdin: 'g'.repeat(100 * KB), env });
    await runHook({ stdin: '', env });

    const bodies = server.requests.map((request) => JSON.parse(request.body) as { event: string; payload: { _unparsed: string } });
    expect(bodies[0]).toEqual({ event: 'PreToolUse', payload: { _unparsed: 'definitely { not json' } });
    expect(bodies[1]?.payload._unparsed).toBe('g'.repeat(64 * KB));
    expect(bodies[2]).toEqual({ event: 'PreToolUse', payload: { _unparsed: '' } });
  });

  it('sends JSON that is not an object as it is, for the server to wrap', async () => {
    const server = await captureServer();
    const env = { TASKMASTER_PORT: String(server.port) };

    await runHook({ stdin: '[1,2,3]', env });
    await runHook({ stdin: 'null', env });

    expect(server.requests.map((request) => (JSON.parse(request.body) as { payload: unknown }).payload)).toEqual([[1, 2, 3], null]);
  });

  it('posts to 127.0.0.1:4242 with a 0.25 s timeout when TASKMASTER_PORT is not set or is empty', async () => {
    // Nothing may be started on, or sent to, port 4242 by a test (the real server may be running there), so the script runs under
    // a stand-in for urllib's opener that reports where it would have gone, and never touches the network.
    const probe = [
      'import runpy, sys, urllib.request',
      'def fake(self, fullurl, data=None, timeout=None):',
      '    print(fullurl.get_method(), fullurl.full_url, timeout)',
      'urllib.request.OpenerDirector.open = fake',
      `sys.argv = [${JSON.stringify(SCRIPT)}, 'Stop']`,
      `runpy.run_path(${JSON.stringify(SCRIPT)}, run_name='__main__')`,
    ].join('\n');

    const unset = await runPython(['-c', probe], '{"a": 1}', {});
    const empty = await runPython(['-c', probe], '{"a": 1}', { TASKMASTER_PORT: '' });
    const withPort = await runPython(['-c', probe], '{"a": 1}', { TASKMASTER_PORT: '4300' });

    for (const run of [unset, empty]) {
      expect(run.code).toBe(0);
      expect(run.stdout).toBe('POST http://127.0.0.1:4242/api/hook 0.25\n');
      expect(run.stderr).toBe('');
    }
    expect(withPort.stdout).toBe('POST http://127.0.0.1:4300/api/hook 0.25\n');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// TASKMASTER_DISABLE
// ---------------------------------------------------------------------------------------------------------------------

describe('taskmaster_hook.py with TASKMASTER_DISABLE=1', () => {
  it('exits 0 at once without sending anything, and without waiting for stdin', async () => {
    const server = await captureServer();

    // stdin stays open and is never written: a script that tried to read it first would hang here.
    const run = await runHook({ stdin: null, env: { TASKMASTER_DISABLE: '1', TASKMASTER_PORT: String(server.port) } });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('');
    expect(run.ms).toBeLessThan(1_000);
    expect(server.requests).toEqual([]);
  });

  it('only 1 disables it: other values still relay', async () => {
    const server = await captureServer();

    await runHook({ stdin: JSON.stringify({ a: 1 }), env: { TASKMASTER_DISABLE: '0', TASKMASTER_PORT: String(server.port) } });
    await runHook({ stdin: JSON.stringify({ a: 2 }), env: { TASKMASTER_DISABLE: '', TASKMASTER_PORT: String(server.port) } });

    expect(server.requests).toHaveLength(2);
  });

  it('imports nothing beyond os and sys before it checks: no json, urllib, http, socket or ssl is loaded', async () => {
    const probe = [
      'import runpy, sys',
      'before = set(sys.modules)',
      'try:',
      `    runpy.run_path(${JSON.stringify(SCRIPT)}, run_name='__main__')`,
      'except SystemExit as stop:',
      '    print("exit", stop.code)',
      "heavy = ('json', 'urllib', 'http', 'socket', 'ssl', 'email')",
      'print(sorted(name for name in set(sys.modules) - before if name.split(".")[0] in heavy))',
    ].join('\n');

    // Were the check to fail, the script would go on and relay an event: to a closed port, not to the default one (4242).
    const run = await runPython(['-c', probe], null, { TASKMASTER_DISABLE: '1', TASKMASTER_PORT: String(await deadPort()) });

    expect(run.stderr).toBe('');
    expect(run.stdout).toBe('exit 0\n[]\n');
  });

  it('stays under 60 lines and uses only the standard library', () => {
    const source = readFileSync(SCRIPT, 'utf8');

    expect(source.startsWith('#!/usr/bin/env python3')).toBe(true);
    expect(source.split('\n').length).toBeLessThanOrEqual(60);
    const imported = [...source.matchAll(/^\s*(?:import|from)\s+([\w.]+)/gm)].map((match) => (match[1] ?? '').split('.')[0]);
    expect(new Set(imported)).toEqual(new Set(['os', 'sys', 'json', 'urllib']));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Review Focus 7, end to end: the real script, the real route, the real ledger
// ---------------------------------------------------------------------------------------------------------------------

describe('taskmaster_hook.py into the real route', () => {
  async function liveRoute(): Promise<{ port: number; ledger: Ledger; ledgerDir: string; store: SessionStore; app: FastifyInstance; projectsDir: string }> {
    const root = mkdtempSync(join(tmpdir(), 'taskmaster-relay-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const config: Config = {
      workspaceRoot: '/Users/meet/workspace',
      port: 0,
      staleAfterDays: 7,
      staleSkipsWeekends: false,
      retainEndedHours: 24,
      includeOutsideWorkspace: false,
      contextWindow: { default: 200_000 },
      claudeHome: join(root, 'claude'),
      dataDir: join(root, 'data'),
      glossaryDir: join(join(root, 'data'), 'glossary'),
      kbDir: join(join(root, 'data'), 'kb'), repoGroupsDir: join(join(root, 'data'), 'repo-groups'), repoBasesFile: join(join(root, 'data'), 'repo-bases.json'),
      notifications: NOTIFICATION_DEFAULTS,
      boardUrl: 'http://localhost:5173', decisions: { holdHours: 8 }, autopilot: { holdBeforePush: false }, finishedMinMinutes: 2,
      glossarySelect: { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 },
      dispatch: { settleMs: 5000, turnProofTimeoutMs: 120_000, permissionMode: 'acceptEdits', useWorktree: true },
      router: { cursorBin: 'cursor-agent', cursorModel: null, earlyFailureSeconds: 120 },
      learn: { enabled: true, hour: 6, model: 'claude-sonnet-5-5', maxOpenProposals: 3, batchSize: 40 },
    };
    const store = new SessionStore({ config, isPidAlive: () => false, now: () => Date.now(), listAgents: async () => [] });
    cleanups.push(() => store.close());
    const ledgerDir = join(root, 'data', 'ledger');
    const ledger = new Ledger(ledgerDir);
    const app = Fastify({ logger: false });
    registerHookRoutes(app, { store, ledger, bus: new Bus(), cliVersion: '2.1.308', workspaceRoot: config.workspaceRoot });
    cleanups.push(() => app.close());
    await app.listen({ port: 0, host: '127.0.0.1' });
    return { port: (app.server.address() as AddressInfo).port, ledger, ledgerDir, store, app, projectsDir: join(config.claudeHome, 'projects') };
  }

  async function waitFor<T>(read: () => T | undefined, ms = 5_000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = read();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error('timed out waiting for the ledger row');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('lands a PreToolUse in the ledger and in the store', async () => {
    const live = await liveRoute();
    const payload = { session_id: 's1', cwd: '/Users/meet/workspace/Backend/x', transcript_path: join(live.projectsDir, '-x', 's1.jsonl'), tool_name: 'Bash', tool_input: { description: 'List files' } };

    const run = await runHook({ args: ['PreToolUse'], stdin: JSON.stringify(payload), env: { TASKMASTER_PORT: String(live.port) } });

    expect(run.code).toBe(0);
    expect(run.stdout).toBe('');
    const rows = live.ledger.query({ event: 'hook.PreToolUse' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual(payload);
    expect(rows[0]?.repo).toBe('Backend/x');
    expect(live.store.get('s1')?.activity).toBe('Running Bash: List files');
  });

  it('lands a PostToolUse with a 2 MB tool_response as one row under 40 KB, with that field replaced by its size and hash', async () => {
    const live = await liveRoute();
    const big = 'r'.repeat(2 * MB);
    const payload = { session_id: 's1', cwd: '/Users/meet/workspace/Backend/x', tool_name: 'Read', tool_input: { file_path: '/a/b.txt' }, tool_response: big };

    const run = await runHook({ args: ['PostToolUse'], stdin: JSON.stringify(payload), env: { TASKMASTER_PORT: String(live.port) } });

    // The relay waits only 0.25 s for an answer and may give up on a loaded machine; the server finishes the request either way.
    const [row] = await waitFor(() => {
      const found = live.ledger.query({ event: 'hook.PostToolUse' });
      return found.length > 0 ? found : undefined;
    });
    expect(run.code).toBe(0);
    expect(run.stdout).toBe('');
    expect(row?.payload.tool_response).toMatchObject({ truncated: true, bytes: 2 * MB });
    expect(row?.payload.tool_input).toEqual({ file_path: '/a/b.txt' });
    const lines = readdirSync(live.ledgerDir).flatMap((name) => readFileSync(join(live.ledgerDir, name), 'utf8').split('\n').filter((line) => line !== ''));
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(lines[0] ?? '', 'utf8')).toBeLessThan(40 * KB);
    // and the server is still answering
    const again = await runHook({ args: ['Stop'], stdin: JSON.stringify({ session_id: 's1', cwd: '/Users/meet/workspace/Backend/x' }), env: { TASKMASTER_PORT: String(live.port) } });
    expect(again.code).toBe(0);
    await waitFor(() => (live.ledger.query({ event: 'hook.Stop' }).length > 0 ? true : undefined));
  });
});
