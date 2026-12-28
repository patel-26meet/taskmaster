import { describe, expect, it } from 'vitest';
import { ClaudeRunner, claudePlainResumeArgs, claudeResumeArgs, claudeStartArgs, parseBgId, parseCopy } from '../../src/dispatch/claude';
import type { Exec } from '../../src/dispatch/exec';
import type { AgentsEntry } from '../../src/sources/agents';
import type { Dispatch } from '@taskmaster/shared';

const dispatch = (over: Partial<Dispatch> = {}): Dispatch => ({
  id: '01JABCDEFGHJKMNPQRSTVWABCD', title: 'p4 trust', repo: 'meet-taskmaster', repoDir: '/w/meet-taskmaster', cwd: null, worktree: null, branch: 'feat/x', extraRepos: [],
  brief: '-fix it', route: 'claude', model: 'haiku', effort: 'low', permissionMode: 'acceptEdits', useWorktree: true,
  status: 'queued', runs: [], queue: [], fellBack: false, error: null, notified: [], createdAt: 0, updatedAt: 0, ...over,
} as Dispatch);

const row = (over: Partial<AgentsEntry> = {}): AgentsEntry => ({
  id: '1ee98f2a', sessionId: 'sess-1', name: 'p4-trust', cwd: '/w/meet-taskmaster/.claude/worktrees/wb-x', pid: null, startedAt: 0,
  kind: 'background', state: 'working', status: 'busy', waitingFor: null, ...over,
});

const STARTED = 'Starting background service…\nbackgrounded · 1ee98f2a · p4-trust\nhelp line\n';
const WOKE = 'note: woke session 1ee98f2a with its saved options (--name, --model).\nbackgrounded · 1ee98f2a · p4-trust\n';
const COPY = 'note: session 1ee98f2a is already running in the background, so this started a copy as a49b0a37. `claude attach 1ee98f2a` opens the original.\nbackgrounded · a49b0a37\n';

type Call = { args: string[]; cwd: string; timeoutMs: number };
function fakes(outputs: Array<{ stdout?: string; stderr?: string; code?: number }>) {
  const log: string[] = [];
  const calls: Call[] = [];
  let i = 0;
  const exec: Exec = async (_file, args, opts) => {
    calls.push({ args, cwd: opts.cwd, timeoutMs: opts.timeoutMs });
    log.push(`exec ${args.join(' ')}`);
    const o = outputs[Math.min(i++, outputs.length - 1)] ?? {};
    return { stdout: o.stdout ?? '', stderr: o.stderr ?? '', code: o.code ?? 0 };
  };
  let t = 0;
  const sleep = async (ms: number) => { log.push(`sleep ${ms}`); t += ms; };
  const now = () => t;
  return { exec, sleep, now, log, calls };
}

