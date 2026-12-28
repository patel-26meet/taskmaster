import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { kebab, type Dispatch, type DispatchStart, type NotificationKind, type SessionSummary } from '@taskmaster/shared';
import { describe, expect, it, vi } from 'vitest';
import type { ClaudeRunner } from '../../src/dispatch/claude';
import type { CursorRunner } from '../../src/dispatch/cursor';
import { Dispatcher, stampRows } from '../../src/dispatch/dispatcher';
import { DispatchStore } from '../../src/dispatch/store';
import { branchRule, claudeAfterCursorNote, cursorTurnPrompt, handoffPrompt } from '../../src/dispatch/prompt';
import type { Bus } from '../../src/bus';
import type { Config } from '../../src/config';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-dispatcher-');
const BLOCK = `BLOCK\n\n${branchRule('feat/fix-it', ['/w/Backend/x/.claude/worktrees/feat-fix-it'])}`;
const LIMIT = "You've hit your session limit · resets 9:10pm (Asia/Calcutta)";
const INIT = '{"type":"system","subtype":"init","session_id":"chat-1"}\n';
const OK = '{"type":"result","subtype":"success","is_error":false,"result":"done"}\n';
const ASSISTANT = '{"type":"assistant","message":{"content":[{"text":"hello"}]},"timestamp_ms":5}\n';

const input: DispatchStart = { title: 'Fix it', repo: 'Backend/x', brief: 'do the thing', route: 'auto' };

function summary(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: 's1', agentsId: 'aaaa1111', cwd: '/w/Backend/x/.claude/worktrees/feat-fix-it', state: 'working', waitingFor: null, lastApiError: null,
    job: null, tokens: { context: 5000 }, updatedAt: 0, ...over,
  } as SessionSummary;
}

class FakeSessions extends EventEmitter {
  map = new Map<string, SessionSummary>();
  get(id: string) { return this.map.get(id); }
  worker = vi.fn((_sid: string | null, _aid: string | null): { sessionId: string; agentsId: string; cwd: string } | undefined => undefined);
  list() { return [...this.map.values()]; }
  refreshSessions = vi.fn(async () => undefined);
  set(s: SessionSummary) { this.map.set(s.sessionId, s); this.emit('session', s); }
}

