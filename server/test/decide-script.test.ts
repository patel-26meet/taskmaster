import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createTcpServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../hooks/taskmaster_decide.py', import.meta.url));

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

interface RunResult { code: number | null; stdout: string; stderr: string; ms: number }

async function run(args: string[], stdin: string | null, env: Record<string, string | undefined>): Promise<RunResult> {
  const started = performance.now();
  const { TASKMASTER_DISABLE: _d, TASKMASTER_PORT: _p, ...rest } = process.env;
  const child = spawn('python3', ['-I', '-S', SCRIPT, ...args], { env: { ...rest, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
  child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
  child.stdin.on('error', () => undefined);
  if (stdin === null) cleanups.push(() => void child.stdin.end());
  else child.stdin.end(stdin);
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr, ms: performance.now() - started };
}

async function deadPort(): Promise<number> {
  const server = createTcpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

interface Stub {
  port: number;
  posts: { url: string | undefined; contentType: string | undefined; body: unknown }[];
  waits: string[];
}

interface StubOptions {
  post?: Record<string, unknown>;
  wait?: Record<string, unknown>[];   // one reply per wait call, the last repeats
}

async function stub(options: StubOptions = {}): Promise<Stub> {
  const posts: Stub['posts'] = [];
  const waits: string[] = [];
  const replies = options.wait ?? [{ status: 'pending' }];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST') {
        posts.push({ url: req.url, contentType: req.headers['content-type'], body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        res.end(JSON.stringify(options.post ?? { id: 'dec1', routed: true, expiresAt: Date.now() + 60_000 }));
        return;
      }
      waits.push(req.url ?? '');
      const reply = replies[Math.min(waits.length - 1, replies.length - 1)] ?? {};
      if (typeof reply.__dropAfterMs === 'number') {
        setTimeout(() => req.socket.destroy(), reply.__dropAfterMs);
        return;
      }
      if (reply.__drop === true) {
        req.socket.destroy();
        return;
      }
      if (typeof reply.__status === 'number') res.statusCode = reply.__status;
      res.end(JSON.stringify(reply));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });
  return { port: (server.address() as AddressInfo).port, posts, waits };
}

const QUESTIONS = [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'red', description: '' }, { label: 'blue', description: '' }], multiSelect: false }];
const base = { session_id: 's1', cwd: '/x', permission_mode: 'default' };
const bash = { ...base, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } };
const ask = { ...base, hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions: QUESTIONS } };
const plan = { ...base, hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode', tool_input: { plan: 'do it', planFilePath: '/p.md' } };

describe('taskmaster_decide.py outputs', () => {
  it('permission allow', async () => {
    const s = await stub({ wait: [{ status: 'answered', answer: { kind: 'permission', behavior: 'allow' } }] });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) });
    expect(r.stdout).toBe('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}\n');
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]).toMatchObject({ url: '/api/decisions', contentType: 'application/json', body: { kind: 'permission', payload: bash } });
    expect(s.waits[0]).toMatch(/^\/api\/decisions\/dec1\/wait\?timeout=\d+$/);
  });

  it('permission deny, with non-ASCII kept intact', async () => {
    const s = await stub({ wait: [{ status: 'answered', answer: { kind: 'permission', behavior: 'deny', message: 'nö "no" 😀' } }] });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port), LC_ALL: 'C' });
    expect(r.stderr).toBe('');
    expect(r.stdout.endsWith('\n')).toBe(true);
    expect(JSON.parse(r.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'nö "no" 😀' } } });
    expect(r.stdout).toContain('"behavior":"deny","message":"n\\u00f6');
  });

  it('question keeps every tool_input key and adds answers', async () => {
    const answers = { 'Which colour?': 'red' };
    const s = await stub({ wait: [{ status: 'answered', answer: { kind: 'question', answers } }] });
    const input = { ...ask, tool_input: { questions: QUESTIONS, extra: 1 } };
    const r = await run(['PermissionRequest'], JSON.stringify(input), { TASKMASTER_PORT: String(s.port) });
    expect(r.stdout).toBe(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { questions: QUESTIONS, extra: 1, answers } } } })}\n`);
    expect(s.posts[0]).toMatchObject({ body: { kind: 'question' } });
  });

  it('PreToolUse for a question is left alone, so an older install does not hide the dialog', async () => {
    const s = await stub();
    const r = await run(['PreToolUse'], JSON.stringify({ ...ask, hook_event_name: 'PreToolUse', tool_use_id: 't1' }), { TASKMASTER_PORT: String(s.port) });
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(s.posts).toEqual([]);
  });

  it('plan approve and reject', async () => {
    const a = await stub({ wait: [{ status: 'answered', answer: { kind: 'plan', approve: true } }] });
    const approved = await run(['PermissionRequest'], JSON.stringify(plan), { TASKMASTER_PORT: String(a.port) });
    expect(approved.stdout).toBe(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: plan.tool_input, updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] } } })}\n`);
    expect(a.posts[0]).toMatchObject({ body: { kind: 'plan' } });

    const b = await stub({ wait: [{ status: 'answered', answer: { kind: 'plan', approve: false, feedback: 'shorter' } }] });
    const rejected = await run(['PermissionRequest'], JSON.stringify(plan), { TASKMASTER_PORT: String(b.port) });
    expect(rejected.stdout).toBe('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"shorter"}}}\n');
  });

  it('prints nothing when the answer kind does not match', async () => {
    const s = await stub({ wait: [{ status: 'answered', answer: { kind: 'question', answers: {} } }] });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) });
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });

  it('takes the event from stdin when argv has none', async () => {
    const s = await stub({ wait: [{ status: 'answered', answer: { kind: 'permission', behavior: 'allow' } }] });
    const r = await run([], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) });
    expect(r.stdout).toContain('"behavior":"allow"');
  });

  it('polls again after pending, with the remaining time as the timeout', async () => {
    const s = await stub({ wait: [{ status: 'pending' }, { status: 'answered', answer: { kind: 'permission', behavior: 'allow' } }] });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) });
    expect(r.stdout).toContain('"behavior":"allow"');
    expect(s.waits).toHaveLength(2);
    expect(Number(/timeout=(\d+)/.exec(s.waits[0] ?? '')?.[1])).toBeLessThanOrEqual(25_000);
  });
});