describe('args and parsers', () => {
  const extras = [
    { repo: 'Backend/a', repoDir: '/w/Backend/a', worktree: '/w/Backend/a/.claude/worktrees/feat-x', branch: 'feat/x' },
    { repo: 'Backend/b', repoDir: '/w/Backend/b', worktree: '/w/Backend/b/.claude/worktrees/feat-x', branch: 'feat/x' },
  ];
  it('builds the full start args with no -w', () => {
    expect(claudeStartArgs(dispatch())).toEqual([
      '--bg', '--name', 'p4 trust', '--permission-mode', 'acceptEdits', '--model', 'haiku', '--effort', 'low', '--', '-fix it',
    ]);
  });
  it('adds one --add-dir per extra worktree, in order, before --', () => {
    expect(claudeStartArgs(dispatch({ model: null, effort: null, brief: 'do it', extraRepos: extras }))).toEqual([
      '--bg', '--name', 'p4 trust', '--permission-mode', 'acceptEdits',
      '--add-dir', '/w/Backend/a/.claude/worktrees/feat-x', '--add-dir', '/w/Backend/b/.claude/worktrees/feat-x', '--', 'do it',
    ]);
  });
  it('with the worktree off, --add-dir is each extra repo dir', () => {
    const off = extras.map((e) => ({ ...e, worktree: null }));
    expect(claudeStartArgs(dispatch({ model: null, effort: null, brief: 'do it', useWorktree: false, extraRepos: off }))).toEqual([
      '--bg', '--name', 'p4 trust', '--permission-mode', 'acceptEdits', '--add-dir', '/w/Backend/a', '--add-dir', '/w/Backend/b', '--', 'do it',
    ]);
  });
  it('a blank title starts without --name, so Claude Code names the session', () => {
    expect(claudeStartArgs(dispatch({ title: null, model: null, effort: null, brief: 'do it' }))).toEqual([
      '--bg', '--permission-mode', 'acceptEdits', '--', 'do it',
    ]);
  });
  it('empty brief starts claude with no prompt', () => {
    expect(claudeStartArgs(dispatch({ model: null, effort: null, brief: '' }))).toEqual([
      '--bg', '--name', 'p4 trust', '--permission-mode', 'acceptEdits',
    ]);
  });
  it('resume args are exactly five items', () => {
    expect(claudeResumeArgs('sess-1', '-y')).toEqual(['--bg', '--resume', 'sess-1', '--', '-y']);
  });
  it('parses ids from real stdouts', () => {
    expect(parseBgId(STARTED)).toBe('1ee98f2a');
    expect(parseBgId(WOKE)).toBe('1ee98f2a');
    expect(parseBgId('nothing here')).toBeNull();
    expect(parseCopy(COPY)).toBe('a49b0a37');
    expect(parseCopy(WOKE)).toBeNull();
  });
});

describe('ClaudeRunner.start', () => {
  it('polls agents until the session shows', async () => {
    const f = fakes([{ stdout: STARTED }]);
    let polls = 0;
    const r = new ClaudeRunner({
      exec: f.exec, sleep: f.sleep, now: f.now, alive: () => false, settleMs: 5000,
      agents: async () => (++polls < 3 ? [] : [row()]),
    });
    const wt = '/w/meet-taskmaster/.claude/worktrees/feat-x';
    const out = await r.start(dispatch({ worktree: wt, cwd: wt }));
    expect(polls).toBe(3);
    expect(out).toEqual({ agentsId: '1ee98f2a', sessionId: 'sess-1' });
    expect(f.calls[0]).toMatchObject({ cwd: wt, timeoutMs: 30000 });
    expect(f.calls[0]!.args.at(-1)).toBe('-fix it');
  });
  it('returns a null sessionId when agents never lists it', async () => {
    const f = fakes([{ stdout: STARTED }]);
    const r = new ClaudeRunner({ exec: f.exec, sleep: f.sleep, now: f.now, alive: () => false, settleMs: 0, agents: async () => [] });
    expect((await r.start(dispatch({ useWorktree: false }))).sessionId).toBeNull();
  });
  it('gives up after 10 s of the fake clock', async () => {
    const f = fakes([{ stdout: STARTED }]);
    let polls = 0;
    const r = new ClaudeRunner({ exec: f.exec, sleep: f.sleep, now: f.now, alive: () => false, settleMs: 0, agents: async () => { polls++; return []; } });
    expect((await r.start(dispatch())).sessionId).toBeNull();
    expect(polls).toBe(11);
    expect(f.now()).toBe(10_000);
  });
  it('fails with the trust line', async () => {
    const f = fakes([{ stderr: 'Workspace not trusted. Run `claude` in /x once and accept the trust prompt, then retry.', code: 1 }]);
    const r = new ClaudeRunner({ exec: f.exec, sleep: f.sleep, now: f.now, alive: () => false, settleMs: 0, agents: async () => [] });
    await expect(r.start(dispatch())).rejects.toThrow('Workspace not trusted');
  });
  it('rejects with stderr on a non-zero exit', async () => {
    const f = fakes([{ stderr: 'boom', code: 2 }]);
    const r = new ClaudeRunner({ exec: f.exec, sleep: f.sleep, now: f.now, alive: () => false, settleMs: 0, agents: async () => [] });
    await expect(r.start(dispatch())).rejects.toThrow('boom');
  });
});

