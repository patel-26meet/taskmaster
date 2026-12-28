import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutopilotAnswer, AutopilotRun, DecisionRequest, Dispatch, TicketEvent, TurnFacts } from '@taskmaster/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBrief, fixText, NUDGE, releaseText, reviewBrief, sendBackText } from '../../src/autopilot/brief';
import { Autopilot } from '../../src/autopilot/engine';
import { AutopilotStore } from '../../src/autopilot/store';

const KEY = 'AS-657';
const MIN = 60_000;
const SPEC_TEXT = '# Spec\n## Success Criteria\n- a\n- b\n';
const DONE = 'Code Review in Progress';

interface Rig {
  ap: Autopilot; store: AutopilotStore; dir: string;
  dispatcher: { start: ReturnType<typeof vi.fn>; reply: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
  links: ReturnType<typeof vi.fn>;
  rows: { event: string; payload: Record<string, unknown> }[]; notify: ReturnType<typeof vi.fn>;
  s: { t: number; jira: string; jiraThrows: boolean; replyFailed: string | null; pending: DecisionRequest[]; heads: Record<string, string>; events: TicketEvent[]; turns: Map<string, Partial<TurnFacts>>; sess: Map<string, Record<string, unknown>> };
  dispatches: Map<string, Dispatch>;
  tick: () => Promise<void>; advance: (ms: number) => void;
  gate: (kind: string, sessionId: string, text?: string) => void; shipped: () => void; idle: (id: string) => void;
  begin: (hold?: boolean) => Promise<AutopilotRun>; toReviewing: () => Promise<AutopilotRun>; toYourCall: () => Promise<AutopilotRun>;
  run: () => AutopilotRun; reload: () => Rig['ap'];
}

function rig(dir = mkdtempSync(join(tmpdir(), 'ap-engine-'))): Rig {
  const s: Rig['s'] = {
    t: 10_000_000, jira: 'Analysed', jiraThrows: false, replyFailed: null, pending: [], heads: { '/wt': 'h1' },
    events: [{ at: 1, kind: 'spec', value: 'docs/spec.md', sessionId: 'plan', cwd: '/wt' }], turns: new Map(), sess: new Map(),
  };
  const dispatches = new Map<string, Dispatch>();
  let n = 0;
  const dispatcher = {
    start: vi.fn(async (input: { title: string }) => {
      const id = `d${String(n++)}`;
      const d = { id, title: input.title, status: 'running', runs: [{ sessionId: `s-${id}` }], queue: [], error: null, worktree: '/wt', extraRepos: [] } as unknown as Dispatch;
      dispatches.set(id, d);
      return d;
    }),
    reply: vi.fn(async (id: string) => ({ dispatch: dispatches.get(id)!, failed: s.replyFailed })),
    stop: vi.fn(async (id: string) => { dispatches.get(id)!.status = 'stopped'; return dispatches.get(id)!; }),
  };
  const links = vi.fn(() => ({ dispatches: [], sessions: [], events: s.events, lastRepos: ['Backend/api', 'Frontend/app'], branch: 'feat/x' }));
  const rows: Rig['rows'] = [];
  const notify = vi.fn();
  const now = () => s.t;
  const exec = async (_f: string, args: string[]) => {
    if (args.includes('show')) return { stdout: SPEC_TEXT, stderr: '', code: 0 };
    if (args.includes('rev-parse')) return { stdout: `${s.heads[args[1]!] ?? 'x'}\n`, stderr: '', code: 0 };
    return { stdout: '', stderr: 'no', code: 1 };
  };
  const build = (store: AutopilotStore): Autopilot => new Autopilot({
    store, dispatcher: dispatcher as never, dispatches: { get: (id) => dispatches.get(id) },
    sessions: {
      get: (id) => ({ sessionId: id, waitingFor: null, updatedAt: s.t, ...s.sess.get(id) }) as never,
      inboxView: (id) => ({ turn: (s.turns.get(id) ?? null) as TurnFacts | null }),
    },
    decisions: { pending: () => s.pending }, events: (_k, since) => s.events.filter((e) => e.at >= since),
    checks: {
      detail: async () => { if (s.jiraThrows) throw new Error('jira down'); return { key: KEY, type: 'Story', summary: 'Do the thing', status: s.jira, assignee: 'Meet', mine: true, epic: null, subtasks: [], description: '', descriptionDoc: null, parent: null, url: 'u' }; },
      links,
      dispatches: { get: () => undefined }, sessions: { get: () => undefined }, bases: { get: () => 'main' }, exec, workspaceRoot: '/ws',
    },
    ledger: { append: (r) => { rows.push({ event: r.event, payload: r.payload as Record<string, unknown> }); return {} as never; } },
    exec, config: { autopilot: { holdBeforePush: false } }, cli: '/cli.js', lastAssistant: () => 'last words', notify, now,
  });
  const store = new AutopilotStore({ dir, now });
  const ap = build(store);
  const r: Rig = {
    ap, store, dir, dispatcher, links, rows, notify, s, dispatches,
    tick: async () => { r.ap.tick(); await r.ap.settled(); },
    advance: (ms) => { s.t += ms; },
    gate: (kind, sessionId, text = '') => { s.t += 1000; s.events.push({ at: s.t, kind: 'gate', value: kind, sessionId, cwd: '/wt', text }); },
    shipped: () => {
      s.events.push({ at: s.t, kind: 'pr', value: 'http://pr', sessionId: 's-d0', cwd: '/wt' }, { at: s.t, kind: 'evidence', value: 'http://ev', sessionId: 's-d0', cwd: '/wt' }, { at: s.t, kind: 'status', value: DONE, sessionId: 's-d0', cwd: '/wt' });
    },
    idle: (id) => { dispatches.get(id)!.status = 'idle'; },
    begin: async (hold = false) => {
      const res = await r.ap.start(KEY, hold);
      if (!('run' in res)) throw new Error('start refused');
      return res.run;
    },
    toReviewing: async () => {
      await r.begin();
      r.idle('d0'); r.shipped(); r.gate('findings', 's-d0', '- f1\n- f2\n'); s.jira = DONE;
      await r.tick();
      return r.run();
    },
    toYourCall: async () => {
      await r.toReviewing();
      r.idle('d1'); r.gate('criteria', 's-d1', '- met: a\n- not met: b\n');
      await r.tick();
      return r.run();
    },
    run: () => r.ap.view(KEY).run!,
    reload: () => { r.ap = build(new AutopilotStore({ dir, now })); return r.ap; },
  };
  return r;
}

let r: Rig;
beforeEach(() => { r = rig(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('start', () => {
  it('runs the checks, starts one claude dispatch on the ticket branch and saves the run in building', async () => {
    const run = await r.begin(true);

    expect(r.dispatcher.start).toHaveBeenCalledTimes(1);
    expect(r.dispatcher.start.mock.calls[0]![0]).toMatchObject({
      title: `${KEY} Do the thing`, repo: 'Backend/api', extraRepos: ['Frontend/app'], route: 'claude', branch: 'feat/x', reuseBranch: true, ticket: KEY,
      brief: buildBrief({ key: KEY, specPath: 'docs/spec.md', hold: true, cli: '/cli.js' }),
    });
    expect(run).toMatchObject({ key: KEY, summary: 'Do the thing', hold: true, released: false, stage: 'building', buildDispatchId: 'd0', reviewDispatchId: null, specPath: 'docs/spec.md', branch: 'feat/x', repos: ['Backend/api', 'Frontend/app'], card: null, endedAt: null });
    expect(r.rows.map((x) => x.event)).toContain('autopilot.started');
  });

  it('returns the failed checks and starts nothing when a check fails', async () => {
    r.s.jira = 'Done';
    const res = await r.ap.start(KEY, false);

    expect('checks' in res && res.checks.filter((c) => !c.ok).map((c) => c.name)).toEqual(['jira']);
    expect(r.dispatcher.start).not.toHaveBeenCalled();
    expect(r.rows.map((x) => x.event)).toContain('autopilot.precheckFailed');
    expect(r.ap.view(KEY).run).toBeNull();
  });

  it('makes one dispatch for two concurrent starts and refuses the second', async () => {
    const [a, b] = await Promise.allSettled([r.ap.start(KEY, false), r.ap.start(KEY, false)]);

    expect(a.status).toBe('fulfilled');
    expect(b).toMatchObject({ status: 'rejected' });
    expect(String((b as PromiseRejectedResult).reason)).toContain('already on autopilot');
    expect(r.dispatcher.start).toHaveBeenCalledTimes(1);
  });

  it('refuses a key whose run is not off, and allows it again once the run is off', async () => {
    await r.begin();
    await expect(r.ap.start(KEY, false)).rejects.toThrow('already on autopilot');
    r.store.save({ ...r.run(), stage: 'off' });
    await expect(r.ap.start(KEY, false)).resolves.toHaveProperty('run');
  });
});

describe('view', () => {
  it('gives the build brief from the newest spec event, the default hold, and the run', async () => {
    r.s.events.push({ at: 5, kind: 'spec', value: 'docs/new.md', sessionId: 'plan', cwd: '/wt' });
    const v = r.ap.view(KEY);
    expect(v).toEqual({ run: null, holdDefault: false, brief: buildBrief({ key: KEY, specPath: 'docs/new.md', hold: false, cli: '/cli.js' }) });
    expect(r.ap.view(KEY, true).brief).toContain('Push: held');
  });
});

describe('tick: any working stage', () => {
  it('failed dispatch in building raises Needs you with the error', async () => {
    await r.begin();
    Object.assign(r.dispatches.get('d0')!, { status: 'failed', error: 'untrusted repo' });
    await r.tick();

    expect(r.run()).toMatchObject({ stage: 'needsYou', resumeStage: 'building', card: { kind: 'needsYou', reason: 'dispatch failed', text: 'untrusted repo', dispatchId: 'd0' } });
    expect(r.notify).toHaveBeenCalledTimes(1);
  });

  it('a stopped review dispatch goes to Your call without criteria', async () => {
    await r.toReviewing();
    r.dispatches.get('d1')!.status = 'stopped';
    await r.tick();

    expect(r.run()).toMatchObject({ stage: 'yourCall', card: { kind: 'yourCall', criteria: null, reason: 'criteria check did not finish', findings: ['f1', 'f2'], dispatchId: 'd0' } });
  });

  it('waiting on a permission with no pending decision raises Needs you after 10 minutes, not before', async () => {
    await r.begin();
    r.dispatches.get('d0')!.status = 'waiting';
    r.s.sess.set('s-d0', { waitingFor: 'permission' });
    await r.tick();
    r.advance(9 * MIN);
    await r.tick();
    expect(r.run().stage).toBe('building');
    r.advance(MIN);
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', card: { reason: 'waiting in the terminal', text: null } });
  });

  it('waiting with a decision card still pending raises nothing', async () => {
    await r.begin();
    r.dispatches.get('d0')!.status = 'waiting';
    r.s.sess.set('s-d0', { waitingFor: 'question' });
    r.s.pending = [{ sessionId: 's-d0' } as DecisionRequest];
    await r.tick();
    r.advance(30 * MIN);
    r.s.sess.set('s-d0', { waitingFor: 'question', updatedAt: r.s.t });
    await r.tick();
    expect(r.run().stage).toBe('building');
  });

  it('running with no activity for 30 minutes raises Needs you and stops nothing', async () => {
    await r.begin();
    r.s.sess.set('s-d0', { updatedAt: r.s.t - 31 * MIN });
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', card: { reason: 'no activity for 30 minutes' } });
  });

  it('a stalled review goes to Your call without criteria', async () => {
    await r.toReviewing();
    r.s.sess.set('s-d1', { updatedAt: r.s.t - 31 * MIN });
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'yourCall', card: { criteria: null } });
  });
});

describe('tick: building', () => {
  it('a blocked gate row raises Needs you with its text', async () => {
    await r.begin();
    r.idle('d0');
    r.gate('blocked', 's-d0', 'no credentials');
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', resumeStage: 'building', card: { reason: 'blocked', text: 'no credentials' } });
  });

  it('with the hold on, a ship row holds the run with the ship text', async () => {
    await r.begin(true);
    r.idle('d0');
    r.gate('ship', 's-d0', 'ready to push');
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'held', card: { kind: 'held', text: 'ready to push', dispatchId: 'd0' } });
  });

  it('a ship row when the turn pushed raises Needs you', async () => {
    await r.begin(true);
    r.idle('d0');
    r.s.turns.set('s-d0', { pushed: true });
    r.gate('ship', 's-d0', 'x');
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', card: { reason: 'held, but the turn pushed' } });
  });

  it('a findings row with PR, evidence and the Jira status starts the review, recording the heads', async () => {
    await r.begin();
    r.idle('d0'); r.shipped(); r.gate('findings', 's-d0', '- f1\n'); r.s.jira = DONE;
    await r.tick();

    expect(r.run()).toMatchObject({ stage: 'reviewing', reviewDispatchId: 'd1', reviewHeads: { '/wt': 'h1' }, card: null });
    expect(r.dispatcher.start.mock.calls[1]![0]).toMatchObject({
      repo: 'Backend/api', extraRepos: ['Frontend/app'], route: 'claude', branch: 'feat/x', reuseBranch: true, ticket: KEY,
      brief: reviewBrief({ key: KEY, specPath: 'docs/spec.md', cli: '/cli.js' }),
    });
  });

  it('a findings row without the PR rows falls through to the nudge path and starts no review', async () => {
    await r.begin();
    r.idle('d0'); r.gate('findings', 's-d0', '');
    await r.tick();
    expect(r.dispatcher.start).toHaveBeenCalledTimes(1);
    expect(r.run().stage).toBe('building');
  });

  it('a findings row while Jira says another status raises Needs you; a Jira throw waits for the next tick', async () => {
    await r.begin();
    r.idle('d0'); r.shipped(); r.gate('findings', 's-d0', ''); r.s.jira = 'In Development';
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', card: { reason: 'Jira says In Development' } });

    const other = rig();
    await other.begin();
    other.idle('d0'); other.shipped(); other.gate('findings', 's-d0', ''); other.s.jiraThrows = true;
    await other.tick();
    expect(other.run().stage).toBe('building');
    other.s.jiraThrows = false; other.s.jira = DONE;
    await other.tick();
    expect(other.run().stage).toBe('reviewing');
  });

  it('sends no nudge for an idle under 60 seconds, one nudge after, and Needs you when it stopped again', async () => {
    await r.begin();
    r.idle('d0');
    await r.tick();
    r.advance(59_000);
    await r.tick();
    expect(r.dispatcher.reply).not.toHaveBeenCalled();

    r.advance(2000);
    await r.tick();
    expect(r.dispatcher.reply).toHaveBeenCalledTimes(1);
    expect(r.dispatcher.reply).toHaveBeenCalledWith('d0', NUDGE, { source: 'autopilot' });

    r.advance(10_000);
    await r.tick();
    expect(r.dispatcher.reply).toHaveBeenCalledTimes(1);
    expect(r.run().stage).toBe('building');

    r.advance(MIN);
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', card: { reason: 'stopped before a gate', text: 'last words' } });
  });

  it('a busy blip resets the idle clock', async () => {
    await r.begin();
    r.idle('d0');
    await r.tick();
    r.dispatches.get('d0')!.status = 'running';
    r.advance(50_000);
    await r.tick();
    r.idle('d0');
    r.advance(50_000);
    await r.tick();
    expect(r.dispatcher.reply).not.toHaveBeenCalled();
  });

  it('a queued unsent reply keeps the turn open', async () => {
    await r.begin();
    r.dispatches.get('d0')!.status = 'idle';
    r.dispatches.get('d0')!.queue = [{ id: 'q', at: 1, text: 'x', engine: 'claude', source: 'reply', sentAt: null }];
    await r.tick();
    r.advance(2 * MIN);
    await r.tick();
    expect(r.dispatcher.reply).not.toHaveBeenCalled();
  });
});