function rig(opts: { root?: string; installed?: boolean; useWorktree?: boolean; bases?: Record<string, string>; branchAt?: (cwd: string) => string | null; files?: string[]; entries?: unknown[]; notes?: unknown[]; hasTranscript?: (sessionId: string) => boolean } = {}) {
  const root = opts.root ?? tempDir();
  const clock = { t: 10_000 };
  const now = () => clock.t;
  const ledger = new Ledger(join(root, 'ledger'));
  const sessions = new FakeSessions();
  const alive = new Set<number>();
  const hooks = new Map<string, { promptAt: number | null; stopAt: number | null }>();
  const ledgerHooks = new Map<string, { promptAt: number | null; stopAt: number | null }>();
  const hookRowCalls: { since: number; until: number }[] = [];
  const ledgerRows: { kind: 'prompt' | 'stop'; at: number }[] = [];
  const kill = vi.fn();
  const made = new Map<string, string>();
  const missing = new Set<string>();
  const at = new Map<string, string | null>();
  const order: string[] = [];
  const baseMap = opts.bases ?? {};
  const bases = { get: vi.fn((repo: string): string | null => (repo in baseMap ? baseMap[repo]! : 'main')) };
  const notify = vi.fn<(kind: NotificationKind, d: Dispatch, text: string, title: string) => void>();
  const claude = {
    start: vi.fn(async (d: Dispatch) => { order.push('start'); return { agentsId: 'aaaa1111', sessionId: 's1', worktree: d.worktree }; }),
    reply: vi.fn(async (_t: unknown, _text: string) => ({ agentsId: 'aaaa1111', resumedAt: clock.t })),
    stop: vi.fn(async (_id: string) => undefined),
    resume: vi.fn(async (sessionId: string, _cwd: string) => ({ agentsId: sessionId.slice(0, 8), sessionId })),
  };
  const hub = { type: vi.fn(async (_key: string, _target: unknown, _text: string) => undefined), retarget: vi.fn(), close: vi.fn() };
  const tmuxAlive = new Set<string>();
  const chatIds = new Map<string, string>();
  const starts: { n: number; prompt: string; chatId: string | null }[] = [];
  const cursor = {
    installed: vi.fn(async () => opts.installed ?? true),
    start: vi.fn((d: Dispatch, n: number, prompt: string, chatId: string | null) => {
      starts.push({ n, prompt, chatId });
      alive.add(100 + n);
      return { pid: 100 + n, logFile: join(root, 'logs', d.id, `run-${n}.jsonl`) };
    }),
    startTerminal: vi.fn(async (d: Dispatch, n: number, prompt: string, chatId: string | null) => {
      starts.push({ n, prompt, chatId });
      const tmux = `wb-${d.id}-${n}`;
      tmuxAlive.add(tmux);
      return { tmux };
    }),
    alive: vi.fn(async (tmux: string) => tmuxAlive.has(tmux)),
    kill: vi.fn(async (tmux: string) => { tmuxAlive.delete(tmux); }),
    chatIdFor: vi.fn((cwd: string, _since: number) => chatIds.get(cwd) ?? null),
  };
  const reusedDirs = new Set<string>();
  const worktree = {
    ensureWorktrees: vi.fn(async (_exec: unknown, repos: { repo: string; repoDir: string }[], branch: string, _bases: Record<string, string>, _reuse: boolean) => {
      order.push('worktrees');
      return repos.map((r) => {
        const cwd = join(r.repoDir, '.claude', 'worktrees', kebab(branch));
        made.set(cwd, branch);
        return { repo: r.repo, repoDir: r.repoDir, cwd, created: !r.repoDir.endsWith('/y') && !reusedDirs.has(r.repoDir), reused: reusedDirs.has(r.repoDir) };
      });
    }),
    excludeWorktrees: vi.fn(async (_exec: unknown, _dir: string) => undefined),
  };
  const gitCalls: string[][] = [];
  const exec = vi.fn(async (_file: string, args: string[]) => { gitCalls.push(args); return { stdout: '', stderr: '', code: 0 }; });
  const config = {
    workspaceRoot: '/w',
    dispatch: { settleMs: 0, turnProofTimeoutMs: 120_000, permissionMode: 'acceptEdits', useWorktree: opts.useWorktree ?? true },
    router: { cursorBin: 'cursor-agent', cursorModel: null, earlyFailureSeconds: 120 },
    learn: { enabled: true, hour: 6, model: 'claude-sonnet-5-5', maxOpenProposals: 3, batchSize: 40 },
  } as unknown as Config;
  const make = (over: { branchAt?: (cwd: string) => string | null } = {}) => {
    const store = new DispatchStore({ dir: join(root, 'dispatch'), ledger, now });
    const disp = new Dispatcher({
      store, hub, sessions: sessions as never, claude: claude as unknown as ClaudeRunner, cursor: cursor as unknown as CursorRunner,
      selector: { select: vi.fn(async () => ({ text: 'TERMS', picked: [], source: 'literal', ms: 0 })) } as never,
      glossary: { render: vi.fn(() => ({ block: 'BLOCK' })), list: vi.fn(() => opts.entries ?? []) } as never,
      kb: { index: () => ({ v: 1, builtAt: 0, notes: opts.notes ?? [] }) } as never,
      config, bus: new EventEmitter() as unknown as Bus, notify, now, exec: exec as never, ticketOf: () => 'AS-9',
      worktree, bases, hookTimes: (id) => hooks.get(id) ?? { promptAt: null, stopAt: null }, hookRows: (id, since, until) => {
        hookRowCalls.push({ since, until });
        if (ledgerRows.length === 0) return ledgerHooks.get(id) ?? { promptAt: null, stopAt: null };
        const at = (kind: string) => ledgerRows.filter((row) => row.kind === kind && row.at >= since && row.at <= until).map((row) => row.at);
        const prompts = at('prompt');
        const stops = at('stop');
        return { promptAt: prompts.length > 0 ? Math.min(...prompts) : null, stopAt: stops.length > 0 ? Math.max(...stops) : null };
      }, alive: (pid) => alive.has(pid), kill, exists: (p) => (made.has(p) && !missing.has(p)) || (opts.files ?? []).includes(p), branchAt: over.branchAt ?? opts.branchAt ?? ((cwd) => (at.has(cwd) ? at.get(cwd)! : (made.get(cwd) ?? 'main'))), lastAssistant: () => 'LAST', hasTranscript: opts.hasTranscript,
    });
    return { store, disp };
  };
  const first = make();
  const legacy = (d: Dispatch) => {
    const run = first.store.get(d.id)!.runs[0]!;
    first.store.update(d.id, { runs: [{ ...run, tmux: undefined, pid: 100 + run.n, logFile: join(root, 'logs', d.id, `run-${String(run.n)}.jsonl`), logBytes: 0 }] });
    alive.add(100 + run.n);
    tmuxAlive.clear();
  };
  const rows = (event: string) => ledger.query({ event }).toReversed().map((r) => r.payload);
  const log = (d: Dispatch, n: number, text: string, append = false) => {
    const file = join(root, 'logs', d.id, `run-${n}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    if (append) appendFileSync(file, text); else writeFileSync(file, text);
  };
  const tick = async (d = first.disp) => { d.tick(); await d.settled(); };
  return { root, reusedDirs, at, missing, clock, ledger, sessions, alive, tmuxAlive, chatIds, hooks, ledgerHooks, hookRowCalls, ledgerRows, legacy, kill, notify, claude, hub, cursor, starts, worktree, gitCalls, bases, order, config, make, ...first, rows, log, tick };
}

const latest = (r: ReturnType<typeof rig>, id: string): Dispatch => r.store.get(id)!;

describe('start (claude)', () => {
  it('takes cwd and branch from the worktree when the first summary still shows the repo root', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ cwd: '/w/Backend/x' }));
    await r.tick();
    expect(latest(r, d.id)).toMatchObject({ cwd: '/w/Backend/x/.claude/worktrees/feat-fix-it', worktree: '/w/Backend/x/.claude/worktrees/feat-fix-it', branch: 'feat/fix-it' });
  });

  it('empty brief with a worktree starts with no prompt', async () => {
    const r = rig();
    await r.disp.start({ ...input, brief: '' });
    expect(r.claude.start).toHaveBeenCalledWith(expect.objectContaining({ brief: '' }));
  });

  it('routes, spawns without the brief, records the prompt and run 1, then follows the session', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    expect(r.rows('dispatch.routed')[0]).toMatchObject({ engine: 'claude', reason: 'default' });
    const spawned = r.rows('dispatch.spawned')[0] as { argv: string[]; cwd: string };
    expect(spawned.cwd).toBe('/w/Backend/x/.claude/worktrees/feat-fix-it');
    expect(spawned.argv).not.toContain('do the thing');
    expect(spawned.argv.slice(0, 3)).toEqual(['--bg', '--name', 'Fix it']);
    expect(r.rows('dispatch.prompt')[0]).toMatchObject({ source: 'start', text: `${branchRule('feat/fix-it', ['/w/Backend/x/.claude/worktrees/feat-fix-it'])}\n\ndo the thing` });
    expect(d.status).toBe('starting');
    expect(d.runs).toHaveLength(1);
    expect(d.runs[0]).toMatchObject({ n: 1, engine: 'claude', agentsId: 'aaaa1111', sessionId: 's1', outcome: null });

    await r.tick();
    expect(latest(r, d.id).status).toBe('starting');
    r.sessions.set(summary({ state: 'working' }));
    await r.tick();
    const running = latest(r, d.id);
    expect(running).toMatchObject({ status: 'running', cwd: '/w/Backend/x/.claude/worktrees/feat-fix-it', worktree: '/w/Backend/x/.claude/worktrees/feat-fix-it', branch: 'feat/fix-it' });
    r.sessions.set(summary({ state: 'waiting', waitingFor: 'permission' }));
    await r.tick();
    expect(latest(r, d.id).status).toBe('waiting');
    r.sessions.set(summary({ state: 'idle' }));
    await r.tick();
    expect(latest(r, d.id).status).toBe('idle');
    expect(r.worktree.excludeWorktrees).toHaveBeenCalledTimes(1);
    expect(r.worktree.excludeWorktrees).toHaveBeenCalledWith(expect.any(Function), '/w/Backend/x');
  });

  it('does not exclude worktrees when useWorktree is off', async () => {
    const r = rig({ useWorktree: false });
    const d = await r.disp.start(input);
    r.sessions.set(summary({ cwd: '/w/Backend/x' }));
    await r.tick();
    expect(r.worktree.excludeWorktrees).not.toHaveBeenCalled();
    expect(latest(r, d.id)).toMatchObject({ worktree: null, cwd: '/w/Backend/x' });
  });

  it('an untrusted repo fails the dispatch with the CLI line and notifies once', async () => {
    const r = rig();
    r.claude.start.mockRejectedValueOnce(new Error('Workspace not trusted: run claude in /w/Backend/x first'));
    const d = await r.disp.start(input);
    expect(d).toMatchObject({ status: 'failed', error: 'Workspace not trusted: run claude in /w/Backend/x first' });
    await r.tick();
    expect(r.notify).toHaveBeenCalledTimes(1);
    expect(r.notify.mock.calls[0]?.[0]).toBe('dispatchFailed');
  });
});

describe('failed start cleanup', () => {
  const trust = new Error('Workspace not trusted: run claude in /w/Backend/x first');
  const outstanding = (calls: string[][]) => calls.filter((a) => a[2] === 'worktree' || a[2] === 'branch').map((a) => a.slice(2).join(' '));

  it('removes every worktree and the made branches, and a second start with the same branch succeeds', async () => {
    const r = rig();
    r.claude.start.mockRejectedValueOnce(trust);
    const multi: DispatchStart = { ...input, extraRepos: ['Backend/y'], branch: 'feat/shared' };
    const d = await r.disp.start(multi);
    expect(d).toMatchObject({ status: 'failed', error: trust.message, worktree: null, branchMade: [] });
    expect(d.extraRepos.map((e) => e.worktree)).toEqual([null]);
    expect(r.gitCalls.map((a) => a.join(' '))).toEqual([
      '-C /w/Backend/y worktree remove -f -f /w/Backend/y/.claude/worktrees/feat-shared',
      '-C /w/Backend/x worktree remove -f -f /w/Backend/x/.claude/worktrees/feat-shared',
      '-C /w/Backend/x branch -D feat/shared',
    ]);
    expect(outstanding(r.gitCalls)).toHaveLength(3);
    const again = await r.disp.start(multi);
    expect(again.status).not.toBe('failed');
    expect(r.claude.start).toHaveBeenCalledTimes(2);
    expect(again.worktree).toBe('/w/Backend/x/.claude/worktrees/feat-shared');
  });

  it('a failed cursor launch is cleaned the same way', async () => {
    const r = rig();
    r.cursor.startTerminal.mockRejectedValueOnce(new Error('spawn failed'));
    const d = await r.disp.start({ ...input, route: 'cursor', branch: 'feat/c' });
    expect(d).toMatchObject({ status: 'failed', worktree: null, branchMade: [] });
    expect(r.gitCalls.map((a) => a.slice(2).join(' '))).toEqual(['worktree remove -f -f /w/Backend/x/.claude/worktrees/feat-c', 'branch -D feat/c']);
  });
});

describe('tickets and reused worktrees', () => {
  it('stores the ticket and the dispatch.created row carries it', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, ticket: 'AS-657' });
    expect(latest(r, d.id).ticket).toBe('AS-657');
    expect(r.rows('dispatch.created')[0]).toMatchObject({ ticket: 'AS-657' });
    expect((await r.disp.start(input)).ticket).toBeNull();
  });

  it('a failed claude start after a reuse leaves the reused worktree and its branch', async () => {
    const r = rig();
    r.reusedDirs.add('/w/Backend/x');
    r.claude.start.mockRejectedValueOnce(new Error('boom'));
    const d = await r.disp.start({ ...input, branch: 'feat/shared', extraRepos: ['Backend/y'] });
    expect(d).toMatchObject({ status: 'failed', worktree: null, branchMade: [] });
    expect(r.gitCalls.map((a) => a.join(' '))).toEqual(['-C /w/Backend/y worktree remove -f -f /w/Backend/y/.claude/worktrees/feat-shared']);
  });

  it('a failed cursor launch after a reuse leaves the reused worktree too', async () => {
    const r = rig();
    r.reusedDirs.add('/w/Backend/x');
    r.cursor.startTerminal.mockRejectedValueOnce(new Error('spawn failed'));
    await r.disp.start({ ...input, route: 'cursor', branch: 'feat/c' });
    expect(r.gitCalls).toEqual([]);
  });
});

describe('start (cursor route)', () => {
  it('makes a worktree, routes as picked and starts cursor with the block and terms', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    expect(r.worktree.ensureWorktrees).toHaveBeenCalledTimes(1);
    expect(r.rows('dispatch.routed')[0]).toMatchObject({ engine: 'cursor', reason: 'picked' });
    expect(r.starts[0]).toEqual({ n: 1, prompt: cursorTurnPrompt({ block: BLOCK, terms: 'TERMS', text: 'do the thing', note: null }), chatId: null });
    expect(d.status).toBe('running');
    expect(d.runs[0]).toMatchObject({ engine: 'cursor', tmux: `wb-${d.id}-1`, pid: null, logFile: null });
    expect(d.worktree).toBe('/w/Backend/x/.claude/worktrees/feat-fix-it');
    expect(r.claude.start).not.toHaveBeenCalled();
  });

  it('is refused without a worktree', async () => {
    const r = rig({ useWorktree: false });
    const d = await r.disp.start({ ...input, route: 'cursor' });
    expect(d).toMatchObject({ status: 'failed', error: 'cursor needs a worktree' });
    expect(r.cursor.startTerminal).not.toHaveBeenCalled();
  });
});

describe('reply queue (claude)', () => {
  async function running() {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    r.clock.t += 10;
    return { r, id: d.id };
  }

  it('reply to a live claude dispatch is typed, not resumed', async () => {
    const { r, id } = await running();
    r.sessions.set(summary({ state: 'idle', alive: true, updatedAt: r.clock.t }));
    await r.disp.reply(id, 'hello', { source: 'reply' });
    expect(r.hub.type).toHaveBeenCalledWith(id, { kind: 'claude', agentsId: 'aaaa1111', cwd: '/w/Backend/x/.claude/worktrees/feat-fix-it' }, 'hello');
    expect(r.claude.reply).not.toHaveBeenCalled();
    expect(r.rows('dispatch.spawned')).toHaveLength(1);
    expect(r.rows('dispatch.typed')).toEqual([{ agentsId: 'aaaa1111', key: id }]);
    expect(latest(r, id).runs.at(-1)?.agentsId).toBe('aaaa1111');
    expect(latest(r, id).queue[0]?.sentAt).not.toBeNull();
    expect(r.rows('dispatch.prompt').at(-1)).toMatchObject({ text: 'hello' });
  });

  it('reply to an ended claude dispatch still resumes', async () => {
    const { r, id } = await running();
    r.sessions.set(summary({ state: 'idle', alive: false, updatedAt: r.clock.t }));
    await r.disp.reply(id, 'hello', { source: 'reply' });
    expect(r.hub.type).not.toHaveBeenCalled();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(r.rows('dispatch.spawned')).toHaveLength(2);
    expect((r.rows('dispatch.spawned')[1] as { argv: string[] }).argv).toEqual(['--bg', '--resume', 's1']);
    expect(r.rows('dispatch.typed')).toHaveLength(0);
  });

  it('queues while working, sends at turn end, one per turn, oldest first', async () => {
    const { r, id } = await running();
    await r.disp.reply(id, 'first', { source: 'reply' });
    await r.disp.reply(id, 'second', { source: 'inbox' });
    expect(r.claude.reply).not.toHaveBeenCalled();
    expect(latest(r, id).queue.map((q) => q.sentAt)).toEqual([null, null]);
    expect(r.rows('dispatch.prompt').filter((p) => (p as { source: string }).source === 'queued')).toHaveLength(0);

    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(r.claude.reply).toHaveBeenLastCalledWith({ agentsId: 'aaaa1111', sessionId: 's1', cwd: '/w/Backend/x/.claude/worktrees/feat-fix-it' }, 'first');
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(latest(r, id).queue[0]?.sentAt).not.toBeNull();
    expect(latest(r, id).queue[1]?.sentAt).toBeNull();

    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    await r.tick();
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['first', 'second']);
    expect(r.rows('dispatch.prompt').filter((p) => (p as { source: string }).source === 'queued').map((p) => (p as { text: string }).text)).toEqual(['first', 'second']);
  });

  it('a pending permission keeps the queue', async () => {
    const { r, id } = await running();
    await r.disp.reply(id, 'later', { source: 'reply' });
    r.sessions.set(summary({ state: 'waiting', waitingFor: 'permission' }));
    await r.tick();
    expect(r.claude.reply).not.toHaveBeenCalled();
    expect(latest(r, id).queue).toHaveLength(1);
  });

  it('sends at once when idle, with the caller source', async () => {
    const { r, id } = await running();
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(id, 'now', { source: 'inbox' });
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(r.rows('dispatch.prompt').at(-1)).toMatchObject({ source: 'inbox', text: 'now' });
  });

  it('interrupt sends while working', async () => {
    const { r, id } = await running();
    await r.disp.reply(id, 'stop that', { source: 'reply', interrupt: true });
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(latest(r, id).queue[0]?.sentAt).not.toBeNull();
  });

  it('a thrown reply is marked failed, ledgered, kept, and never resent', async () => {
    const { r, id } = await running();
    r.claude.reply.mockRejectedValueOnce(new Error('could not stop'));
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(id, 'boom', { source: 'reply' });
    expect(latest(r, id).queue[0]).toMatchObject({ sentAt: null, failed: 'could not stop' });
    expect(r.rows('dispatch.failed').at(-1)).toMatchObject({ reason: 'could not stop' });
    await r.tick();
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(latest(r, id).status).toBe('idle');
    expect(r.notify).not.toHaveBeenCalled();
  });
});

describe('engine switch', () => {
  it('claude to cursor starts cursor with a picked handoff plus the reply', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle' }));
    await r.tick();
    await r.disp.reply(d.id, 'use cursor', { engine: 'cursor', source: 'reply' });
    expect(r.starts[0]).toEqual({
      n: 2, chatId: null,
      prompt: `${handoffPrompt({ block: BLOCK, terms: 'TERMS', reason: 'picked', brief: 'do the thing', lastMessage: 'LAST' })}\n\nuse cursor`,
    });
    expect(latest(r, d.id).runs.map((x) => x.engine)).toEqual(['claude', 'cursor']);
  });

  it('claude after cursor resumes the claude session with the note', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.log(d, 1, INIT + ASSISTANT + OK);
    r.alive.delete(101);
    await r.tick();
    r.claude.reply.mockClear();
    await r.disp.reply(d.id, 'back to you', { engine: 'claude', source: 'reply' });
    // no earlier claude run: nothing to resume
    expect(r.claude.reply).not.toHaveBeenCalled();
    expect(latest(r, d.id).queue[0]?.failed).toMatch(/no claude session/);
  });

  it('claude after a fallback gets the cursor note', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    r.tmuxAlive.clear();
    await r.tick();
    await r.disp.reply(d.id, 'claude again', { engine: 'claude', source: 'reply' });
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(r.claude.reply.mock.calls[0]?.[1]).toBe(`${claudeAfterCursorNote(null)}\n\nclaude again`);
    expect(latest(r, d.id).runs.map((x) => x.engine)).toEqual(['claude', 'cursor', 'claude']);
  });
});

describe('router', () => {
  it('usage limit on route auto falls back once to cursor', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(r.rows('dispatch.fallback')[0]).toEqual({ from: 'claude', to: 'cursor', reason: 'usageLimit', evidence: LIMIT });
    expect(r.claude.stop).toHaveBeenCalledWith('aaaa1111');
    const after = latest(r, d.id);
    expect(after.fellBack).toBe(true);
    expect(after.runs.map((x) => x.outcome)).toEqual(['fellBack', null]);
    expect(after.status).toBe('running');
    expect(r.starts[0]?.prompt).toBe(handoffPrompt({ block: BLOCK, terms: 'TERMS', reason: 'usageLimit', brief: 'do the thing', lastMessage: 'LAST' }));
    expect(r.notify).toHaveBeenCalledWith('dispatchFallback', expect.objectContaining({ id: d.id }), 'Fix it: Claude stopped (usageLimit), Cursor took over', 'Fix it');
    await r.tick();
    await r.tick();
    expect(r.starts).toHaveLength(1);
  });

  it('early failure with no session after the window falls back', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.claude.start.mockClear();
    await r.tick();
    expect(latest(r, d.id).runs).toHaveLength(1);
    r.clock.t += 120_000;
    await r.tick();
    expect(r.rows('dispatch.fallback')[0]).toMatchObject({ reason: 'earlyFailure', evidence: 'no session after 120 s' });
  });

  it('route claude fails instead of falling back', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'claude' });
    r.sessions.set(summary({ state: 'idle', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(latest(r, d.id)).toMatchObject({ status: 'failed', fellBack: false });
    expect(latest(r, d.id).runs[0]?.outcome).toBe('failed');
    expect(r.notify).toHaveBeenCalledWith('dispatchFailed', expect.anything(), expect.any(String), 'Fix it');
    expect(r.starts).toHaveLength(0);
  });

  it('cursor not installed fails the dispatch', async () => {
    const r = rig({ installed: false });
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(latest(r, d.id)).toMatchObject({ status: 'failed', error: 'cursor-agent not installed' });
    expect(r.notify.mock.calls.map((c) => c[0])).toEqual(['dispatchFailed']);
  });

  it('fallback without a worktree is refused', async () => {
    const r = rig({ useWorktree: false });
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', cwd: '/w/Backend/x', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(latest(r, d.id)).toMatchObject({ status: 'failed', error: 'cursor needs a worktree' });
  });
});

describe('cursor runs', () => {
  it('writes a row per new line once, sets chatId, and finishes ok', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.legacy(d);
    r.log(d, 1, INIT + ASSISTANT);
    await r.tick();
    expect(r.rows('dispatch.cursor')).toHaveLength(2);
    expect(latest(r, d.id).runs[0]?.chatId).toBe('chat-1');
    await r.tick();
    expect(r.rows('dispatch.cursor')).toHaveLength(2);
    r.log(d, 1, OK, true);
    r.alive.delete(101);
    await r.tick();
    expect(r.rows('dispatch.cursor')).toHaveLength(3);
    expect(latest(r, d.id)).toMatchObject({ status: 'idle' });
    expect(latest(r, d.id).runs[0]).toMatchObject({ outcome: 'ok' });
    expect(r.notify).not.toHaveBeenCalled();
  });

  it('gone with no result: failed with errorText, including an unterminated stderr line', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.legacy(d);
    r.log(d, 1, `${INIT}Error: not logged in\nlast line without newline`);
    r.alive.delete(101);
    await r.tick();
    const after = latest(r, d.id);
    expect(after).toMatchObject({ status: 'failed' });
    expect(after.runs[0]).toMatchObject({ outcome: 'failed', reason: 'Error: not logged in\nlast line without newline' });
    expect(r.rows('dispatch.failed').at(-1)).toMatchObject({ reason: 'Error: not logged in\nlast line without newline' });
    expect(r.notify).toHaveBeenCalledTimes(1);
  });

  it('prefers result.text when the result is not ok, and has a default reason', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.legacy(d);
    r.log(d, 1, '{"type":"result","subtype":"error","is_error":true,"result":"model refused"}\n');
    r.alive.delete(101);
    await r.tick();
    expect(latest(r, d.id).runs[0]?.reason).toBe('model refused');
    const r2 = rig();
    const d2 = await r2.disp.start({ ...input, route: 'cursor' });
    r2.legacy(d2);
    r2.log(d2, 1, '');
    r2.alive.delete(101);
    await r2.tick();
    expect(latest(r2, d2.id).runs[0]?.reason).toBe('cursor exited without a result');
  });

  it('a later cursor turn resumes only a chat id that was seen in a log', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.legacy(d);
    r.log(d, 1, 'boom\n');
    r.alive.delete(101);
    await r.tick();
    await r.disp.reply(d.id, 'try again', { source: 'reply' });
    expect(r.starts[1]).toEqual({
      n: 2, chatId: null,
      prompt: `${handoffPrompt({ block: BLOCK, terms: 'TERMS', reason: 'picked', brief: 'do the thing', lastMessage: null })}\n\ntry again`,
    });

    const r2 = rig();
    const d2 = await r2.disp.start({ ...input, route: 'cursor' });
    r2.legacy(d2);
    r2.log(d2, 1, INIT + OK);
    r2.alive.delete(101);
    await r2.tick();
    await r2.disp.reply(d2.id, 'next', { source: 'reply' });
    expect(r2.starts[1]).toEqual({ n: 2, chatId: 'chat-1', prompt: cursorTurnPrompt({ block: null, terms: 'TERMS', text: 'next', note: null }) });
  });

  it('a reply waits for a running cursor turn, then goes', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.legacy(d);
    r.log(d, 1, INIT);
    await r.disp.reply(d.id, 'queued one', { source: 'reply' });
    expect(r.starts).toHaveLength(1);
    r.log(d, 1, OK, true);
    r.alive.delete(101);
    await r.tick();
    await r.tick();
    expect(r.starts).toHaveLength(2);
    expect(r.starts[1]?.chatId).toBe('chat-1');
    expect(r.rows('dispatch.prompt').at(-1)).toMatchObject({ source: 'queued', text: 'queued one' });
  });
});

describe('stop', () => {
  it('claude: claude stop, run stopped, status stays stopped', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'working' }));
    await r.tick();
    const stopped = await r.disp.stop(d.id);
    expect(r.claude.stop).toHaveBeenCalledWith('aaaa1111');
    expect(stopped).toMatchObject({ status: 'stopped' });
    expect(stopped.runs[0]?.outcome).toBe('stopped');
    expect(r.rows('dispatch.stopped')).toHaveLength(1);
    r.sessions.set(summary({ state: 'idle' }));
    await r.tick();
    expect(latest(r, d.id).status).toBe('stopped');
  });

  it('cursor: SIGTERM to the pid', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.legacy(d);
    const stopped = await r.disp.stop(d.id);
    expect(r.kill).toHaveBeenCalledWith(101, 'SIGTERM');
    expect(stopped).toMatchObject({ status: 'stopped' });
    expect(stopped.runs[0]?.outcome).toBe('stopped');
  });
});

describe('stop and resume without the session in the store', () => {
  it('stop sends the last run agents id to claude', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    const stopped = await r.disp.stop(d.id);
    expect(r.claude.stop).toHaveBeenCalledWith('aaaa1111');
    expect(stopped.runs[0]?.outcome).toBe('stopped');
  });

  it('resume of a dispatch session retention dropped uses the dispatch cwd and adds a run', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    const next = await r.disp.resume('s1');
    expect(r.claude.resume).toHaveBeenCalledWith('s1', latest(r, d.id).worktree ?? latest(r, d.id).cwd ?? latest(r, d.id).repoDir, 'aaaa1111');
    expect(next.id).toBe(d.id);
    expect(next.runs).toHaveLength(2);
  });

  it('resume refuses while the worker lives, and an unknown session is not found', async () => {
    const r = rig();
    await r.disp.start(input);
    r.sessions.worker.mockReturnValue({ sessionId: 's1', agentsId: 'aaaa1111', cwd: '/w' });
    await expect(r.disp.resume('s1')).rejects.toThrow('still running');
    await expect(r.disp.resume('nope')).rejects.toThrow('not found');
  });

  it('resume refuses a session with no saved conversation and never calls claude', async () => {
    const r = rig({ hasTranscript: () => false });
    await r.disp.start(input);
    await expect(r.disp.resume('s1')).rejects.toThrow('no saved conversation to reopen');
    expect(r.claude.resume).not.toHaveBeenCalled();
    expect(r.rows('dispatch.resumeRefused')[0]).toMatchObject({ sessionId: 's1', error: 'no saved conversation to reopen' });
  });

  it('a resume that claude fails is ledgered with its reason', async () => {
    const r = rig();
    await r.disp.start(input);
    r.claude.resume.mockRejectedValueOnce(new Error('resume made a copy'));
    await expect(r.disp.resume('s1')).rejects.toThrow('resume made a copy');
    expect(r.rows('dispatch.resumeRefused')[0]).toMatchObject({ sessionId: 's1', error: 'resume made a copy' });
  });
});

describe('restart', () => {
  it('recover marks a dead cursor run failed, keeps the queue, and does not repeat rows or notifications', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.legacy(d);
    r.log(d, 1, INIT + ASSISTANT);
    await r.tick();
    await r.disp.reply(d.id, 'kept', { source: 'reply' });
    r.log(d, 1, 'half a line', true);
    r.alive.delete(101);

    const again = r.make();
    again.disp.recover();
    await again.disp.settled();
    const after = again.store.get(d.id)!;
    expect(after.status).toBe('failed');
    expect(after.runs[0]?.outcome).toBe('failed');
    expect(after.queue).toHaveLength(1);
    expect(after.queue[0]?.sentAt).toBeNull();
    expect(r.rows('dispatch.cursor')).toHaveLength(2);
    expect(r.notify).toHaveBeenCalledTimes(1);

    const third = r.make();
    third.disp.recover();
    await third.disp.settled();
    third.disp.tick();
    await third.disp.settled();
    expect(r.notify).toHaveBeenCalledTimes(1);
  });

  it('recover keeps a live cursor run running', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    const again = r.make();
    again.disp.recover();
    expect(again.store.get(d.id)).toMatchObject({ status: 'running' });
  });
});

describe('stampRows', () => {
  it('gives rows with at 0 the run start', () => {
    const rows = stampRows([{ at: 0, role: 'user', text: 'a', uuid: null }, { at: 7, role: 'assistant', text: 'b', uuid: null }], 500);
    expect(rows.map((x) => x.at)).toEqual([500, 7]);
  });
});

describe('branch drift', () => {
  const multi: DispatchStart = { ...input, extraRepos: ['Backend/y'], branch: 'feat/shared' };
  const wtX = '/w/Backend/x/.claude/worktrees/feat-shared';
  const wtY = '/w/Backend/y/.claude/worktrees/feat-shared';
  const drifts = (r: ReturnType<typeof rig>) => r.notify.mock.calls.filter((c) => c[0] === 'dispatchBranchDrift');

  it('a new drift is recorded, ledgered and notified once; later ticks add nothing', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    await r.tick();
    expect(latest(r, d.id).drift).toEqual([]);
    r.at.set(wtY, 'other');
    await r.tick();
    await r.tick();
    expect(latest(r, d.id).drift).toEqual([{ repo: 'Backend/y', branch: 'other' }]);
    expect(r.rows('dispatch.branchDrift')).toHaveLength(1);
    expect(r.rows('dispatch.branchDrift')[0]).toMatchObject({ repo: 'Backend/y', branch: 'other' });
    expect(drifts(r)).toHaveLength(1);
    expect(drifts(r)[0]?.[2]).toContain('Backend/y');
  });

  it('a drift saved before a restart is not alerted again by a fresh dispatcher', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    r.at.set(wtY, 'other');
    await r.tick();
    const fresh = r.make();
    await r.tick(fresh.disp);
    expect(fresh.store.get(d.id)?.drift).toEqual([{ repo: 'Backend/y', branch: 'other' }]);
    expect(r.rows('dispatch.branchDrift')).toHaveLength(1);
    expect(drifts(r)).toHaveLength(1);
  });

  it('two new drifts in one tick are each written and sent once', async () => {
    const r = rig();
    await r.disp.start(multi);
    r.at.set(wtX, 'a');
    r.at.set(wtY, 'b');
    const update = vi.spyOn(r.store, 'update');
    await r.tick();
    expect(update.mock.calls.filter((c) => 'drift' in c[1])).toHaveLength(1);
    expect(r.rows('dispatch.branchDrift')).toHaveLength(2);
    expect(drifts(r)).toHaveLength(2);
  });

  it('a repo back on the branch is cleared with a resolved row and no notification', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    r.at.set(wtY, 'other');
    await r.tick();
    r.at.delete(wtY);
    await r.tick();
    expect(latest(r, d.id).drift).toEqual([]);
    expect(r.rows('dispatch.branchDrift')).toHaveLength(2);
    expect(r.rows('dispatch.branchDrift')[1]).toMatchObject({ repo: 'Backend/y', resolved: true });
    expect(drifts(r)).toHaveLength(1);
  });

  it('a drifted repo moving to a third branch updates the record and the ledger, not the alert', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    r.at.set(wtY, 'other');
    await r.tick();
    r.at.set(wtY, 'third');
    await r.tick();
    expect(latest(r, d.id).drift).toEqual([{ repo: 'Backend/y', branch: 'third' }]);
    expect(r.rows('dispatch.branchDrift')).toHaveLength(2);
    expect(r.rows('dispatch.branchDrift')[1]).toMatchObject({ repo: 'Backend/y', branch: 'third' });
    expect(drifts(r)).toHaveLength(1);
  });

  it('a detached head or an unreadable branch is drift with branch null', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    r.at.set(wtY, 'detached@abc1234');
    r.at.set(wtX, null);
    await r.tick();
    expect(latest(r, d.id).drift).toEqual([{ repo: 'Backend/x', branch: null }, { repo: 'Backend/y', branch: null }]);
  });

  it('a missing worktree directory is not drift and branchAt is not asked', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    const asked: string[] = [];
    r.missing.add(wtY);
    const probe = r.make({ branchAt: (cwd) => { asked.push(cwd); return 'feat/shared'; } });
    await r.tick(probe.disp);
    expect(probe.store.get(d.id)?.drift).toEqual([]);
    expect(r.rows('dispatch.branchDrift')).toHaveLength(0);
    expect(drifts(r)).toHaveLength(0);
    expect(asked).toEqual([wtX]);
  });

  it('a stored drift whose worktree is gone is cleared with a resolved row and no notification', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    r.at.set(wtY, 'other');
    await r.tick();
    r.missing.add(wtY);
    await r.tick();
    await r.tick();
    expect(latest(r, d.id).drift).toEqual([]);
    expect(r.rows('dispatch.branchDrift')).toHaveLength(2);
    expect(r.rows('dispatch.branchDrift')[1]).toMatchObject({ repo: 'Backend/y', resolved: true });
    expect(drifts(r)).toHaveLength(1);
  });

  it('checks no dispatch with the worktree off', async () => {
    const r = rig({ useWorktree: false });
    const d = await r.disp.start({ ...input, branch: 'feat/x' });
    expect(d.branch).toBe('main');
    r.at.set('/w/Backend/x', 'other');
    await r.tick();
    expect(latest(r, d.id).drift).toEqual([]);
    expect(r.rows('dispatch.branchDrift')).toHaveLength(0);
    expect(drifts(r)).toHaveLength(0);
  });

  it('checks no stopped dispatch', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    await r.disp.stop(d.id);
    r.at.set(wtY, 'other');
    await r.tick();
    expect(latest(r, d.id).drift).toEqual([]);
    expect(drifts(r)).toHaveLength(0);
  });

  it('an old dispatch file loads with drift []', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    const file = join(r.root, 'dispatch', `${d.id}.json`);
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete raw.drift;
    writeFileSync(file, JSON.stringify(raw));
    expect(r.make().store.get(d.id)?.drift).toEqual([]);
  });
});

describe('fix round 1', () => {
  const lim = (r: ReturnType<typeof rig>) => ({ at: r.clock.t + 1, text: LIMIT });

  it('a reply after a failed route-claude dispatch keeps running on the old error', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'claude' });
    r.sessions.set(summary({ state: 'idle', lastApiError: lim(r) }));
    await r.tick();
    expect(latest(r, d.id).status).toBe('failed');
    r.clock.t += 1000;
    await r.disp.reply(d.id, 'again', { source: 'reply' });
    expect(latest(r, d.id)).toMatchObject({ status: 'running' });
    expect(latest(r, d.id).runs[0]?.turnAt).toBe(r.clock.t);
    await r.tick();
    await r.tick();
    expect(latest(r, d.id).status).not.toBe('failed');
    expect(r.notify).toHaveBeenCalledTimes(1);
  });

  it('a usage limit on turn 2 of an auto dispatch falls back once', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    r.clock.t += 1000;
    await r.disp.reply(d.id, 'turn two', { source: 'reply' });
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t, lastApiError: lim(r) }));
    await r.tick();
    await r.tick();
    expect(r.rows('dispatch.fallback')).toHaveLength(1);
    expect(r.starts).toHaveLength(1);
    expect(latest(r, d.id).fellBack).toBe(true);
  });

  it('while waiting for a reply the second queued reply waits for newer activity and a turn end', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'one', { source: 'reply' });
    await r.disp.reply(d.id, 'two', { source: 'reply' });
    r.clock.t += 1000;
    r.hooks.set('s1', { promptAt: r.clock.t - 1000, stopAt: r.clock.t - 500 });
    r.sessions.set(summary({ state: 'waiting', waitingFor: 'reply', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one']);
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('a queued reply is sent once the session is blocked on a prose question', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'answer', { source: 'reply' });
    r.clock.t += 1000;
    r.hooks.set('s1', { promptAt: r.clock.t - 1000, stopAt: r.clock.t - 500 });
    r.sessions.set(summary({ state: 'waiting', waitingFor: 'reply', askLine: 'Which one?', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['answer']);
  });

  it('an engine switch sends every unsent entry once, oldest first', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'working' }));
    await r.tick();
    await r.disp.reply(d.id, 'A', { source: 'reply' });
    await r.disp.reply(d.id, 'B', { engine: 'cursor', source: 'reply' });
    expect(r.starts).toHaveLength(1);
    expect(r.starts[0]?.prompt.endsWith('\n\nA\n\nB')).toBe(true);
    expect(latest(r, d.id).queue.every((q) => q.sentAt !== null)).toBe(true);
    await r.tick();
    expect(r.claude.reply).not.toHaveBeenCalled();
    expect(r.starts).toHaveLength(1);
  });

  it('a reply to a failed dispatch takes the older entries with it', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'claude' });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'A', { source: 'reply' });
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t, lastApiError: lim(r) }));
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t, lastApiError: { at: r.clock.t, text: LIMIT } }));
    await r.tick();
    expect(latest(r, d.id).status).toBe('failed');
    r.clock.t += 1000;
    await r.disp.reply(d.id, 'B', { source: 'reply' });
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['A\n\nB']);
    expect(latest(r, d.id).queue.every((q) => q.sentAt !== null)).toBe(true);
  });

  it('a refused fallback still stops the claude session, before any worktree work', async () => {
    const r = rig({ installed: false });
    await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', lastApiError: lim(r) }));
    await r.tick();
    expect(r.claude.stop).toHaveBeenCalledWith('aaaa1111');
    expect(r.rows('dispatch.fallback')).toHaveLength(0);
  });

  it('stop marks stopped even when claude stop throws, and ledgers the error', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.claude.stop.mockRejectedValueOnce(new Error('nope'));
    const stopped = await r.disp.stop(d.id);
    expect(stopped.status).toBe('stopped');
    expect(r.rows('dispatch.failed')[0]).toMatchObject({ error: 'claude stop failed: nope' });
  });

  it('a cursor reply before the claude session shows reuses the worktree the start made', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    await r.disp.reply(d.id, 'cursor now', { engine: 'cursor', source: 'reply' });
    expect(r.worktree.ensureWorktrees).toHaveBeenCalledTimes(1);
    expect(r.starts).toHaveLength(1);
    expect(latest(r, d.id).queue[0]?.failed).toBeUndefined();
  });

  it('a cursor launch error during a reply writes one dispatch.failed row', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.cursor.startTerminal.mockRejectedValueOnce(new Error('spawn failed'));
    await r.disp.reply(d.id, 'cursor now', { engine: 'cursor', source: 'reply' });
    expect(r.rows('dispatch.failed')).toHaveLength(1);
    expect(latest(r, d.id).queue[0]?.failed).toBe('spawn failed');
  });

  it('settled waits for work in flight', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    let release: () => void = () => {};
    r.claude.stop.mockImplementationOnce(() => new Promise<undefined>((done) => { release = () => done(undefined); }));
    const p = r.disp.stop(d.id);
    let done = false;
    void r.disp.settled().then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await p;
    await r.disp.settled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(done).toBe(true);
  });
});

describe('fix round 2', () => {
  async function sentOne() {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'one', { source: 'reply' });
    await r.disp.reply(d.id, 'two', { source: 'reply' });
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one']);
    return { r, id: d.id, turnAt: r.clock.t };
  }

  it('the second reply waits for proof that the first turn started, then ended', async () => {
    const { r, turnAt } = await sentOne();
    r.sessions.set(summary({ state: 'waiting', waitingFor: 'reply', updatedAt: turnAt + 1 }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.sessions.set(summary({ state: 'idle', updatedAt: turnAt + 2 }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.hooks.set('s1', { promptAt: turnAt, stopAt: null });
    r.sessions.set(summary({ state: 'idle', updatedAt: turnAt + 3 }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.hooks.set('s1', { promptAt: turnAt, stopAt: turnAt + 3 });
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('a Stop after the prompt is proof of the end; the proof survives a restart', async () => {
    const { r, id, turnAt } = await sentOne();
    r.hooks.set('s1', { promptAt: turnAt + 5, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: turnAt + 5 }));
    await r.tick();
    expect(latest(r, id).runs[0]?.turnSeenAt).toBe(turnAt + 5);
    r.hooks.clear();
    const again = r.make();
    r.sessions.set(summary({ state: 'idle', updatedAt: turnAt + 6 }));
    await r.tick(again.disp);
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('a Stop at or after turnAt proves a turn that had no prompt hook (a slash reply)', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, '/compact', { source: 'reply', interrupt: true });
    await r.disp.reply(d.id, 'next', { source: 'reply' });
    const turnAt = latest(r, d.id).runs[0]!.turnAt!;
    r.sessions.set(summary({ state: 'idle', updatedAt: turnAt + 5 }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.hooks.set('s1', { promptAt: null, stopAt: turnAt + 3 });
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['/compact', 'next']);
  });

  it('turnAt is the resumedAt the runner reports', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    r.claude.reply.mockResolvedValueOnce({ agentsId: 'aaaa1111', resumedAt: 12345 } as never);
    await r.disp.reply(d.id, 'x', { source: 'reply', interrupt: true });
    expect(latest(r, d.id).runs[0]?.turnAt).toBe(12345);
  });

  it('a queued entry drains into the terminal of the latest cursor run', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'A', { source: 'reply' });
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t, lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    await r.tick();
    expect(r.starts).toHaveLength(1);
    expect(r.hub.type).toHaveBeenCalledWith(d.id, { kind: 'cursor', tmux: `wb-${d.id}-2`, cwd: '/w/Backend/x/.claude/worktrees/feat-fix-it' }, 'A');
    expect(r.claude.reply).not.toHaveBeenCalled();
  });

  it('a cursor launch error in a reply leaves the dispatch idle with the error', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.cursor.startTerminal.mockRejectedValueOnce(new Error('spawn failed'));
    await r.disp.reply(d.id, 'go', { engine: 'cursor', source: 'reply' });
    expect(latest(r, d.id)).toMatchObject({ status: 'idle', error: 'spawn failed' });
  });

  it('a dispatch that ends failed stops its live claude session', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'claude' });
    r.sessions.set(summary({ state: 'idle', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(latest(r, d.id).status).toBe('failed');
    expect(r.claude.stop).toHaveBeenCalledWith('aaaa1111');
    expect(r.claude.stop).toHaveBeenCalledTimes(1);
  });

  it('a refused fallback stops claude once', async () => {
    const r = rig({ installed: false });
    await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(r.claude.stop).toHaveBeenCalledTimes(1);
  });
});

describe('fix round 3', () => {
  async function sentOne() {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'one', { source: 'reply' });
    await r.disp.reply(d.id, 'two', { source: 'reply' });
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one']);
    return { r, id: d.id, turnAt: r.clock.t };
  }

  it('a refusal changes nothing: the claude run stays alive and the status stays', async () => {
    const r = rig({ installed: false });
    const d = await r.disp.start(input);
    await r.disp.reply(d.id, 'go', { engine: 'cursor', source: 'reply' });
    expect(r.claude.stop).not.toHaveBeenCalled();
    expect(latest(r, d.id).runs[0]?.outcome).toBeNull();
    expect(latest(r, d.id).status).toBe('starting');
    expect(latest(r, d.id).queue[0]?.failed).toBe('cursor-agent not installed');
  });

  it('a worktree failure after the stop leaves the dispatch idle with the error', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.store.update(d.id, { worktree: null, cwd: null });
    r.missing.add('/w/Backend/x/.claude/worktrees/feat-fix-it');
    r.worktree.ensureWorktrees.mockRejectedValueOnce(new Error('git worktree add failed'));
    await r.disp.reply(d.id, 'go', { engine: 'cursor', source: 'reply' });
    expect(r.claude.stop).toHaveBeenCalledWith('aaaa1111');
    expect(latest(r, d.id)).toMatchObject({ status: 'idle', error: 'git worktree add failed' });
  });

  it('a claude run after a cursor run starts at resumedAt', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t, lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    r.log(d, 2, INIT + OK);
    r.alive.delete(102);
    await r.tick();
    r.claude.reply.mockResolvedValueOnce({ agentsId: 'aaaa1111', resumedAt: 777 } as never);
    await r.disp.reply(d.id, 'again', { engine: 'claude', source: 'reply' });
    expect(latest(r, d.id).runs[2]).toMatchObject({ engine: 'claude', startedAt: 777, turnAt: 777 });
  });

  it('run 1 gets turnAt from just before the start command', async () => {
    const r = rig();
    r.claude.start.mockImplementationOnce(async () => {
      r.clock.t += 500;
      return { agentsId: 'aaaa1111', sessionId: 's1', worktree: '/w/Backend/x/.claude/worktrees/feat-fix-it' };
    });
    const d = await r.disp.start(input);
    expect(d.runs[0]).toMatchObject({ turnAt: 10_000, startedAt: 10_000 });
  });

  it('an idle summary alone does not end the turn; a Stop does', async () => {
    const { r, turnAt } = await sentOne();
    r.hooks.set('s1', { promptAt: turnAt, stopAt: null });
    r.sessions.set(summary({ state: 'idle', updatedAt: turnAt + 1 }));
    await r.tick();
    r.clock.t = turnAt + 2;
    r.sessions.set(summary({ state: 'idle', updatedAt: turnAt + 2 }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.hooks.set('s1', { promptAt: turnAt, stopAt: turnAt + 2 });
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('working seen after the prompt, then idle, ends the turn', async () => {
    const { r, turnAt } = await sentOne();
    r.hooks.set('s1', { promptAt: turnAt, stopAt: null });
    r.clock.t = turnAt + 1;
    r.sessions.set(summary({ state: 'working', updatedAt: turnAt + 1 }));
    await r.tick();
    r.clock.t = turnAt + 2;
    r.sessions.set(summary({ state: 'idle', updatedAt: turnAt + 2 }));
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('after a restart with no hook memory, the ledger hook rows are the proof', async () => {
    const { r, turnAt } = await sentOne();
    r.hooks.clear();
    r.ledgerHooks.set('s1', { promptAt: turnAt + 1, stopAt: turnAt + 2 });
    r.clock.t = turnAt + 3;
    r.sessions.set(summary({ state: 'idle', updatedAt: turnAt + 3 }));
    await r.tick(r.make().disp);
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('no proof by the timeout and not busy: the turn is assumed ended and ledgered', async () => {
    const { r, turnAt } = await sentOne();
    r.clock.t = turnAt + 119_999;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.clock.t = turnAt + 120_000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toHaveLength(1);
    expect(r.rows('dispatch.turnAssumed')[0]).toMatchObject({ reason: 'no turn proof' });
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('a usage limit stamped while claude.start was still polling falls back', async () => {
    const r = rig();
    r.claude.start.mockImplementationOnce(async () => {
      r.clock.t += 3000;
      return { agentsId: 'aaaa1111', sessionId: 's1', worktree: '/w/Backend/x/.claude/worktrees/feat-fix-it' };
    });
    await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t, lastApiError: { at: 11_000, text: LIMIT } }));
    await r.tick();
    expect(r.rows('dispatch.fallback')[0]).toMatchObject({ from: 'claude', to: 'cursor', reason: 'usageLimit' });
  });

  it('the ledger is read once per turn, then only past the last check, and not at all after the assumption', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'one', { source: 'reply' });
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    const turnAt = r.clock.t;
    expect(latest(r, d.id).runs[0]?.turnAt).toBe(turnAt);
    r.hooks.clear();
    r.hookRowCalls.length = 0;
    for (const t of [turnAt + 1000, turnAt + 2000, turnAt + 3000]) {
      r.clock.t = t;
      r.sessions.set(summary({ state: 'idle', updatedAt: t }));
      await r.tick();
    }
    const calls = r.hookRowCalls;
    expect(calls[0]?.since).toBe(turnAt);
    expect(calls.length).toBeGreaterThan(1);
    for (let i = 1; i < calls.length; i += 1) {
      expect(calls[i]!.until).toBeGreaterThan(calls[i - 1]!.until);
      expect(calls[i]!.since).toBe(Math.max(turnAt, calls[i - 1]!.until - 2000));
    }
    for (const c of calls) expect(c.until).toBeLessThanOrEqual(turnAt + 120_000);
    r.clock.t = turnAt + 120_000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toHaveLength(1);
    const after = r.hookRowCalls.length;
    r.clock.t = turnAt + 125_000;
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    r.clock.t = turnAt + 130_000;
    await r.tick();
    expect(r.hookRowCalls.length).toBe(after);
  });

  it('a started turn with no end proof by the timeout and not busy is assumed ended', async () => {
    const { r, turnAt } = await sentOne();
    r.hooks.set('s1', { promptAt: turnAt + 1, stopAt: null });
    r.clock.t = turnAt + 1;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    r.clock.t = turnAt + 1 + 119_999;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.clock.t = turnAt + 1 + 120_000;
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toHaveLength(0);
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toEqual([expect.objectContaining({ reason: 'no end proof' })]);
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('the timeout does not fire while the session is busy', async () => {
    const { r, turnAt } = await sentOne();
    r.clock.t = turnAt + 130_000;
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toHaveLength(0);
  });

  async function oneSent() {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'one', { source: 'reply' });
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.hooks.clear();
    r.hookRowCalls.length = 0;
    return { r, id: d.id, turnAt: r.clock.t };
  }

  it('a turn ended by a ledger Stop is persisted and read no more until the next send', async () => {
    const { r, id, turnAt } = await oneSent();
    r.ledgerRows.push({ kind: 'prompt', at: turnAt + 1 }, { kind: 'stop', at: turnAt + 2 });
    r.clock.t = turnAt + 200_000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(latest(r, id).runs[0]?.turnEndedAt).toBe(r.clock.t);
    expect(r.rows('dispatch.turnAssumed')).toHaveLength(0);
    const after = r.hookRowCalls.length;
    for (const t of [turnAt + 205_000, turnAt + 210_000, turnAt + 215_000]) {
      r.clock.t = t;
      r.sessions.set(summary({ state: 'idle', updatedAt: t }));
      await r.tick();
    }
    expect(r.hookRowCalls.length).toBe(after);
    await r.disp.reply(id, 'two', { source: 'reply' });
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
    expect(latest(r, id).runs[0]?.turnEndedAt).toBeUndefined();
    r.clock.t += 1000;
    await r.tick();
    expect(r.hookRowCalls.length).toBeGreaterThan(after);
    expect(r.hookRowCalls.at(-1)!.since).toBe(turnAt + 215_000);
  });

  it('a turn waiting on a permission is never assumed over', async () => {
    const { r, id, turnAt } = await oneSent();
    r.clock.t = turnAt + 130_000;
    r.sessions.set(summary({ state: 'waiting', waitingFor: 'permission', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toHaveLength(0);
    r.hooks.set('s1', { promptAt: turnAt + 130_001, stopAt: null });
    r.clock.t = turnAt + 130_001;
    await r.tick();
    expect(latest(r, id).runs[0]?.turnSeenAt).toBe(turnAt + 130_001);
    r.clock.t = turnAt + 260_002;
    r.sessions.set(summary({ state: 'waiting', waitingFor: 'question', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toHaveLength(0);
  });

  it('a hook row appended just after a read, stamped before its end, is found by the next read', async () => {
    const { r, id, turnAt } = await oneSent();
    r.ledgerRows.push({ kind: 'prompt', at: turnAt + 500 });
    r.clock.t = turnAt + 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(latest(r, id).runs[0]?.turnSeenAt).toBe(turnAt + 500);
    r.clock.t = turnAt + 5000;
    await r.tick();
    r.ledgerRows.push({ kind: 'stop', at: turnAt + 4000 });
    r.clock.t = turnAt + 6000;
    await r.tick();
    expect(latest(r, id).runs[0]?.turnEndedAt).toBe(turnAt + 6000);
  });
});

describe('reply wait counts for the turn timeout', () => {
  async function sentOne() {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'one', { source: 'reply' });
    await r.disp.reply(d.id, 'two', { source: 'reply' });
    r.clock.t += 1000;
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one']);
    return { r, id: d.id, turnAt: r.clock.t };
  }

  it('a session waiting for a reply with no prompt and no Stop is assumed over at the timeout', async () => {
    const { r, turnAt } = await sentOne();
    r.hooks.clear();
    const waiting = { state: 'waiting', waitingFor: 'reply' } as const;
    r.clock.t = turnAt + 119_999;
    r.sessions.set(summary({ ...waiting, updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.clock.t = turnAt + 120_000;
    r.sessions.set(summary({ ...waiting, updatedAt: r.clock.t }));
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toEqual([expect.objectContaining({ reason: 'no turn proof' })]);
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('a session waiting for a reply after a seen prompt is assumed over at the end-proof timeout', async () => {
    const { r, turnAt } = await sentOne();
    r.hooks.set('s1', { promptAt: turnAt + 1, stopAt: null });
    const waiting = { state: 'waiting', waitingFor: 'reply' } as const;
    r.clock.t = turnAt + 1;
    r.sessions.set(summary({ ...waiting, updatedAt: r.clock.t }));
    await r.tick();
    r.clock.t = turnAt + 1 + 119_999;
    r.sessions.set(summary({ ...waiting, updatedAt: r.clock.t }));
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.clock.t = turnAt + 1 + 120_000;
    r.sessions.set(summary({ ...waiting, updatedAt: r.clock.t }));
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toEqual([expect.objectContaining({ reason: 'no end proof' })]);
    expect(r.claude.reply.mock.calls.map((c) => c[1])).toEqual(['one', 'two']);
  });

  it('a working session past the timeout makes no hook row read', async () => {
    const { r, turnAt } = await sentOne();
    r.hooks.set('s1', { promptAt: turnAt + 1, stopAt: null });
    r.clock.t = turnAt + 1;
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    r.hooks.clear();
    r.hookRowCalls.length = 0;
    r.clock.t = turnAt + 130_000;
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    expect(r.hookRowCalls).toEqual([]);
  });
});

describe('final fix wave', () => {
  const DAY_AND_MORE = 25 * 3600_000;

  it('C1: a session swept after it was seen neither falls back nor fails; the dispatch is idle', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'done', updatedAt: r.clock.t }));
    await r.tick();
    expect(latest(r, d.id).runs[0]?.seenAt).toBe(r.clock.t);
    r.sessions.map.delete('s1');
    r.clock.t += DAY_AND_MORE;
    await r.tick();
    await r.tick();
    expect(r.rows('dispatch.fallback')).toHaveLength(0);
    expect(r.rows('dispatch.failed')).toHaveLength(0);
    expect(latest(r, d.id)).toMatchObject({ status: 'idle', fellBack: false });
    expect(r.starts).toHaveLength(0);
  });

  it('C1: a reply queued before the sweep drains once the session is gone', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'later', { source: 'reply' });
    expect(r.claude.reply).not.toHaveBeenCalled();
    r.sessions.map.delete('s1');
    r.clock.t += DAY_AND_MORE;
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(r.claude.reply.mock.calls[0]?.[1]).toBe('later');
    expect(r.rows('dispatch.fallback')).toHaveLength(0);
  });

  it('C1: a new reply to a swept session is sent at once', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    r.sessions.map.delete('s1');
    r.clock.t += DAY_AND_MORE;
    await r.tick();
    const out = await r.disp.reply(d.id, 'more', { source: 'inbox' });
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(out.failed).toBeNull();
  });

  it('N1: reply 2 stays queued while a swept session has not shown the turn of reply 1 end', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: r.clock.t });
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    r.sessions.map.delete('s1');
    r.clock.t += 60_000;
    await r.disp.reply(d.id, 'one', { source: 'reply' });
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    r.clock.t += 1000;
    const out = await r.disp.reply(d.id, 'two', { source: 'reply' });
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
    expect(out.dispatch.queue.at(-1)?.sentAt).toBeNull();
  });

  const sweptAfterReplyOne = async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: r.clock.t });
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    r.sessions.map.delete('s1');
    r.clock.t += 60_000;
    await r.disp.reply(d.id, 'one', { source: 'reply' });
    return { r, d };
  };

  it('N1: a Stop hook after the turn was seen lets a new reply go at once', async () => {
    const { r, d } = await sweptAfterReplyOne();
    r.clock.t += 1000;
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: r.clock.t + 500 });
    r.clock.t += 1000;
    await r.disp.reply(d.id, 'two', { source: 'reply' });
    expect(r.claude.reply).toHaveBeenCalledTimes(2);
  });

  it('N1: a Stop hook after the turn was seen drains a queued reply on the next tick, before the timeout', async () => {
    const { r, d } = await sweptAfterReplyOne();
    r.clock.t += 1000;
    await r.disp.reply(d.id, 'two', { source: 'reply' });
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: r.clock.t + 500 });
    r.clock.t += 1000;
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(2);
    expect(r.claude.reply.mock.calls[1]?.[1]).toBe('two');
  });

  it('N1: a Stop hook for a swept session with nothing queued closes the turn, so no false turnAssumed follows', async () => {
    const { r, d } = await sweptAfterReplyOne();
    r.clock.t += 1000;
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: r.clock.t + 500 });
    r.clock.t += 1000;
    await r.tick();
    expect(latest(r, d.id).runs[0]?.turnEndedAt).toBeDefined();
    r.clock.t += 120_000;
    await r.tick();
    expect(r.rows('dispatch.turnAssumed')).toHaveLength(0);
  });

  it('N1: the queue does not stall for good when a swept session never returns', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: r.clock.t });
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    r.sessions.map.delete('s1');
    r.clock.t += 60_000;
    await r.disp.reply(d.id, 'one', { source: 'reply' });
    await r.disp.reply(d.id, 'two', { source: 'reply' });
    r.clock.t += 120_000;
    await r.tick();
    expect(r.claude.reply).toHaveBeenCalledTimes(2);
  });

  it('C1: a dispatch saved before seenAt existed counts as seen when it has a cwd', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    const saved = latest(r, d.id);
    r.store.update(d.id, { runs: saved.runs.map(({ seenAt: _drop, ...rest }) => rest) });
    r.sessions.map.delete('s1');
    r.clock.t += DAY_AND_MORE;
    await r.tick();
    expect(r.rows('dispatch.fallback')).toHaveLength(0);
    expect(latest(r, d.id).status).toBe('idle');
  });

  it('C1: a session never seen still falls back after the early-failure window', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.clock.t += 120_000;
    await r.tick();
    expect(r.rows('dispatch.fallback')[0]).toMatchObject({ reason: 'earlyFailure' });
    expect(latest(r, d.id).fellBack).toBe(true);
  });

  it('I1: reply says which reason failed the entries this call sent', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    r.claude.reply.mockRejectedValueOnce(new Error('could not stop'));
    const out = await r.disp.reply(d.id, 'boom', { source: 'reply', interrupt: true });
    expect(out.failed).toBe('could not stop');
    expect(out.dispatch.queue[0]).toMatchObject({ failed: 'could not stop' });
  });

  it('I1: a queued reply is no failure of the call', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    const out = await r.disp.reply(d.id, 'later', { source: 'reply' });
    expect(out.failed).toBeNull();
    expect(out.dispatch.queue[0]?.sentAt).toBeNull();
  });

  it('M2: a fallback ledgers dispatch.routed with reason fallback', async () => {
    const r = rig();
    await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(r.rows('dispatch.routed')).toEqual([{ engine: 'claude', reason: 'default' }, { engine: 'cursor', reason: 'fallback' }]);
  });

  it('M2: a reply that switches engine ledgers dispatch.routed with reason picked', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle' }));
    await r.tick();
    await r.disp.reply(d.id, 'use cursor', { engine: 'cursor', source: 'reply' });
    expect(r.rows('dispatch.routed').at(-1)).toEqual({ engine: 'cursor', reason: 'picked' });
    expect(r.rows('dispatch.spawned').at(-1)).toMatchObject({ engine: 'cursor' });
  });

  it('M2: every claude resume ledgers dispatch.spawned with the argv minus the text, and the cwd', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'secret words', { source: 'reply', interrupt: true });
    const spawned = r.rows('dispatch.spawned').at(-1) as { engine: string; argv: string[]; cwd: string };
    expect(spawned).toMatchObject({ engine: 'claude', argv: ['--bg', '--resume', 's1'], cwd: '/w/Backend/x/.claude/worktrees/feat-fix-it' });
    expect(JSON.stringify(spawned)).not.toContain('secret words');
  });
});

describe('auto title', () => {
  const blank: DispatchStart = { ...input, title: null, brief: 'tidy the login page\nand its tests' };

  it('stores title null, branches from the brief and notifies with the brief line, then the session name', async () => {
    const r = rig();
    const d = await r.disp.start({ ...blank, route: 'claude' });
    expect(d.title).toBeNull();
    const started = r.claude.start.mock.calls[0]?.[0] as Dispatch;
    expect(started.title).toBeNull();
    const spawned = r.rows('dispatch.spawned')[0] as { argv: string[] };
    expect(spawned.argv).not.toContain('--name');
    expect(d.branch).toBe('feat/tidy-the-login-page');
    expect(r.rows('dispatch.created')[0]).toMatchObject({ title: null, displayTitle: 'tidy the login page' });
    r.sessions.set(summary({ state: 'idle', name: 'login-page-tidy', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(r.notify).toHaveBeenCalledWith('dispatchFailed', expect.anything(), `login-page-tidy: ${LIMIT}`, 'login-page-tidy');
  });

  it('before the session has a name the notification uses the brief line', async () => {
    const r = rig();
    await r.disp.start({ ...blank, route: 'claude' });
    r.sessions.set(summary({ state: 'idle', name: 's1', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(r.notify.mock.calls[0]?.[3]).toBe('tidy the login page');
  });

  it('the cursor route makes its worktree from the brief line', async () => {
    const r = rig();
    const d = await r.disp.start({ ...blank, route: 'cursor' });
    expect(r.worktree.ensureWorktrees.mock.calls[0]?.[2]).toBe('feat/tidy-the-login-page');
    expect(d.worktree).toBe('/w/Backend/x/.claude/worktrees/feat-tidy-the-login-page');
  });

  it('I2: making worktrees excludes them in each repo through the injected exec', async () => {
    const r = rig();
    await r.disp.start({ ...input, extraRepos: ['Backend/y'] });
    expect(typeof r.worktree.excludeWorktrees.mock.calls[0]?.[0]).toBe('function');
    expect(r.worktree.excludeWorktrees.mock.calls.map((c) => c[1])).toEqual(['/w/Backend/x', '/w/Backend/y']);
  });
});

describe('multi-repo start', () => {
  const multi: DispatchStart = { ...input, extraRepos: ['Backend/y', 'Backend/z'], branch: 'feat/shared' };
  const wt = (repo: string) => `/w/${repo}/.claude/worktrees/feat-shared`;

  it('makes every worktree, main first, before claude.start, with the branch and bases', async () => {
    const r = rig({ bases: { 'Backend/x': 'master', 'Backend/z': 'develop' } });
    const d = await r.disp.start(multi);
    expect(r.order).toEqual(['worktrees', 'start']);
    expect(r.worktree.ensureWorktrees.mock.calls[0]?.slice(1)).toEqual([
      [{ repo: 'Backend/x', repoDir: '/w/Backend/x' }, { repo: 'Backend/y', repoDir: '/w/Backend/y' }, { repo: 'Backend/z', repoDir: '/w/Backend/z' }],
      'feat/shared', { 'Backend/x': 'master', 'Backend/y': 'main', 'Backend/z': 'develop' }, false,
    ]);
    const started = r.claude.start.mock.calls[0]?.[0] as Dispatch;
    expect(started).toMatchObject({ worktree: wt('Backend/x'), branch: 'feat/shared' });
    expect(started.extraRepos.map((e) => [e.repo, e.worktree, e.branch])).toEqual([['Backend/y', wt('Backend/y'), 'feat/shared'], ['Backend/z', wt('Backend/z'), 'feat/shared']]);
    expect(d.branch).toBe('feat/shared');
  });

  it('the requested branch stays on the dispatch after the session is followed', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    r.sessions.set(summary({ cwd: wt('Backend/x'), state: 'working' }));
    await r.tick();
    expect(latest(r, d.id)).toMatchObject({ branch: 'feat/shared', worktree: wt('Backend/x') });
  });

  const term = (slug: string, scope: string[]) => ({
    slug, kind: 'term', term: slug, aliases: [], names: [], meaning: `meaning of ${slug}`, not: null, examples: [], detail: null,
    scope, priority: 2, related: [], sources: [], status: 'active', createdAt: 0, updatedAt: 0, updatedBy: '',
  });
  const note = { id: 'n1', title: 'y trap', tags: [], repos: ['Backend/y'], kind: 'gotcha', status: 'active', lastConfirmedAt: Date.now() };
  const sent = (r: ReturnType<typeof rig>) => (r.claude.start.mock.calls[0]?.[0] as Dispatch).brief;
  const READ = (dir: string, file: string) => `Before changing ${dir}, read its ${file}: it holds that repo's rules.`;

  it('the start brief carries the branch rule, each extra repo terms without the * terms, a KB line and a rules-file line', async () => {
    const r = rig({
      entries: [term('y-only', ['Backend/y']), term('everywhere', ['*']), term('x-only', ['Backend/x'])], notes: [note],
      files: [`${wt('Backend/y')}/CLAUDE.md`, `${wt('Backend/z')}/AGENTS.md`],
    });
    const d = await r.disp.start(multi);
    const brief = sent(r);
    expect(brief).toContain(branchRule('feat/shared', [wt('Backend/x'), wt('Backend/y'), wt('Backend/z')]));
    expect(brief).toContain('**y-only**');
    expect(brief).not.toContain('everywhere');
    expect(brief).not.toContain('x-only');
    expect(brief).toContain('1 notes apply to Backend/y');
    expect(brief).toContain(READ(wt('Backend/y'), 'CLAUDE.md'));
    expect(brief).toContain(READ(wt('Backend/z'), 'AGENTS.md'));
    expect(brief.endsWith('\n\ndo the thing')).toBe(true);
    expect(d.brief).toBe('do the thing');
  });

  it('CLAUDE.md wins when both exist, and a repo with neither gets no line', async () => {
    const r = rig({ files: [`${wt('Backend/y')}/CLAUDE.md`, `${wt('Backend/y')}/AGENTS.md`] });
    await r.disp.start(multi);
    expect(sent(r)).toContain(READ(wt('Backend/y'), 'CLAUDE.md'));
    expect(sent(r)).not.toContain('AGENTS.md');
    expect(sent(r)).not.toContain(READ(wt('Backend/z'), 'CLAUDE.md'));
    expect(sent(r)).not.toContain(READ(wt('Backend/z'), 'AGENTS.md'));
    expect(sent(r).match(/Before changing/g)).toHaveLength(1);
  });

  it('the prefix is stored on the dispatch; a Cursor start and a fallback carry it, with the branch rule once', async () => {
    const files = [`${wt('Backend/y')}/CLAUDE.md`];
    const r = rig({ entries: [term('y-only', ['Backend/y'])], files });
    const d = await r.disp.start({ ...multi, route: 'cursor' });
    const stored = latest(r, d.id).extraPrefix;
    expect(stored).toContain('**y-only**');
    expect(stored).toContain(READ(wt('Backend/y'), 'CLAUDE.md'));
    const rule = branchRule('feat/shared', [wt('Backend/x'), wt('Backend/y'), wt('Backend/z')]);
    const prompt = r.starts[0]!.prompt;
    expect(prompt).toContain(stored);
    expect(prompt.split(rule)).toHaveLength(2);
    const f = rig({ entries: [term('y-only', ['Backend/y'])], files });
    const d2 = await f.disp.start(multi);
    f.sessions.set(summary({ cwd: wt('Backend/x'), state: 'idle', lastApiError: { at: f.clock.t + 1, text: LIMIT } }));
    await f.tick();
    const fp = f.starts[0]!.prompt;
    expect(fp).toContain(latest(f, d2.id).extraPrefix);
    expect(fp).toContain(READ(wt('Backend/y'), 'CLAUDE.md'));
    expect(fp.split(rule)).toHaveLength(2);
    expect(sent(f)).toContain(latest(f, d2.id).extraPrefix);
  });

  it('a single-repo worktree dispatch gains only the branch rule; with the worktree off the brief is unchanged', async () => {
    const r = rig();
    await r.disp.start(input);
    expect(sent(r)).toBe(`${branchRule('feat/fix-it', ['/w/Backend/x/.claude/worktrees/feat-fix-it'])}\n\ndo the thing`);
    const off = rig({ useWorktree: false });
    await off.disp.start(input);
    expect(sent(off)).toBe('do the thing');
  });

  it('stores the repos where the branch was made, not those that reused a local one', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    expect(latest(r, d.id).branchMade).toEqual(['Backend/x', 'Backend/z']);
  });

  it('a reused branch is passed on', async () => {
    const r = rig();
    await r.disp.start({ ...multi, reuseBranch: true });
    expect(r.worktree.ensureWorktrees.mock.calls[0]?.[4]).toBe(true);
  });

  it('a failure part way fails the dispatch with the git message and starts nothing', async () => {
    const r = rig();
    r.worktree.ensureWorktrees.mockRejectedValueOnce(new Error("fatal: a branch named 'feat/shared' already exists"));
    const d = await r.disp.start(multi);
    expect(d).toMatchObject({ status: 'failed', error: "fatal: a branch named 'feat/shared' already exists" });
    expect(r.claude.start).not.toHaveBeenCalled();
    expect(r.cursor.startTerminal).not.toHaveBeenCalled();
  });

  it('a repo with no known base fails the dispatch before any git call and starts nothing', async () => {
    const r = rig();
    r.bases.get.mockImplementation((repo: string) => (repo === 'Backend/z' ? null : 'main'));
    const d = await r.disp.start(multi);
    expect(d).toMatchObject({ status: 'failed', error: 'no prod branch known for Backend/z' });
    expect(r.worktree.ensureWorktrees).not.toHaveBeenCalled();
    expect(r.claude.start).not.toHaveBeenCalled();
  });

  it('the spawned row carries the add-dir pairs and extraRepos; so does the created row', async () => {
    const r = rig();
    await r.disp.start(multi);
    const spawned = r.rows('dispatch.spawned')[0] as { argv: string[]; extraRepos: unknown; cwd: string };
    expect(spawned.argv.slice(-4)).toEqual(['--add-dir', wt('Backend/y'), '--add-dir', wt('Backend/z')]);
    expect(spawned.argv).not.toContain('-w');
    expect(spawned.cwd).toBe(wt('Backend/x'));
    const extra = [
      { repo: 'Backend/y', repoDir: '/w/Backend/y', worktree: wt('Backend/y'), branch: 'feat/shared' },
      { repo: 'Backend/z', repoDir: '/w/Backend/z', worktree: wt('Backend/z'), branch: 'feat/shared' },
    ];
    expect(spawned.extraRepos).toEqual(extra);
    expect(r.rows('dispatch.created')[0]).toMatchObject({ extraRepos: [expect.objectContaining({ repo: 'Backend/y' }), expect.objectContaining({ repo: 'Backend/z' })] });
  });

  it('with the worktree off, no worktree is made and add-dir is each repo dir', async () => {
    const r = rig({ useWorktree: false });
    const d = await r.disp.start(multi);
    expect(r.worktree.ensureWorktrees).not.toHaveBeenCalled();
    const spawned = r.rows('dispatch.spawned')[0] as { argv: string[] };
    expect(spawned.argv.slice(-4)).toEqual(['--add-dir', '/w/Backend/y', '--add-dir', '/w/Backend/z']);
    expect(d.worktree).toBeNull();
    expect((r.claude.start.mock.calls[0]?.[0] as Dispatch).extraRepos.map((e) => e.worktree)).toEqual([null, null]);
  });

  it('worktree off plus a multi-repo dispatch refuses Cursor, on a start and on a fallback', async () => {
    const r = rig({ useWorktree: false });
    const d = await r.disp.start({ ...multi, route: 'cursor' });
    expect(d).toMatchObject({ status: 'failed', error: 'cursor needs a worktree' });
    const r2 = rig({ useWorktree: false });
    const d2 = await r2.disp.start({ ...multi, route: 'auto' });
    r2.clock.t += 120_000;
    await r2.tick();
    expect(latest(r2, d2.id)).toMatchObject({ status: 'failed', error: 'cursor needs a worktree' });
    expect(r2.cursor.startTerminal).not.toHaveBeenCalled();
  });

  it('a fallback hands Cursor the same add-dirs', async () => {
    const r = rig();
    const d = await r.disp.start({ ...multi, route: 'auto' });
    r.clock.t += 120_000;
    await r.tick();
    expect(latest(r, d.id).fellBack).toBe(true);
    const spawned = r.rows('dispatch.spawned').find((row) => (row as { engine: string }).engine === 'cursor') as { argv: string[] };
    expect(spawned.argv).toEqual(expect.arrayContaining(['--add-dir', wt('Backend/y'), '--add-dir', wt('Backend/z')]));
    expect((r.cursor.startTerminal.mock.calls[0]?.[0] as Dispatch).extraRepos.map((e) => e.worktree)).toEqual([wt('Backend/y'), wt('Backend/z')]);
  });

  it('the cursor route makes all worktrees and spawns with the add-dirs', async () => {
    const r = rig();
    await r.disp.start({ ...multi, route: 'cursor' });
    expect(r.worktree.ensureWorktrees.mock.calls[0]?.[1]).toHaveLength(3);
    const spawned = r.rows('dispatch.spawned')[0] as { argv: string[]; cwd: string };
    expect(spawned.argv.slice(-4)).toEqual(['--add-dir', wt('Backend/y'), '--add-dir', wt('Backend/z')]);
    expect(spawned.cwd).toBe(wt('Backend/x'));
  });

  it('a reply stays exactly the five items, in the main worktree', async () => {
    const r = rig();
    const d = await r.disp.start(multi);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: r.clock.t });
    r.sessions.set(summary({ state: 'idle', updatedAt: r.clock.t }));
    await r.tick();
    await r.disp.reply(d.id, 'more', { source: 'reply' });
    expect(r.claude.reply).toHaveBeenLastCalledWith({ agentsId: 'aaaa1111', sessionId: 's1', cwd: wt('Backend/x') }, 'more');
    const resumed = r.rows('dispatch.spawned').at(-1) as { argv: string[] };
    expect(resumed.argv).toEqual(['--bg', '--resume', 's1']);
  });
});