describe('ClaudeRunner.reply', () => {
  const target = { agentsId: '1ee98f2a', sessionId: 'sess-1', cwd: '/w/wt' };
  const done = row({ pid: 4242, state: 'done' });
  const runner = (f: ReturnType<typeof fakes>, agents: () => Promise<AgentsEntry[]>, settleMs = 0) => new ClaudeRunner({ exec: f.exec, sleep: f.sleep, now: f.now, alive: () => false, settleMs, agents });

  it('settles, then resumes a finished session with the text', async () => {
    const f = fakes([{ stdout: WOKE }]);
    expect(await runner(f, async () => [done], 5000).reply(target, 'hi')).toEqual({ agentsId: '1ee98f2a', resumedAt: 5000 });
    expect(f.log).toEqual(['sleep 5000', 'exec --bg --resume sess-1 -- hi']);
    expect(f.calls[0]).toMatchObject({ cwd: '/w/wt', timeoutMs: 30000 });
  });

  it('refuses a live row instead of stopping it, by session id or by agents id', async () => {
    const f = fakes([{}]);
    await expect(runner(f, async () => [row({ pid: null })]).reply(target, 'hi')).rejects.toThrow('still running');
    await expect(runner(f, async () => [row({ sessionId: 'sess-2', pid: null })]).reply(target, 'hi')).rejects.toThrow('still running');
    expect(f.log).toEqual([]);
  });

  it('refuses an idle row: state done with a live pid', async () => {
    const f = fakes([{}]);
    const idle = row({ pid: 77, state: 'done' });
    const r = new ClaudeRunner({ exec: f.exec, sleep: f.sleep, now: f.now, alive: (pid) => pid === 77, settleMs: 0, agents: async () => [idle] });
    await expect(r.reply(target, 'hi')).rejects.toThrow('still running');
    expect(f.log).toEqual([]);
  });

  it('stops a copy and fails without retry', async () => {
    const f = fakes([{ stdout: COPY }, {}]);
    await expect(runner(f, async () => [done]).reply(target, 'hi')).rejects.toThrow('reply made a copy');
    expect(f.log).toEqual(['sleep 0', 'exec --bg --resume sess-1 -- hi', 'exec stop a49b0a37']);
  });

  it('still reports the copy when stopping it fails', async () => {
    const f = fakes([{ stdout: COPY }, { stderr: 'no such agent', code: 1 }]);
    await expect(runner(f, async () => [done]).reply(target, 'hi')).rejects.toThrow('reply made a copy; could not stop copy a49b0a37: no such agent');
  });

  it('rejects with stderr on a non-zero resume', async () => {
    const f = fakes([{ stderr: 'nope', code: 1 }]);
    await expect(runner(f, async () => []).reply(target, 'hi')).rejects.toThrow('nope');
  });
});

describe('ClaudeRunner.stop', () => {
  it('runs claude stop', async () => {
    const f = fakes([{}]);
    const r = new ClaudeRunner({ exec: f.exec, sleep: f.sleep, now: f.now, alive: () => false, settleMs: 0, agents: async () => [] });
    await r.stop('1ee98f2a');
    expect(f.log).toEqual(['exec stop 1ee98f2a']);
  });
});