describe('taskmaster_decide.py silence', () => {
  const silent = (r: RunResult): void => { expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' }); };

  it('routed false: no output, under 1 s', async () => {
    const s = await stub({ post: { id: 'd', routed: false, expiresAt: Date.now() + 60_000 } });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) });
    silent(r);
    expect(r.ms).toBeLessThan(1_000);
    expect(s.waits).toEqual([]);
  });

  it('server down: no output, under 1 s', async () => {
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(await deadPort()) });
    silent(r);
    expect(r.ms).toBeLessThan(1_000);
  });

  it('never answered: gives up at expiresAt', async () => {
    const s = await stub({ post: { id: 'd', routed: true, expiresAt: Date.now() + 2_000 } });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) });
    silent(r);
    expect(r.ms).toBeGreaterThanOrEqual(1_900);
    expect(r.ms).toBeLessThan(3_500);
  });

  it('a far expiresAt is followed with no cap of its own: the wait is asked for the full 25 s', async () => {
    const s = await stub({ post: { id: 'd', routed: true, expiresAt: Date.now() + 8 * 3_600_000 }, wait: [{ status: 'gone', by: 'released' }] });
    silent(await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) }));
    expect(s.waits[0]).toMatch(/timeout=25000$/);
  });

  it('a dropped connection is asked again, and the answer after it is printed', async () => {
    const s = await stub({ wait: [{ __drop: true }, { status: 'answered', answer: { kind: 'permission', behavior: 'allow' } }] });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) });
    expect(r.stdout).toContain('"behavior":"allow"');
    expect(s.waits).toHaveLength(2);
  });

  it('a server that stays away is given up on after TASKMASTER_DECIDE_RETRY_MS', async () => {
    const s = await stub({ wait: [{ __drop: true }] });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port), TASKMASTER_DECIDE_RETRY_MS: '1500' });
    silent(r);
    expect(s.waits.length).toBeGreaterThanOrEqual(2);
    expect(r.ms).toBeLessThan(5_000);
  });

  it('the retry window starts at the failure, not at the start of the poll that failed', async () => {
    const s = await stub({ wait: [{ __dropAfterMs: 1500 }, { status: 'answered', answer: { kind: 'permission', behavior: 'allow' } }] });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port), TASKMASTER_DECIDE_RETRY_MS: '800' });
    expect(r.stdout).toContain('"behavior":"allow"');
  });

  it('caps the wait at TASKMASTER_DECIDE_MAX_WAIT_MS even when expiresAt is far away', async () => {
    const s = await stub({ post: { id: 'd', routed: true, expiresAt: Date.now() + 3_600_000 } });
    const r = await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port), TASKMASTER_DECIDE_MAX_WAIT_MS: '1500' });
    silent(r);
    expect(r.ms).toBeGreaterThanOrEqual(1_400);
    expect(r.ms).toBeLessThan(3_000);
  });

  it('waits about 0.5 s between polls when pending comes back at once', async () => {
    const s = await stub({ post: { id: 'd', routed: true, expiresAt: Date.now() + 2_000 } });
    silent(await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) }));
    expect(s.waits.length).toBeGreaterThanOrEqual(3);
    expect(s.waits.length).toBeLessThanOrEqual(6);
  });

  it('a 404 from /wait mid-loop: silence after exactly one wait call', async () => {
    const s = await stub({ wait: [{ __status: 404 }] });
    silent(await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) }));
    expect(s.waits).toHaveLength(1);
  });

  it('gone: no output', async () => {
    const s = await stub({ wait: [{ status: 'gone', by: 'terminal' }] });
    silent(await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) }));
  });

  it('non-JSON, empty and non-object stdin: no output, no request', async () => {
    const s = await stub();
    for (const stdin of ['not json', '', '[1]', 'null']) silent(await run(['PermissionRequest'], stdin, { TASKMASTER_PORT: String(s.port) }));
    expect(s.posts).toEqual([]);
  });

  it('makes no request for tools that are not decisions', async () => {
    const s = await stub();
    const env = { TASKMASTER_PORT: String(s.port) };
    silent(await run(['PreToolUse'], JSON.stringify({ ...bash, hook_event_name: 'PreToolUse' }), env));
    silent(await run(['PreToolUse'], JSON.stringify({ ...plan, hook_event_name: 'PreToolUse' }), env));
    silent(await run(['Stop'], JSON.stringify(bash), env));
    expect(s.posts).toEqual([]);
  });

  it('a malformed server reply: no output', async () => {
    const s = await stub({ post: { nope: 1 } });
    silent(await run(['PermissionRequest'], JSON.stringify(bash), { TASKMASTER_PORT: String(s.port) }));
  });

  it('TASKMASTER_DISABLE=1 exits at once without reading stdin or the network', async () => {
    const s = await stub();
    const r = await run(['PermissionRequest'], null, { TASKMASTER_DISABLE: '1', TASKMASTER_PORT: String(s.port) });
    silent(r);
    expect(r.ms).toBeLessThan(1_000);
    expect(s.posts).toEqual([]);
  });
});
