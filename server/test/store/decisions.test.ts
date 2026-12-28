import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LedgerRow, WaitResult } from '@taskmaster/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bus } from '../../src/bus';
import { DecisionStore } from '../../src/store/decisions';
import { Ledger } from '../../src/store/ledger';
import type { SessionStore } from '../../src/store/sessions';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-decisions-');

beforeEach(() => {
  vi.useFakeTimers();
  interruptedAt = 0;
  vi.setSystemTime(new Date(Date.UTC(2026, 9, 30, 9, 0, 0)));
});
afterEach(() => {
  vi.useRealTimers();
});

let interruptedAt = 0;
const sessions = Object.assign(new EventEmitter(), {
  get: (id: string) => (id === 's1' ? { repo: 'Backend/x', name: 'demo' } : undefined),
  inboxView: () => ({ interruptedAt }),
}) as unknown as SessionStore;

function rig(holdSeconds = 120, dir = tempDir()) {
  const ledger = new Ledger(join(dir, 'ledger'));
  const routesFile = join(dir, 'inbox', 'routes.json');
  const heldFile = join(dir, 'inbox', 'held.json');
  const store = new DecisionStore({ ledger, bus: new Bus(), sessions, routesFile, holdSeconds, heldFile });
  const answered = (): LedgerRow[] => ledger.query({ event: 'decision.answered' });
  return { dir, ledger, routesFile, heldFile, store, answered };
}

const perm = (extra: Record<string, unknown> = {}) => ({ kind: 'permission' as const, payload: { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, ...extra } });
const ALLOW = { kind: 'permission', behavior: 'allow' } as const;