describe('ClaudeRunner.resume', () => {
  const up = row({ sessionId: 'sess-1', pid: 77 });
  const runner = (f: ReturnType<typeof fakes>, agents: () => Promise<AgentsEntry[]>) => new ClaudeRunner({ exec: f.exec, sleep: f.sleep, now: f.now, alive: (pid) => pid === 77, settleMs: 0, agents });

  it('resumes with no other flags in the cwd', async () => {
    const f = fakes([{ stdout: WOKE }]);
    let n = 0;
    const r = runner(f, async () => (n++ === 0 ? [] : [up]));
    expect(claudePlainResumeArgs('sess-1')).toEqual(['--bg', '--resume', 'sess-1']);
    expect(await r.resume('sess-1', '/w/x')).toEqual({ agentsId: '1ee98f2a', sessionId: 'sess-1' });
    expect(f.calls).toEqual([{ args: ['--bg', '--resume', 'sess-1'], cwd: '/w/x', timeoutMs: 30000 }]);
  });

  it('polls agents until the session is listed alive', async () => {
    const f = fakes([{ stdout: WOKE }]);
    let n = 0;
    const r = runner(f, async () => (++n <= 3 ? [] : [up]));
    await r.resume('sess-1', '/w/x');
    expect(n).toBe(4);
    expect(f.log).toEqual(['exec --bg --resume sess-1', 'sleep 1000', 'sleep 1000']);
  });

  it('refuses a session agents lists as running and spawns nothing', async () => {
    const f = fakes([{ stdout: WOKE }]);
    await expect(runner(f, async () => [up]).resume('sess-1', '/w/x')).rejects.toThrow('still running');
    expect(f.calls).toEqual([]);
  });

  it('refuses when a row under the same agents id is live, whatever its session id', async () => {
    const f = fakes([{ stdout: WOKE }]);
    const cleared = row({ id: 'ab12cd34', sessionId: 'sess-new', pid: null });
    await expect(runner(f, async () => [cleared]).resume('sess-1', '/w/x', 'ab12cd34')).rejects.toThrow('still running');
    expect(f.calls).toEqual([]);
  });

  it('counts a live-state row with no pid as running', async () => {
    const f = fakes([{ stdout: WOKE }]);
    await expect(runner(f, async () => [row({ sessionId: 'sess-1', pid: null })]).resume('sess-1', '/w/x')).rejects.toThrow('still running');
  });

  it('takes the agents id from the row it waited for, not from the session id', async () => {
    const f = fakes([{ stdout: 'nothing useful' }]);
    let n = 0;
    const r = runner(f, async () => (n++ === 0 ? [] : [row({ id: 'ffff0000', sessionId: 'sess-1', pid: 77 })]));
    expect(await r.resume('sess-1', '/w/x')).toEqual({ agentsId: 'ffff0000', sessionId: 'sess-1' });
  });

  it('refuses an idle row: state done with a live pid', async () => {
    const f = fakes([{ stdout: WOKE }]);
    await expect(runner(f, async () => [row({ sessionId: 'sess-1', pid: 77, state: 'done' })]).resume('sess-1', '/w/x')).rejects.toThrow('still running');
    expect(f.calls).toEqual([]);
  });

  it('the wait loop accepts a done row with a live pid at once', async () => {
    const f = fakes([{ stdout: WOKE }]);
    let n = 0;
    const r = runner(f, async () => (n++ === 0 ? [] : [row({ sessionId: 'sess-1', pid: 77, state: 'done' })]));
    await r.resume('sess-1', '/w/x');
    expect(f.log).toEqual(['exec --bg --resume sess-1']);
  });

  it('does not refuse a completed row whose process is gone', async () => {
    const f = fakes([{ stdout: WOKE }]);
    let n = 0;
    const r = runner(f, async () => (n++ === 0 ? [row({ sessionId: 'sess-1', pid: 5, state: 'done' })] : [up]));
    await r.resume('sess-1', '/w/x');
    expect(f.calls).toHaveLength(1);
  });

  it('stops a copy and fails', async () => {
    const f = fakes([{ stdout: COPY }, {}]);
    await expect(runner(f, async () => []).resume('sess-1', '/w/x')).rejects.toThrow('resume made a copy');
    expect(f.log).toEqual(['exec --bg --resume sess-1', 'exec stop a49b0a37']);
  });

  it('knows the other wording of a copy', async () => {
    const f = fakes([{ stdout: 'note: started a copy of that conversation as a49b0a37. To continue a session under its own id, pass its full session id.\nbackgrounded · a49b0a37\n' }, {}]);
    await expect(runner(f, async () => []).resume('sess-1', '/w/x')).rejects.toThrow('resume made a copy');
    expect(f.log).toEqual(['exec --bg --resume sess-1', 'exec stop a49b0a37']);
  });

  it('a blocked row with no pid is a worker claude retired: it resumes', async () => {
    const f = fakes([{ stdout: WOKE }]);
    let n = 0;
    const gone = row({ sessionId: 'sess-1', pid: null, state: 'blocked', status: null });
    await runner(f, async () => (n++ === 0 ? [gone] : [up])).resume('sess-1', '/w/x', '1ee98f2a');
    expect(f.log[0]).toBe('exec --bg --resume sess-1');
  });
});