describe('fix round 1', () => {
  it('with the worktree off, branch is the one checked out in the repo', async () => {
    const r = rig({ useWorktree: false, branchAt: (cwd) => (cwd === '/w/Backend/x' ? 'main' : null) });
    const d = await r.disp.start({ ...input, branch: 'feat/never' });
    expect(d.branch).toBe('main');
    expect(r.worktree.ensureWorktrees).not.toHaveBeenCalled();
  });

  it('with the worktree off and an unreadable branch, branch is null', async () => {
    const r = rig({ useWorktree: false, branchAt: () => null });
    expect((await r.disp.start(input)).branch).toBeNull();
  });

  it('a Cursor fallback before the session is seen sets cwd like a cursor start', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'auto' });
    expect(d.cwd).toBeNull();
    r.clock.t += 120_000;
    await r.tick();
    expect(latest(r, d.id)).toMatchObject({ fellBack: true, cwd: '/w/Backend/x/.claude/worktrees/feat-fix-it' });
  });
});

describe('resume', () => {
  const ended = (over: Partial<SessionSummary> = {}) => summary({ sessionId: 'abcd1234-0000', agentsId: 'abcd1234', alive: false, title: 'Old work', repo: 'Backend/x', cwd: '/w/Backend/x', ...over });

  it('refuses a session that is still running', async () => {
    const r = rig();
    r.sessions.set(ended({ alive: true }));
    await expect(r.disp.resume('abcd1234-0000')).rejects.toThrow('still running');
    expect(r.claude.resume).not.toHaveBeenCalled();
    expect(r.store.list()).toEqual([]);
  });

  it('resumes in the session cwd and binds run 1 to a dispatch marked resumedFrom', async () => {
    const r = rig();
    r.sessions.set(ended());
    const d = await r.disp.resume('abcd1234-0000');
    expect(r.claude.resume).toHaveBeenCalledWith('abcd1234-0000', '/w/Backend/x', 'abcd1234');
    expect(d).toMatchObject({
      resumedFrom: 'abcd1234-0000', title: 'Old work', repo: 'Backend/x', repoDir: '/w/Backend/x', cwd: '/w/Backend/x', useWorktree: false,
      route: 'claude', brief: '', model: null, permissionMode: 'acceptEdits', ticket: 'AS-9',
      runs: [{ n: 1, engine: 'claude', sessionId: 'abcd1234-0000', agentsId: 'abcd1234' }],
    });
    expect(r.rows('dispatch.spawned')[0]).toMatchObject({ engine: 'claude', argv: ['--bg', '--resume', 'abcd1234-0000'], cwd: '/w/Backend/x' });
  });

  it('makes no dispatch when the resume fails', async () => {
    const r = rig();
    r.sessions.set(ended());
    r.claude.resume.mockRejectedValueOnce(new Error('resume made a copy'));
    await expect(r.disp.resume('abcd1234-0000')).rejects.toThrow('resume made a copy');
    expect(r.store.list()).toEqual([]);
  });

  it('says so when the session is unknown', async () => {
    await expect(rig().disp.resume('nope')).rejects.toThrow('not found');
  });

  it('appends a run to the dispatch that owns the session and makes no second dispatch', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(ended({ sessionId: 's1', agentsId: 'aaaa1111', alive: false }));
    const next = await r.disp.resume('s1');
    expect(next.id).toBe(d.id);
    expect(r.store.list()).toHaveLength(1);
    expect(next.runs.map((x) => x.n)).toEqual([1, 2]);
    expect(next.runs[0]).toMatchObject({ outcome: 'stopped' });
    expect(next.runs[1]).toMatchObject({ sessionId: 's1', outcome: null });
    expect(next.status).toBe('running');
    expect(next.resumedFrom).toBeNull();
  });

  it('a reopened failed owner loses its error and its sent notifications', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.store.update(d.id, { status: 'failed', error: 'boom', notified: ['dispatchFailed'] });
    r.sessions.set(ended({ sessionId: 's1', agentsId: 'aaaa1111', alive: false }));
    const next = await r.disp.resume('s1');
    expect(next).toMatchObject({ status: 'running', error: null, notified: [] });
  });

  it('a card reply whose terminal text cannot be typed is marked failed', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', alive: true, updatedAt: r.clock.t }));
    r.hub.type.mockRejectedValueOnce(new Error('the terminal closed before the text was typed'));
    await r.disp.reply(d.id, 'hello', { source: 'reply', interrupt: true });
    expect(r.store.get(d.id)!.queue[0]?.failed).toBe('the terminal closed before the text was typed');
  });

  it('refreshes the session store before it answers', async () => {
    const r = rig();
    r.sessions.set(ended());
    await r.disp.resume('abcd1234-0000');
    expect(r.sessions.refreshSessions).toHaveBeenCalledTimes(1);
  });

  it('leaves turnAt unset on a promptless resume and start', async () => {
    const r = rig();
    r.sessions.set(ended());
    expect((await r.disp.resume('abcd1234-0000')).runs[0]?.turnAt).toBeUndefined();
    const d = await r.disp.start({ ...input, brief: '', useWorktree: false });
    expect(r.store.get(d.id)?.runs[0]?.turnAt).toBeUndefined();
  });
});