describe('DecisionStore', () => {
  it('ask then wait resolves with the answer, and builds the request from the payload', async () => {
    const { store } = rig();
    const { id, routed, expiresAt } = store.ask(perm({ tool_use_id: 't1', agent_id: 'a1', agent_type: 'Explore' }));
    expect(routed).toBe(true);
    expect(expiresAt).toBe(Date.now() + 120_000);
    expect(store.pending()[0]).toMatchObject({ id, kind: 'permission', sessionId: 's1', repo: 'Backend/x', sessionName: 'demo', agentId: 'a1', agentType: 'Explore', toolName: 'Bash', toolUseId: 't1', input: { command: 'ls' } });
    const waiting = store.wait(id, 25_000);
    expect(store.answer(id, ALLOW)).toBe('ok');
    await expect(waiting).resolves.toEqual({ status: 'answered', answer: ALLOW });
    expect(store.pending()).toEqual([]);
  });

  it('gives null repo, name and ids when unknown', () => {
    const { store } = rig();
    store.ask({ kind: 'permission', payload: { session_id: 'zz', tool_name: 'Bash' } });
    expect(store.pending()[0]).toMatchObject({ repo: null, sessionName: null, agentId: null, toolUseId: null });
  });

  it('keeps the other pending id of a session when one is answered', () => {
    const { store } = rig();
    const a = store.ask(perm());
    const b = store.ask(perm());
    store.answer(a.id, ALLOW);
    expect(store.pending().map((d) => d.id)).toEqual([b.id]);
  });

  it('holds for the full hold time, eight hours here, then answers gone', async () => {
    const { store, answered } = rig(8 * 3600);
    const { id, expiresAt } = store.ask(perm());
    expect(expiresAt).toBe(Date.now() + 8 * 3_600_000);
    for (let waited = 0; waited < 8 * 3_600_000 - 2000; waited += 2000) {
      void store.wait(id, 25_000);
      vi.advanceTimersByTime(2000);
    }
    expect(store.pending()).toHaveLength(1);
    for (let waited = 0; waited < 2000; waited += 2000) {
      void store.wait(id, 25_000);
      vi.advanceTimersByTime(2000);
    }
    expect(store.answer(id, ALLOW)).toBe('gone');
    await expect(store.wait(id, 1000)).resolves.toEqual({ status: 'gone', by: 'timeout' });
    expect(answered()).toHaveLength(1);
  });

  it('a terminal event with the tool_use_id makes it gone by terminal', async () => {
    const { store, answered } = rig();
    const { id } = store.ask({ kind: 'question', payload: { session_id: 's1', tool_name: 'AskUserQuestion', tool_use_id: 't9', tool_input: {} } });
    const waiting = store.wait(id, 25_000);
    store.observe('hook.PostToolUse', { session_id: 's1', tool_name: 'AskUserQuestion', tool_use_id: 't9' });
    await expect(waiting).resolves.toEqual({ status: 'gone', by: 'terminal' });
    expect(store.answer(id, { kind: 'question', answers: {} })).toBe('gone');
    expect(answered()).toHaveLength(1);
    expect(answered()[0]?.payload).toMatchObject({ id, answer: null, by: 'terminal' });
  });

  it('matches a decision with no tool_use_id by session, agent and tool, oldest first', () => {
    const { store } = rig();
    const a = store.ask(perm());
    const b = store.ask(perm());
    const sub = store.ask(perm({ agent_id: 'a1' }));
    const tool = { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } };
    store.observe('hook.PostToolUse', { ...tool, tool_use_id: 'x' });
    expect(store.pending().map((d) => d.id)).toEqual([b.id, sub.id]);
    store.observe('hook.PermissionDenied', { ...tool, agent_id: 'a1' });
    expect(store.pending().map((d) => d.id)).toEqual([b.id]);
    store.observe('hook.PostToolUseFailure', { session_id: 's1', tool_name: 'Edit', tool_input: { command: 'ls' } });
    expect(store.pending().map((d) => d.id)).toEqual([b.id]);
    expect(a.id).not.toBe(b.id);
  });

  it('a sibling call of the same tool with another input stays pending', () => {
    const { store } = rig();
    const ls = store.ask(perm({ tool_input: { command: 'ls' } }));
    const rm = store.ask(perm({ tool_input: { command: 'rm x' } }));
    store.answer(ls.id, ALLOW);
    store.observe('hook.PostToolUse', { session_id: 's1', tool_name: 'Bash', tool_use_id: 'x', tool_input: { command: 'ls' } });
    expect(store.pending().map((d) => d.id)).toEqual([rm.id]);
  });

  it('Stop clears the main agent only, SubagentStop one agent, SessionEnd the whole session', () => {
    const { store, answered } = rig();
    const main = store.ask(perm());
    const sub = store.ask(perm({ agent_id: 'a1' }));
    const sub2 = store.ask(perm({ agent_id: 'a2' }));
    const other = store.ask({ kind: 'permission', payload: { session_id: 's2', tool_name: 'Bash' } });
    store.observe('hook.Stop', { session_id: 's1' });
    expect(store.pending().map((d) => d.id)).toEqual([sub.id, sub2.id, other.id]);
    store.observe('hook.SubagentStop', { session_id: 's1', agent_id: 'a1' });
    expect(store.pending().map((d) => d.id)).toEqual([sub2.id, other.id]);
    store.observe('hook.SessionEnd', { session_id: 's1' });
    expect(store.pending().map((d) => d.id)).toEqual([other.id]);
    store.observe('hook.SessionEnd', { session_id: 's2' });
    expect(store.pending()).toEqual([]);
    expect(answered()).toHaveLength(4);
    expect(main.id).not.toBe(sub.id);
  });

  it('a new prompt settles the main agent\'s pending decisions by terminal, not a subagent\'s', async () => {
    const { store, answered } = rig();
    const main = store.ask(perm());
    const sub = store.ask(perm({ agent_id: 'a1' }));
    const other = store.ask({ kind: 'permission', payload: { session_id: 's2', tool_name: 'Bash' } });
    const waiting = store.wait(main.id, 25_000);
    store.observe('hook.UserPromptSubmit', { session_id: 's1' });
    await expect(waiting).resolves.toEqual({ status: 'gone', by: 'terminal' });
    expect(store.answer(main.id, ALLOW)).toBe('gone');
    expect(store.pending().map((d) => d.id)).toEqual([sub.id, other.id]);
    expect(answered()[0]?.payload).toMatchObject({ id: main.id, by: 'terminal' });
  });

  it('a transcript interrupt after askedAt settles the main agent\'s decisions by terminal', () => {
    const { store } = rig();
    const main = store.ask(perm());
    const sub = store.ask(perm({ agent_id: 'a1' }));
    interruptedAt = Date.now() + 1;
    sessions.emit('session', { sessionId: 's1' } as never);
    expect(store.pending().map((d) => d.id)).toEqual([sub.id]);
    expect(store.answer(main.id, ALLOW)).toBe('gone');
  });

  it('an interrupt from before askedAt leaves the decision alone', () => {
    const { store } = rig();
    interruptedAt = Date.now() - 5000;
    const main = store.ask(perm());
    sessions.emit('session', { sessionId: 's1' } as never);
    expect(store.pending().map((d) => d.id)).toEqual([main.id]);
  });

  it('a decision nobody has waited on for 3 s is gone by terminal; a poll keeps it', async () => {
    const { store } = rig();
    const lost = store.ask(perm());
    const kept = store.ask(perm());
    vi.advanceTimersByTime(2900);
    void store.wait(kept.id, 25_000);
    vi.advanceTimersByTime(1000);
    expect(store.pending().map((d) => d.id)).toEqual([kept.id]);
    await expect(store.wait(lost.id, 1000)).resolves.toEqual({ status: 'gone', by: 'terminal' });
    vi.advanceTimersByTime(24_000);
    expect(store.pending().map((d) => d.id)).toEqual([kept.id]);
    vi.advanceTimersByTime(3500);
    expect(store.pending()).toEqual([]);
  });

  it('switching a session off releases its pending decisions', async () => {
    const { store, answered } = rig();
    const a = store.ask(perm());
    const other = store.ask({ kind: 'permission', payload: { session_id: 's2', tool_name: 'Bash' } });
    store.setRouted('s1', false);
    await expect(store.wait(a.id, 1000)).resolves.toEqual({ status: 'gone', by: 'released' });
    expect(store.pending().map((d) => d.id)).toEqual([other.id]);
    expect(answered()).toHaveLength(1);
  });

  it('release makes it gone by released', async () => {
    const { store, answered } = rig();
    const { id } = store.ask(perm());
    expect(store.release(id)).toBe('ok');
    expect(store.release(id)).toBe('gone');
    await expect(store.wait(id, 1000)).resolves.toEqual({ status: 'gone', by: 'released' });
    expect(answered()).toHaveLength(1);
  });

  it('answer with another kind is a mismatch and leaves it pending', () => {
    const { store } = rig();
    const { id } = store.ask(perm());
    expect(store.answer(id, { kind: 'plan', approve: true })).toBe('mismatch');
    expect(store.pending()).toHaveLength(1);
    expect(store.answer('nope', ALLOW)).toBe('gone');
  });

  it('wait resolves pending after the timeout, capped at 25 s, and all waiters resolve', async () => {
    const { store } = rig();
    const { id } = store.ask(perm());
    let result: WaitResult | null = null;
    void store.wait(id, 60_000).then((r) => { result = r; });
    const second = store.wait(id, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(second).resolves.toEqual({ status: 'pending' });
    await vi.advanceTimersByTimeAsync(23_999);
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ status: 'pending' });
    const a = store.wait(id, 25_000);
    const b = store.wait(id, 25_000);
    store.answer(id, ALLOW);
    await expect(Promise.all([a, b])).resolves.toEqual([{ status: 'answered', answer: ALLOW }, { status: 'answered', answer: ALLOW }]);
  });

  it('writes one asked row and one answered row per id', () => {
    const { store, ledger, answered } = rig();
    const { id } = store.ask(perm());
    store.answer(id, ALLOW);
    store.answer(id, ALLOW);
    store.release(id);
    store.observe('hook.Stop', { session_id: 's1' });
    expect(ledger.query({ event: 'decision.asked' })).toHaveLength(1);
    expect(answered()).toHaveLength(1);
    expect(answered()[0]?.payload).toMatchObject({ id, answer: ALLOW, by: 'inbox', waitedMs: 0 });
  });

  it('a session that is not routed is ledgered with routed false and not kept pending', () => {
    const { store, ledger } = rig();
    store.setRouted('s1', false);
    const { routed } = store.ask(perm());
    expect(routed).toBe(false);
    expect(store.pending()).toEqual([]);
    expect(ledger.query({ event: 'decision.asked' })[0]?.payload).toMatchObject({ routed: false });
  });

  it('routes: every session is routed when the file is missing or corrupt, and setRouted persists', () => {
    const { store, routesFile, ledger } = rig();
    expect(store.routed('s1')).toBe(true);
    mkdirSync(join(routesFile, '..'), { recursive: true });
    writeFileSync(routesFile, '{not json');
    const make = () => new DecisionStore({ ledger, bus: new Bus(), sessions, routesFile, holdSeconds: 120 });
    expect(make().routed('s1')).toBe(true);
    const writer = make();
    writer.setRouted('s1', false);
    expect(JSON.parse(readFileSync(routesFile, 'utf8'))).toEqual({ s1: false });
    expect(make().routed('s1')).toBe(false);
    expect(make().routed('s2')).toBe(true);
  });

  it('emits changed with the pending list on every change', () => {
    const { store } = rig();
    const seen: number[] = [];
    store.on('changed', (pending) => seen.push(pending.length));
    const { id } = store.ask(perm());
    store.answer(id, ALLOW);
    expect(seen).toEqual([1, 0]);
  });
});