describe('review focus', () => {
  it('ignores a gate row from another session and one older than the stage', async () => {
    await r.begin();
    r.idle('d0');
    r.s.events.push({ at: r.s.t - 5000, kind: 'gate', value: 'blocked', sessionId: 's-d0', cwd: '/wt', text: 'old' });
    r.gate('blocked', 'planning-session', 'other');
    await r.tick();
    expect(r.run().stage).toBe('building');
    expect(r.run().card).toBeNull();
  });

  it('a store reloaded from disk mid-building starts nothing again and does not nudge twice', async () => {
    await r.begin();
    r.idle('d0');
    await r.tick();
    r.advance(2 * MIN);
    await r.tick();
    expect(r.dispatcher.reply).toHaveBeenCalledTimes(1);

    r.reload();
    r.advance(10_000);
    r.ap.tick();
    await r.ap.settled();

    expect(r.dispatcher.start).toHaveBeenCalledTimes(1);
    expect(r.dispatcher.reply).toHaveBeenCalledTimes(1);
    expect(r.ap.view(KEY).run).toMatchObject({ stage: 'building', buildDispatchId: 'd0' });
  });

  it('a failed reply leaves the card open and says why', async () => {
    await r.begin(true);
    r.idle('d0'); r.gate('ship', 's-d0', 'x');
    await r.tick();
    r.s.replyFailed = 'terminal gone';

    await expect(r.ap.answer(KEY, { action: 'release' })).rejects.toThrow('terminal gone');

    expect(r.run()).toMatchObject({ stage: 'held', released: false });
    expect(r.run().card).not.toBeNull();
  });

  it('tick never throws or rejects when a step fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await r.begin();
    r.dispatcher.reply.mockRejectedValue(new Error('boom'));
    r.idle('d0');
    await r.tick();
    r.advance(2 * MIN);
    expect(() => r.ap.tick()).not.toThrow();
    await expect(r.ap.settled()).resolves.toBeUndefined();
    expect(err).toHaveBeenCalled();
  });

  it('a tick skips a key whose step is still running', async () => {
    await r.begin();
    r.idle('d0');
    let release = () => {};
    r.dispatcher.reply.mockImplementation(() => new Promise((res) => { release = () => res({ dispatch: r.dispatches.get('d0'), failed: null }); }));
    await r.tick();
    r.advance(2 * MIN);
    r.ap.tick();
    await Promise.resolve();
    r.ap.tick();
    release();
    await r.ap.settled();
    expect(r.dispatcher.reply).toHaveBeenCalledTimes(1);
  });
});