describe('cursor in tmux', () => {
  const WT = '/w/Backend/x/.claude/worktrees/feat-fix-it';

  it('route cursor starts a tmux run', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    const prompt = cursorTurnPrompt({ block: BLOCK, terms: 'TERMS', text: 'do the thing', note: null });
    expect(r.cursor.startTerminal).toHaveBeenCalledWith(expect.objectContaining({ id: d.id }), 1, prompt, null);
    expect(d.runs[0]).toMatchObject({ engine: 'cursor', tmux: `wb-${d.id}-1`, pid: null, logFile: null, outcome: null });
    expect(d.status).toBe('running');
    expect(r.rows('dispatch.spawned')[0]).toMatchObject({ engine: 'cursor', tmux: `wb-${d.id}-1`, cwd: WT });
    expect(r.cursor.start).not.toHaveBeenCalled();
  });

  it('auto fallback retargets open terminals with the reason', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(r.claude.stop).toHaveBeenCalledWith('aaaa1111');
    expect(r.hub.retarget).toHaveBeenCalledWith(d.id, { kind: 'cursor', tmux: `wb-${d.id}-2`, cwd: WT }, 'usageLimit');
    const stopped = r.claude.stop.mock.invocationCallOrder[0]!;
    const started = r.cursor.startTerminal.mock.invocationCallOrder[0]!;
    expect(started).toBeLessThan(r.hub.retarget.mock.invocationCallOrder[0]!);
    expect(r.hub.retarget.mock.invocationCallOrder[0]!).toBeLessThan(stopped);
  });

  it('route claude never falls back', async () => {
    const r = rig();
    await r.disp.start({ ...input, route: 'claude' });
    r.sessions.set(summary({ state: 'idle', lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    expect(r.cursor.startTerminal).not.toHaveBeenCalled();
    expect(r.hub.retarget).not.toHaveBeenCalled();
  });

  it('a gone tmux session ends the run idle and keeps the chat id found on disk', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.chatIds.set(WT, 'chat-9');
    await r.tick();
    expect(latest(r, d.id)).toMatchObject({ status: 'running' });
    expect(latest(r, d.id).runs[0]).toMatchObject({ outcome: null, chatId: 'chat-9' });
    r.tmuxAlive.clear();
    await r.tick();
    expect(latest(r, d.id)).toMatchObject({ status: 'idle' });
    expect(latest(r, d.id).runs[0]).toMatchObject({ outcome: 'ok', chatId: 'chat-9' });
    expect(r.notify).not.toHaveBeenCalled();
  });

  it('recover follows a tmux run by its session', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.tmuxAlive.clear();
    const again = r.make();
    again.disp.recover();
    await again.disp.settled();
    expect(again.store.get(d.id)).toMatchObject({ status: 'idle' });
  });

  it('stop kills the tmux session and closes the terminal', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    const stopped = await r.disp.stop(d.id);
    expect(r.cursor.kill).toHaveBeenCalledWith(`wb-${d.id}-1`);
    expect(r.hub.close).toHaveBeenCalledWith(d.id);
    expect(r.kill).not.toHaveBeenCalled();
    expect(stopped).toMatchObject({ status: 'stopped' });
    expect(stopped.runs[0]?.outcome).toBe('stopped');
  });

  it('a reply to a live tmux run is typed into its terminal', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    await r.disp.reply(d.id, 'next step', { source: 'reply' });
    expect(r.hub.type).toHaveBeenCalledWith(d.id, { kind: 'cursor', tmux: `wb-${d.id}-1`, cwd: WT }, 'next step');
    expect(r.starts).toHaveLength(1);
    expect(latest(r, d.id).queue[0]?.sentAt).not.toBeNull();
    expect(r.rows('dispatch.typed')).toEqual([{ tmux: `wb-${d.id}-1`, key: d.id }]);
  });

  it('a reply after the session is gone reopens with the chat id when known', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.chatIds.set(WT, 'chat-9');
    await r.tick();
    r.tmuxAlive.clear();
    await r.disp.reply(d.id, 'again', { source: 'reply' });
    expect(r.starts[1]).toEqual({ n: 2, chatId: 'chat-9', prompt: cursorTurnPrompt({ block: null, terms: 'TERMS', text: 'again', note: null }) });
    expect(latest(r, d.id).runs.map((x) => [x.tmux, x.outcome])).toEqual([[`wb-${d.id}-1`, 'ok'], [`wb-${d.id}-2`, null]]);
  });

  it('a reply after the session is gone reopens with the handoff when no chat id is known', async () => {
    const r = rig();
    const d = await r.disp.start({ ...input, route: 'cursor' });
    r.tmuxAlive.clear();
    await r.disp.reply(d.id, 'again', { source: 'reply' });
    expect(r.starts[1]).toEqual({
      n: 2, chatId: null,
      prompt: `${handoffPrompt({ block: BLOCK, terms: 'TERMS', reason: 'picked', brief: 'do the thing', lastMessage: null })}\n\nagain`,
    });
  });

  it('a reply to claude after a tmux cursor run kills the session and closes the terminal', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', alive: false }));
    await r.disp.reply(d.id, 'to cursor', { engine: 'cursor', source: 'reply' });
    await r.disp.reply(d.id, 'to claude', { engine: 'claude', source: 'reply' });
    expect(r.cursor.kill).toHaveBeenCalledWith(`wb-${d.id}-2`);
    expect(r.hub.close).toHaveBeenCalledWith(d.id);
    expect(r.claude.reply).toHaveBeenCalledTimes(1);
  });

  it('claude taking over a live claude session from a tmux run retargets open views', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', alive: false }));
    await r.disp.reply(d.id, 'to cursor', { engine: 'cursor', source: 'reply' });
    r.sessions.set(summary({ state: 'idle', alive: true, updatedAt: r.clock.t }));
    await r.disp.reply(d.id, 'to claude', { engine: 'claude', source: 'reply' });
    expect(r.cursor.kill).toHaveBeenCalledWith(`wb-${d.id}-2`);
    expect(r.hub.retarget).toHaveBeenLastCalledWith(d.id, { kind: 'claude', agentsId: 'aaaa1111', cwd: WT }, 'claude');
    expect(r.hub.close).not.toHaveBeenCalled();
    expect(r.hub.type).toHaveBeenLastCalledWith(d.id, { kind: 'claude', agentsId: 'aaaa1111', cwd: WT }, expect.stringContaining('to claude'));
  });

  it('never resumes a claude session that is alive: a target error fails the reply', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', alive: true, kind: 'interactive', updatedAt: r.clock.t }));
    await r.disp.reply(d.id, 'hello', { source: 'reply', interrupt: true });
    expect(r.claude.reply).not.toHaveBeenCalled();
    expect(r.hub.type).not.toHaveBeenCalled();
    expect(latest(r, d.id).queue[0]?.failed).toMatch(/another terminal/);
  });

  it('resume refuses while the owner dispatch has a live cursor run', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', alive: false, lastApiError: { at: r.clock.t + 1, text: LIMIT } }));
    await r.tick();
    r.sessions.set(summary({ state: 'idle', alive: false }));
    await expect(r.disp.resume('s1')).rejects.toThrow(/cursor run 2 of this dispatch is still open/);
    expect(r.claude.resume).not.toHaveBeenCalled();
    expect(latest(r, d.id).runs.at(-1)).toMatchObject({ engine: 'cursor', outcome: null });
  });
});