// A server that starts again: the saved file in a directory of its own, so the first store's timers cannot touch it.
function reborn(first: ReturnType<typeof rig>, holdSeconds: number) {
  const dir = tempDir();
  mkdirSync(join(dir, 'inbox'), { recursive: true });
  writeFileSync(join(dir, 'inbox', 'held.json'), readFileSync(first.heldFile));
  return rig(holdSeconds, dir);
}

describe('DecisionStore held decisions', () => {
  const question = (extra: Record<string, unknown> = {}) => ({ kind: 'question' as const, payload: { session_id: 's1', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?' }] }, ...extra } });

  it('saves the open decisions and a new store loads them with the same id and expiry', async () => {
    const first = rig(3600);
    const { id, expiresAt } = first.store.ask(perm());
    first.store.ask(perm());
    expect(JSON.parse(readFileSync(first.heldFile, 'utf8')).decisions).toHaveLength(2);
    const second = reborn(first, 3600);
    expect(second.store.pending().map((d) => [d.id, d.expiresAt])).toContainEqual([id, expiresAt]);
    const waiting = second.store.wait(id, 25_000);
    expect(second.store.answer(id, ALLOW)).toBe('ok');
    await expect(waiting).resolves.toEqual({ status: 'answered', answer: ALLOW });
    expect(JSON.parse(readFileSync(second.heldFile, 'utf8')).decisions).toHaveLength(1);
  });

  it('a loaded decision waits 150 s for its hook to come back, then is gone by terminal', () => {
    const first = rig(3600);
    const lost = first.store.ask(perm());
    const kept = first.store.ask(perm());
    const second = reborn(first, 3600);
    second.store.started();
    vi.advanceTimersByTime(100_000);
    expect(second.store.pending()).toHaveLength(2);
    for (let waited = 0; waited < 51_000; waited += 1000) {
      void second.store.wait(kept.id, 25_000);
      vi.advanceTimersByTime(1000);
    }
    expect(second.store.pending().map((d) => d.id)).toEqual([kept.id]);
    expect(second.answered().map((row) => [row.payload.id, row.payload.by])).toEqual([[lost.id, 'terminal']]);
  });

  it('a saved decision past its expiry is settled by timeout at load, and a corrupt file loads nothing', () => {
    const first = rig(60);
    const { id } = first.store.ask(perm());
    vi.setSystemTime(Date.now() + 61_000);
    const second = reborn(first, 60);
    expect(second.store.pending()).toEqual([]);
    expect(second.answered().map((row) => [row.payload.id, row.payload.by])).toEqual([[id, 'timeout']]);
    writeFileSync(second.heldFile, '{nope');
    expect(rig(60, second.dir).store.pending()).toEqual([]);
  });

  it('a wait or an orphan check after the expiry settles by timeout, whatever the timers did', async () => {
    const { store, answered } = rig(60);
    const { id } = store.ask(perm());
    void store.wait(id, 25_000);
    vi.setSystemTime(Date.now() + 61_000);
    await expect(store.wait(id, 1000)).resolves.toEqual({ status: 'gone', by: 'timeout' });
    expect(answered()[0]?.payload.by).toBe('timeout');
  });

  it('an orphan check that runs long after it was set (the Mac slept) gives the hook one more round', () => {
    const { store } = rig(3600);
    const { id } = store.ask(perm());
    vi.setSystemTime(Date.now() + 1_200_000);
    vi.advanceTimersByTime(3000);
    expect(store.pending()).toHaveLength(1);
    void store.wait(id, 25_000);
    vi.advanceTimersByTime(20_000);
    expect(store.pending()).toHaveLength(1);
  });

  it('after that one more round a hook that never came back is gone by terminal', () => {
    const { store, answered } = rig(3600);
    store.ask(perm());
    vi.setSystemTime(Date.now() + 1_200_000);
    vi.advanceTimersByTime(3000);
    expect(store.pending()).toHaveLength(1);
    vi.advanceTimersByTime(3000);
    expect(store.pending()).toEqual([]);
    expect(answered()[0]?.payload.by).toBe('terminal');
  });

  it('a loaded decision is not timed as orphaned before the server says it has started', () => {
    const first = rig(3600);
    first.store.ask(perm());
    const second = reborn(first, 3600);
    vi.advanceTimersByTime(400_000);
    expect(second.store.pending()).toHaveLength(1);
    second.store.started();
    vi.advanceTimersByTime(151_000);
    expect(second.store.pending()).toEqual([]);
  });

  it('close hands every waiter pending and keeps the cards on disk, whatever the timers do afterwards', async () => {
    const { store, heldFile, answered } = rig(3600);
    const a = store.ask(perm());
    const b = store.ask(perm());
    const waiting = store.wait(a.id, 25_000);
    store.close();
    await expect(waiting).resolves.toEqual({ status: 'pending' });
    vi.advanceTimersByTime(60_000);
    expect(store.answer(b.id, ALLOW)).toBe('gone');
    expect(answered()).toEqual([]);
    expect(JSON.parse(readFileSync(heldFile, 'utf8')).decisions.map((d: { id: string }) => d.id)).toEqual([a.id, b.id]);
  });

  it('a question answered in the terminal is matched by its questions, though the event adds answers and an id', () => {
    const { store, answered } = rig();
    store.ask(question());
    store.observe('PostToolUse', { session_id: 's1', tool_name: 'AskUserQuestion', tool_use_id: 't9', tool_input: { questions: [{ question: 'Other?' }], answers: {} } });
    expect(store.pending()).toHaveLength(1);
    store.observe('PostToolUse', { session_id: 's1', tool_name: 'AskUserQuestion', tool_use_id: 't9', tool_input: { questions: [{ question: 'Which?' }], answers: { 'Which?': 'a' } } });
    expect(store.pending()).toEqual([]);
    expect(answered()[0]?.payload.by).toBe('terminal');
  });
});