describe('tick: reviewing', () => {
  it('a criteria row with one line per spec criterion goes to Your call with both lists', async () => {
    const run = await r.toYourCall();
    expect(run).toMatchObject({
      stage: 'yourCall',
      card: { kind: 'yourCall', dispatchId: 'd0', reason: null, criteria: [{ met: true, text: 'a' }, { met: false, text: 'b' }], findings: ['f1', 'f2'], findingsText: '- f1\n- f2\n' },
    });
    expect(r.notify).toHaveBeenCalledTimes(1);
  });

  it('adds a reason when a worktree HEAD moved during the review', async () => {
    await r.toReviewing();
    r.idle('d1'); r.s.heads['/wt'] = 'h2'; r.gate('criteria', 's-d1', '- met: a\n- met: b\n');
    await r.tick();
    expect(r.run().card).toMatchObject({ reason: 'the review session committed or pushed' });
  });

  it('adds the reason when the last review turn pushed', async () => {
    await r.toReviewing();
    r.idle('d1'); r.s.turns.set('s-d1', { pushed: true }); r.gate('criteria', 's-d1', '- met: a\n- met: b\n');
    await r.tick();
    expect(r.run().card).toMatchObject({ reason: 'the review session committed or pushed' });
  });

  it('a criteria row with the wrong number of lines is not accepted; one nudge, then Your call without criteria', async () => {
    await r.toReviewing();
    r.idle('d1'); r.gate('criteria', 's-d1', '- met: a\n');
    await r.tick();
    expect(r.run().stage).toBe('reviewing');
    r.advance(2 * MIN);
    await r.tick();
    expect(r.dispatcher.reply).toHaveBeenCalledWith('d1', NUDGE, { source: 'autopilot' });
    r.advance(2 * MIN);
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'yourCall', card: { criteria: null, reason: 'criteria check did not finish' } });
  });

  it('a blocked row from the review goes to Your call without criteria', async () => {
    await r.toReviewing();
    r.idle('d1'); r.gate('blocked', 's-d1', 'cannot run');
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'yourCall', card: { criteria: null } });
  });

  it('a gate row of the build session does not count for the review', async () => {
    await r.toReviewing();
    r.idle('d1'); r.gate('criteria', 's-d0', '- met: a\n- met: b\n');
    await r.tick();
    expect(r.run().stage).toBe('reviewing');
  });
});