describe('a /clear keeps the run', () => {
  const WT = '/w/Backend/x/.claude/worktrees/feat-fix-it';
  async function cleared() {
    const r = rig();
    const d = await r.disp.start(input);
    r.hooks.set('s1', { promptAt: r.clock.t, stopAt: null });
    r.sessions.set(summary({ state: 'working', updatedAt: r.clock.t }));
    await r.tick();
    r.clock.t += 10;
    r.sessions.set(summary({ state: 'idle', alive: false }));
    r.sessions.set(summary({ sessionId: 's2', state: 'idle', alive: true, updatedAt: r.clock.t }));
    return { r, id: d.id };
  }

  it('rebinds the run to the live session under the same agents id and logs it', async () => {
    const { r, id } = await cleared();
    await r.tick();
    expect(latest(r, id).runs.at(-1)).toMatchObject({ sessionId: 's2', agentsId: 'aaaa1111', outcome: null });
    expect(latest(r, id).status).not.toBe('failed');
    expect(r.rows('dispatch.rebound')).toEqual([{ run: 1, from: 's1', to: 's2', agentsId: 'aaaa1111' }]);
  });

  it('types a reply into the live session and never resumes', async () => {
    const { r, id } = await cleared();
    await r.disp.reply(id, 'hello', { source: 'reply' });
    expect(r.hub.type).toHaveBeenCalledWith(id, { kind: 'claude', agentsId: 'aaaa1111', cwd: WT }, 'hello');
    expect(r.claude.reply).not.toHaveBeenCalled();
    expect(r.claude.stop).not.toHaveBeenCalled();
  });

  it('refreshes the sessions after a start so the page finds the session', async () => {
    const r = rig();
    await r.disp.start(input);
    expect(r.sessions.refreshSessions).toHaveBeenCalledTimes(1);
  });
});