describe('tick: fixing, needsYou, quiet stages', () => {
  it('fixing finishes with the last message once the turn is over past the grace', async () => {
    await r.toYourCall();
    await r.ap.answer(KEY, { action: 'fix', picked: ['f1'] });
    r.idle('d0');
    await r.tick();
    expect(r.run().stage).toBe('fixing');
    r.advance(61_000);
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'finished', card: { kind: 'finished', text: 'last words' } });
  });

  it('fixing with a blocked row raises Needs you', async () => {
    await r.toYourCall();
    await r.ap.answer(KEY, { action: 'fix', picked: ['f1'] });
    r.idle('d0'); r.gate('blocked', 's-d0', 'stuck'); r.advance(61_000);
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', resumeStage: 'fixing', card: { text: 'stuck' } });
  });

  it('Needs you moves on when a valid gate row arrives, raising no new card for the old reason', async () => {
    await r.begin(true);
    r.s.sess.set('s-d0', { updatedAt: r.s.t - 31 * MIN });
    await r.tick();
    expect(r.run().stage).toBe('needsYou');
    r.s.sess.set('s-d0', {});
    r.idle('d0');
    await r.tick();
    expect(r.run().stage).toBe('needsYou');
    expect(r.notify).toHaveBeenCalledTimes(1);

    r.gate('ship', 's-d0', 'done');
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'held', resumeStage: null, card: { kind: 'held' } });
  });

  it('held, yourCall, finished and off do nothing on a tick', async () => {
    await r.toYourCall();
    const before = r.run();
    r.advance(5 * 60 * MIN);
    await r.tick();
    expect(r.run()).toEqual(before);
  });
});

async function held(rr: Rig): Promise<void> {
  await rr.begin(true);
  rr.idle('d0'); rr.gate('ship', 's-d0', 'ready');
  await rr.tick();
}
async function needsYou(rr: Rig): Promise<void> {
  await rr.begin();
  rr.idle('d0'); rr.gate('blocked', 's-d0', 'stuck');
  await rr.tick();
}
async function finished(rr: Rig): Promise<void> {
  await rr.toYourCall();
  await rr.ap.answer(KEY, { action: 'fix', picked: ['f2'] });
  rr.idle('d0'); rr.advance(61_000);
  await rr.tick();
}

describe('answer', () => {
  it('held + release replies the release text, sets released and goes back to building', async () => {
    await held(r);
    const run = await r.ap.answer(KEY, { action: 'release' });
    expect(r.dispatcher.reply).toHaveBeenCalledWith('d0', releaseText(KEY), { source: 'autopilot' });
    expect(run).toMatchObject({ stage: 'building', released: true, card: null, nudgedAt: null, idleSince: null });
    expect(r.rows.map((x) => x.event)).toContain('autopilot.answer');
  });

  it('after a release a new ship row no longer holds the run', async () => {
    await held(r);
    await r.ap.answer(KEY, { action: 'release' });
    r.gate('ship', 's-d0', 'again');
    await r.tick();
    expect(r.run().stage).toBe('building');
  });

  it('held + sendBack replies the note; an empty or over-long note throws', async () => {
    await held(r);
    await expect(r.ap.answer(KEY, { action: 'sendBack', note: '' })).rejects.toThrow();
    await expect(r.ap.answer(KEY, { action: 'sendBack', note: 'x'.repeat(20_001) })).rejects.toThrow();
    const run = await r.ap.answer(KEY, { action: 'sendBack', note: 'more tests' });
    expect(r.dispatcher.reply).toHaveBeenCalledWith('d0', sendBackText(KEY, 'more tests'), { source: 'autopilot' });
    expect(run).toMatchObject({ stage: 'building', released: false });
  });

  it('held + takeOver ends the run with endedAt', async () => {
    await held(r);
    expect(await r.ap.answer(KEY, { action: 'takeOver' })).toMatchObject({ stage: 'off', card: null, endedAt: r.s.t });
    expect(r.dispatcher.reply).not.toHaveBeenCalled();
  });

  it('yourCall + fix replies the picked items and goes to fixing; a pick that is not on the card throws', async () => {
    await r.toYourCall();
    await expect(r.ap.answer(KEY, { action: 'fix', picked: [] })).rejects.toThrow();
    await expect(r.ap.answer(KEY, { action: 'fix', picked: ['zzz'] })).rejects.toThrow();
    const run = await r.ap.answer(KEY, { action: 'fix', picked: ['f1', 'b'] });
    expect(r.dispatcher.reply).toHaveBeenCalledWith('d0', fixText(KEY, ['f1', 'b']), { source: 'autopilot' });
    expect(run).toMatchObject({ stage: 'fixing', card: null });
  });

  it('a met criterion cannot be picked', async () => {
    await r.toYourCall();
    await expect(r.ap.answer(KEY, { action: 'fix', picked: ['a'] })).rejects.toThrow();
  });

  it('yourCall + fixNone ends the run', async () => {
    await r.toYourCall();
    expect((await r.ap.answer(KEY, { action: 'fixNone' })).stage).toBe('off');
  });

  it('yourCall + rerunCriteria starts a new review dispatch and goes to reviewing', async () => {
    await r.toYourCall();
    const run = await r.ap.answer(KEY, { action: 'rerunCriteria' });
    expect(r.dispatcher.start).toHaveBeenCalledTimes(3);
    expect(run).toMatchObject({ stage: 'reviewing', reviewDispatchId: 'd2', card: null, reviewHeads: { '/wt': 'h1' } });
  });

  it('needsYou + reply sends Meet\'s text to the card dispatch and resumes the stage', async () => {
    await needsYou(r);
    const run = await r.ap.answer(KEY, { action: 'reply', text: 'use the other token' });
    expect(r.dispatcher.reply).toHaveBeenCalledWith('d0', 'use the other token', { source: 'autopilot' });
    expect(run).toMatchObject({ stage: 'building', resumeStage: null, card: null, nudgedAt: null, idleSince: null });
  });

  it('needsYou in reviewing replies to the review dispatch', async () => {
    await r.toReviewing();
    r.dispatches.get('d1')!.status = 'waiting';
    r.s.sess.set('s-d1', { waitingFor: 'permission' });
    await r.tick();
    r.advance(11 * MIN);
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', resumeStage: 'reviewing' });
    const run = await r.ap.answer(KEY, { action: 'reply', text: 'go' });
    expect(r.dispatcher.reply).toHaveBeenCalledWith('d1', 'go', { source: 'autopilot' });
    expect(run.stage).toBe('reviewing');
  });

  it('needsYou + reply with empty text throws; takeOff ends the run', async () => {
    await needsYou(r);
    await expect(r.ap.answer(KEY, { action: 'reply', text: '' })).rejects.toThrow();
    expect((await r.ap.answer(KEY, { action: 'takeOff' })).stage).toBe('off');
  });

  it('finished + dismiss ends the run', async () => {
    await finished(r);
    expect(r.run().stage).toBe('finished');
    expect((await r.ap.answer(KEY, { action: 'dismiss' })).stage).toBe('off');
  });

  it('an action that does not fit the card throws and changes nothing', async () => {
    await held(r);
    const bad: AutopilotAnswer[] = [{ action: 'fixNone' }, { action: 'takeOff' }, { action: 'dismiss' }, { action: 'rerunCriteria' }, { action: 'reply', text: 'x' }];
    for (const a of bad) await expect(r.ap.answer(KEY, a)).rejects.toThrow();
    expect(r.run().stage).toBe('held');
    await expect(r.ap.answer('AS-1', { action: 'release' })).rejects.toThrow();
  });

  it('cards lists the runs that hold a card', async () => {
    await r.toYourCall();
    expect(r.ap.cards().map((x) => x.key)).toEqual([KEY]);
    await r.ap.answer(KEY, { action: 'fixNone' });
    expect(r.ap.cards()).toEqual([]);
  });

  it('logs every stage change', async () => {
    await held(r);
    const stage = r.rows.filter((x) => x.event === 'autopilot.stage').at(-1)!;
    expect(stage.payload).toMatchObject({ key: KEY, from: 'building', to: 'held' });
  });
});