describe('a switch between engines retargets before it stops the old one', () => {
  const WT = '/w/Backend/x/.claude/worktrees/feat-fix-it';
  it('claude to cursor on a reply: the view moves before claude stops', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'working', alive: true, updatedAt: r.clock.t }));
    await r.disp.reply(d.id, 'to cursor', { engine: 'cursor', source: 'reply' });
    expect(r.hub.retarget).toHaveBeenCalledWith(d.id, { kind: 'cursor', tmux: `wb-${d.id}-2`, cwd: WT }, 'moved to Cursor');
    expect(r.hub.retarget.mock.invocationCallOrder[0]!).toBeLessThan(r.claude.stop.mock.invocationCallOrder[0]!);
  });

  it('cursor to a live claude session: the view moves before the tmux session is killed', async () => {
    const r = rig();
    const d = await r.disp.start(input);
    r.sessions.set(summary({ state: 'idle', alive: false }));
    await r.disp.reply(d.id, 'to cursor', { engine: 'cursor', source: 'reply' });
    r.sessions.set(summary({ state: 'idle', alive: true, updatedAt: r.clock.t }));
    await r.disp.reply(d.id, 'to claude', { engine: 'claude', source: 'reply' });
    expect(r.hub.retarget.mock.invocationCallOrder.at(-1)!).toBeLessThan(r.cursor.kill.mock.invocationCallOrder[0]!);
  });
});