describe('review fixes', () => {
  const asking = (id: string, waitingFor: string | null): void => { r.dispatches.get(id)!.status = 'waiting'; r.s.sess.set(`s-${id}`, { waitingFor }); };

  it('a waiting dispatch whose session asked in prose counts as over and advances on a findings row', async () => {
    await r.begin();
    asking('d0', 'reply'); r.shipped(); r.gate('findings', 's-d0', '- f1\n'); r.s.jira = DONE;
    await r.tick();
    expect(r.run().stage).toBe('reviewing');
  });

  it('a waiting/reply dispatch with no gate row is nudged after the grace; a permission wait is not over', async () => {
    await r.begin();
    asking('d0', 'reply');
    await r.tick();
    r.advance(2 * MIN);
    await r.tick();
    expect(r.dispatcher.reply).toHaveBeenCalledWith('d0', NUDGE, { source: 'autopilot' });

    const other = rig();
    await other.begin();
    other.dispatches.get('d0')!.status = 'waiting'; other.s.sess.set('s-d0', { waitingFor: 'permission' }); other.s.pending = [{ sessionId: 's-d0' } as DecisionRequest];
    await other.tick();
    other.advance(2 * MIN);
    await other.tick();
    expect(other.dispatcher.reply).not.toHaveBeenCalled();
  });

  it('fixing reaches finished from a waiting/reply dispatch', async () => {
    await r.toYourCall();
    await r.ap.answer(KEY, { action: 'fix', picked: ['f1'] });
    asking('d0', null); r.advance(61_000);
    await r.tick();
    expect(r.run().stage).toBe('finished');
  });

  it('an idle dispatch whose turn has no end proof is not over', async () => {
    await r.begin();
    r.idle('d0');
    r.dispatches.get('d0')!.runs = [{ sessionId: 's-d0', turnAt: 5 }] as never;
    r.shipped(); r.gate('findings', 's-d0', ''); r.s.jira = DONE;
    await r.tick();
    r.advance(2 * MIN);
    await r.tick();
    expect(r.run().stage).toBe('building');
    expect(r.dispatcher.start).toHaveBeenCalledTimes(1);
    expect(r.dispatcher.reply).not.toHaveBeenCalled();
  });

  it('a tick never calls checks.links, and view of a live run does not either', async () => {
    await r.toYourCall();
    r.links.mockClear();
    await r.tick();
    expect(r.ap.view(KEY).brief).toBe(r.run().brief);
    expect(r.links).not.toHaveBeenCalled();
  });

  it('a yourCall fix or rerun stops a review dispatch that is still working first', async () => {
    await r.toYourCall();
    r.dispatches.get('d1')!.status = 'running';
    await r.ap.answer(KEY, { action: 'fix', picked: ['f1'] });
    expect(r.dispatcher.stop).toHaveBeenCalledWith('d1');
    expect(r.dispatcher.stop.mock.invocationCallOrder[0]!).toBeLessThan(r.dispatcher.reply.mock.invocationCallOrder.at(-1)!);

    const other = rig();
    await other.toYourCall();
    other.dispatches.get('d1')!.status = 'waiting';
    await other.ap.answer(KEY, { action: 'rerunCriteria' });
    expect(other.dispatcher.stop).toHaveBeenCalledWith('d1');
    expect(other.dispatcher.stop.mock.invocationCallOrder[0]!).toBeLessThan(other.dispatcher.start.mock.invocationCallOrder.at(-1)!);
  });

  it('does not stop a review dispatch that is already idle', async () => {
    await r.toYourCall();
    await r.ap.answer(KEY, { action: 'fix', picked: ['f1'] });
    expect(r.dispatcher.stop).not.toHaveBeenCalled();
  });

  it('a blocked row older than a ship row does not hold the run in Needs you', async () => {
    await r.begin(true);
    r.idle('d0'); r.gate('blocked', 's-d0', 'stuck');
    await r.tick();
    expect(r.run().stage).toBe('needsYou');
    r.gate('ship', 's-d0', 'done');
    await r.tick();
    expect(r.run().stage).toBe('held');
  });

  it('a blocked row older than a findings row does not count while fixing', async () => {
    await r.toYourCall();
    await r.ap.answer(KEY, { action: 'fix', picked: ['f1'] });
    r.idle('d0'); r.gate('blocked', 's-d0', 'stuck'); r.gate('findings', 's-d0', ''); r.advance(61_000);
    await r.tick();
    expect(r.run().stage).toBe('finished');
  });

  it('a findings row without the PR rows says so in the Needs you after the nudge', async () => {
    await r.begin();
    r.idle('d0'); r.gate('findings', 's-d0', '');
    await r.tick();
    r.advance(2 * MIN);
    await r.tick();
    r.advance(2 * MIN);
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', card: { reason: 'findings gate without the PR, evidence or status rows' } });
  });

  it('with the hold on and not released, a findings row raises Needs you', async () => {
    await r.begin(true);
    r.idle('d0'); r.gate('findings', 's-d0', '');
    await r.tick();
    expect(r.run()).toMatchObject({ stage: 'needsYou', card: { reason: 'held, but the session went past the hold' } });
  });
});
