import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DecisionRequest, GlossaryProposal, SessionSummary, TurnFacts } from '@taskmaster/shared';
import { describe, expect, it } from 'vitest';
import { Bus } from '../../src/bus';
import { Inbox } from '../../src/store/inbox';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-inbox-');
const T0 = Date.UTC(2026, 9, 30, 9, 0, 0);

function summary(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, pid: 1, alive: true, agentsId: null, name: 'demo', title: null, cwd: '/nowhere/x', repo: 'Backend/x', kind: 'interactive',
    state: 'idle', staleAged: false, startedAt: T0, updatedAt: T0 + 5000, activity: '', model: 'claude-opus-5', effort: null,
    tokens: { context: 0, windowSize: null, windowSource: 'default' }, subagents: [], pendingDecision: false, waitingFor: null, askLine: null, ticket: null,
    lastApiError: null, transcriptPath: null, transcriptBytes: 0, endedAt: null, endReason: null, job: null, ...over,
  };
}

const turn = (over: Partial<TurnFacts> = {}): TurnFacts => ({
  startedAt: T0 + 1000, endedAt: null, toolCalls: 3, filesEdited: ['/a'], commits: [], pushed: false, failedCommand: null, lastMessage: 'All done.', lastText: null, ...over,
});

class FakeSessions extends EventEmitter {
  sessions = new Map<string, { summary: SessionSummary; turn: TurnFacts | null; stoppedAt: number | null }>();
  set(summaryValue: SessionSummary, turnValue: TurnFacts | null, stoppedAt: number | null): void {
    this.sessions.set(summaryValue.sessionId, { summary: summaryValue, turn: turnValue, stoppedAt });
    this.emit('session', summaryValue);
  }
  list() { return [...this.sessions.values()].map((entry) => entry.summary); }
  get(id: string) { return this.sessions.get(id)?.summary; }
  closing = new Map<string, number>();
  inboxView(id: string) { const entry = this.sessions.get(id); return entry === undefined ? undefined : { turn: entry.turn, stoppedAt: entry.stoppedAt, closingAt: this.closing.get(id) ?? 0 }; }
}

const stopRow = (ledger: Ledger, sessionId: string, at: number, agentId: string | null = null) =>
  ledger.append({ event: 'hook.Stop', at, sessionId, repo: null, agentId, agentType: null, cliVersion: null, payload: {} });

const decision = (id: string, kind: DecisionRequest['kind'] = 'permission'): DecisionRequest => ({
  id, kind, sessionId: 's1', agentId: null, agentType: null, repo: 'Backend/x', sessionName: 'demo', toolName: 'Bash', toolUseId: null, input: {}, askedAt: T0 + 9000, expiresAt: T0 + 99_000,
});
const proposal = (file: string): GlossaryProposal => ({
  file, slug: 'club', term: 'club', status: 'proposed', proposedAt: T0 + 2000, evidence: null,
  proposedBy: { sessionId: 's1', repo: 'Backend/x', agentType: null, model: 'm' },
}) as unknown as GlossaryProposal;

function rig(seenFile?: string) {
  const dir = tempDir();
  const sessions = new FakeSessions();
  const decisions = Object.assign(new EventEmitter(), { items: [] as DecisionRequest[], pending() { return this.items; } });
  const glossary = Object.assign(new EventEmitter(), { items: [] as GlossaryProposal[], proposals() { return this.items; } });
  const bus = new Bus();
  const ledger = new Ledger(join(dir, 'ledger'));
  const file = seenFile ?? join(dir, 'inbox', 'seen.json');
  const dispatched = new Map<string, string>();
  const make = () => new Inbox({ sessions: sessions as never, decisions: decisions as never, glossary: glossary as never, seenFile: file, bus, ledger, now: () => T0 + 60_000, dispatchOf: (id) => dispatched.get(id) ?? null });
  const emitted: unknown[] = [];
  bus.on('inbox', (items) => emitted.push(items.length));
  return { dir, file, sessions, decisions, glossary, bus, ledger, make, emitted, dispatched, inbox: make() };
}

describe('Inbox finished items', () => {
  it('makes one for a main session whose turn ended, with name, model, repo and the turn', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('s1'), turn(), T0 + 5000);
    expect(inbox.list()).toMatchObject([{
      id: 'fin:s1', kind: 'finished', at: T0 + 5000, sessionId: 's1', name: 'demo', model: 'claude-opus-5', repo: 'Backend/x', outcome: 'done',
      turn: { endedAt: T0 + 5000, filesEdited: ['/a'] },
    }]);
  });

  it('makes none while the turn runs, without tool calls, or when the message asks', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('a'), turn(), null);
    sessions.set(summary('b'), turn({ toolCalls: 0 }), T0 + 5000);
    sessions.set(summary('d'), turn(), T0);   // the Stop is of an earlier turn
    expect(inbox.list()).toEqual([]);
  });

  it('judges failures and badly', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('a'), turn({ failedCommand: 'npm test' }), T0 + 5000);
    sessions.set(summary('b'), turn(), T0 + 6000);
    sessions.set(summary('b', { state: 'done', endedAt: T0 + 6000, endReason: 'process gone', alive: false }), turn(), null);
    const byId = Object.fromEntries(inbox.list().map((item) => [item.id, item.outcome]));
    expect(byId).toEqual({ 'fin:a': 'failures', 'fin:b': 'badly' });
  });

  it('has no finished card for a done session whose end time is not known, so a moving updatedAt cannot re-key it', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('s1', { state: 'done', endedAt: null, updatedAt: T0 + 8000, endReason: 'exit', alive: false }), turn(), null);
    expect(inbox.list()).toEqual([]);
  });

  it('counts a done background session as ended without a Stop', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('bg', { kind: 'background', state: 'done', endedAt: T0 + 7000, endReason: 'completed' }), turn(), null);
    expect(inbox.list()[0]).toMatchObject({ id: 'fin:bg', at: T0 + 7000 });
  });

  it('is replaced when a new prompt starts a new turn', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('s1'), turn(), T0 + 5000);
    expect(inbox.list()).toHaveLength(1);
    sessions.set(summary('s1', { state: 'working' }), turn({ startedAt: T0 + 8000, filesEdited: ['/new'] }), T0 + 5000);
    expect(inbox.list()).toEqual([]);
    sessions.set(summary('s1'), turn({ startedAt: T0 + 8000, filesEdited: ['/new'] }), T0 + 9000);
    expect(inbox.list()).toMatchObject([{ id: 'fin:s1', turn: { filesEdited: ['/new'], endedAt: T0 + 9000 } }]);
  });
});

describe('Inbox one card per session', () => {
  it('gives only ask: for a finished turn whose message asks, with or without waiting for a reply', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('a'), turn({ lastMessage: 'Done. Let me know if you want me to push.' }), T0 + 5000);
    sessions.set(summary('b'), turn({ lastMessage: 'Should I go on?' }), T0 + 5000);
    sessions.set(summary('c', { state: 'waiting', waitingFor: 'reply', askLine: 'Which?' }), turn(), T0 + 5000);
    expect(inbox.list().map((item) => [item.id, item.ask])).toEqual([
      ['ask:a', 'Done. Let me know if you want me to push.'], ['ask:b', 'Should I go on?'], ['ask:c', 'Which?'],
    ]);
  });

  it('keeps fin: for a message that does not ask', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('a'), turn(), T0 + 5000);
    expect(inbox.list().map((item) => item.id)).toEqual(['fin:a']);
  });

  it('sends a fin: card with turn.lastText null', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('a'), { ...turn(), lastText: 'full text' }, T0 + 5000);
    expect(inbox.list()[0]?.turn?.lastText).toBeNull();
  });
});

describe('Inbox stops after a restart', () => {
  it('lists the finished card from the ledger Stop row when the live state has none', () => {
    const r = rig();
    stopRow(r.ledger, 's1', T0 + 5000);
    stopRow(r.ledger, 's1', T0 + 500, null);
    stopRow(r.ledger, 's2', T0 + 6000, 'agent-1');
    r.sessions.set(summary('s1'), turn(), null);
    r.sessions.set(summary('s2'), turn(), null);
    const restarted = r.make();
    expect(restarted.list().map((item) => [item.id, item.at])).toEqual([['fin:s1', T0 + 5000]]);
  });

  it('ignores a ledger Stop older than the turn', () => {
    const r = rig();
    stopRow(r.ledger, 's1', T0 + 500);
    r.sessions.set(summary('s1'), turn(), null);
    expect(r.make().list()).toEqual([]);
  });
});

describe('Inbox outcome', () => {
  it('is not badly for a turn a Stop ended, even when the session is gone later', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('s1', { state: 'done', endedAt: T0 + 9000, endReason: 'process gone', alive: false }), turn(), T0 + 5000);
    expect(inbox.list()[0]).toMatchObject({ id: 'fin:s1', outcome: 'done', at: T0 + 5000 });
  });
});

describe('Inbox other items', () => {
  it('makes an asks item from a session that waits for a reply', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('s1', { state: 'waiting', waitingFor: 'reply', askLine: 'Which one?' }), turn({ lastMessage: 'Which one?' }), T0 + 5000);
    expect(inbox.list()).toMatchObject([{ id: 'ask:s1', kind: 'asks', ask: 'Which one?', at: T0 + 5000 }]);
  });

  it('joins decisions and proposals, newest first', () => {
    const { sessions, decisions, glossary, inbox } = rig();
    sessions.set(summary('s1'), turn(), T0 + 5000);
    decisions.items = [decision('d1'), decision('d2', 'plan')];
    glossary.items = [proposal('p.json')];
    expect(inbox.list().map((item) => [item.id, item.kind])).toEqual([
      ['d1', 'permission'], ['d2', 'plan'], ['fin:s1', 'finished'], ['prop:p.json', 'proposal'],
    ]);
    expect(inbox.list()[0]).toMatchObject({ decision: { id: 'd1' }, model: 'claude-opus-5', name: 'demo' });
    expect(inbox.list()[3]).toMatchObject({ proposal: { file: 'p.json' }, sessionId: 's1' });
  });
});

describe('Inbox seen state', () => {
  it('hides a seen finished item, survives a restart, and ledgers it', () => {
    const r = rig();
    r.sessions.set(summary('s1'), turn(), T0 + 5000);
    expect(r.inbox.markSeen('fin:s1')).toBe(true);
    expect(r.inbox.list()).toEqual([]);
    expect(r.inbox.markSeen('nope')).toBe(false);
    expect(JSON.parse(readFileSync(r.file, 'utf8'))).toEqual({ 'fin:s1': T0 + 60_000 });
    expect(r.ledger.query({ event: 'inbox.seen' })).toMatchObject([{ sessionId: 's1', payload: { id: 'fin:s1' } }]);
    expect(r.make().list()).toEqual([]);
  });

  it('shows the next turn\'s card again after one was seen', () => {
    const r = rig();
    r.sessions.set(summary('s1'), turn(), T0 + 5000);
    r.inbox.markSeen('fin:s1');
    r.sessions.set(summary('s1'), turn({ startedAt: T0 + 70_000 }), T0 + 80_000);
    expect(r.inbox.list()).toHaveLength(1);
  });

  it('starts empty from a missing or corrupt seen file', () => {
    const r = rig();
    writeFileSync(join(r.dir, 'bad.json'), '{not json');
    r.sessions.set(summary('s1'), turn(), T0 + 5000);
    expect(rig(join(r.dir, 'bad.json')).inbox.list()).toEqual([]);   // another rig: no sessions
    const again = new Inbox({ sessions: r.sessions as never, decisions: r.decisions as never, glossary: r.glossary as never, seenFile: join(r.dir, 'bad.json'), bus: r.bus, ledger: r.ledger });
    expect(again.list()).toHaveLength(1);
  });
});

describe('Inbox changes', () => {
  it('emits on the bus only when the list changed', () => {
    const r = rig();
    r.sessions.set(summary('s1'), turn(), T0 + 5000);
    expect(r.emitted).toEqual([1]);
    r.sessions.set(summary('s1', { updatedAt: T0 + 6000, activity: 'tick' }), turn(), T0 + 5000);
    expect(r.emitted).toEqual([1]);
    r.decisions.items = [decision('d1')];
    r.decisions.emit('changed', r.decisions.items);
    expect(r.emitted).toEqual([1, 2]);
    r.glossary.items = [proposal('p.json')];
    r.glossary.emit('changed', {});
    r.inbox.markSeen('fin:s1');
    expect(r.emitted).toEqual([1, 2, 3, 2]);
  });

  it('emits when the outcome changes, and not for a session tick that moves updatedAt', () => {
    const r = rig();
    r.sessions.set(summary('s1', { state: 'waiting', waitingFor: 'reply', askLine: 'Which?' }), turn(), T0 + 5000);
    r.sessions.set(summary('s1', { state: 'waiting', waitingFor: 'reply', askLine: 'Which?', updatedAt: T0 + 9999 }), turn(), T0 + 5000);
    expect(r.emitted).toEqual([1]);
    r.sessions.set(summary('s1', { state: 'waiting', waitingFor: 'reply', askLine: 'Which one now?' }), turn(), T0 + 5000);
    expect(r.emitted).toEqual([1, 1]);
  });
});

describe('Inbox seen asks', () => {
  it('hides a seen ask, shows a newer one, and keeps a seen ask hidden after a restart', () => {
    const r = rig();
    const waiting = summary('s1', { state: 'waiting', waitingFor: 'reply', askLine: 'Which?' });
    r.sessions.closing.set('s1', T0 + 4000);
    r.sessions.set(waiting, turn(), T0 + 5000);
    expect(r.inbox.markSeen('ask:s1')).toBe(true);
    expect(r.inbox.list()).toEqual([]);
    expect(r.make().list()).toEqual([]);
    r.sessions.closing.set('s1', T0 + 90_000);
    r.sessions.set(summary('s1', { state: 'waiting', waitingFor: 'reply', askLine: 'And now?' }), turn(), T0 + 5000);
    expect(r.inbox.list()).toMatchObject([{ id: 'ask:s1', ask: 'And now?', at: T0 + 90_000 }]);
    expect(r.inbox.markSeen('zzz')).toBe(false);
    expect(r.inbox.markSeen('prop:x')).toBe(false);
  });

  it('gives one ask: and no fin: for a done background session whose last message asks', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('s1', { kind: 'background', state: 'done', endedAt: T0 + 7000, endReason: 'stopped', alive: false }), turn({ lastMessage: 'Shall I push?' }), null);
    expect(inbox.list().map((item) => [item.id, item.ask])).toEqual([['ask:s1', 'Shall I push?']]);
  });

  it('gives no card for a done interactive session whose last message asks', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('s1', { state: 'done', endedAt: T0 + 7000, endReason: 'other', alive: false }), turn({ lastMessage: 'Shall I push?' }), T0 + 5000);
    sessions.set(summary('s2', { state: 'done', endedAt: T0 + 7000, endReason: 'other', alive: false, waitingFor: 'reply', askLine: 'Which?' }), turn(), null);
    expect(inbox.list()).toEqual([]);
  });
});

describe('Inbox seen: only finished cards', () => {
  it('404s decisions and proposals, and prunes entries that no longer hide a card', () => {
    const r = rig();
    r.sessions.set(summary('s1'), turn(), T0 + 5000);
    r.sessions.set(summary('s2', { state: 'waiting', waitingFor: 'reply', askLine: 'Which?' }), turn(), T0 + 5000);
    r.decisions.items = [decision('d1')];
    expect(r.inbox.markSeen('d1')).toBe(false);
    expect(r.inbox.markSeen('fin:s1')).toBe(true);
    r.sessions.set(summary('s1'), turn({ startedAt: T0 + 70_000 }), null);   // a new turn is running
    r.sessions.set(summary('s3'), turn(), T0 + 5000);
    r.inbox.markSeen('fin:s3');
    expect(Object.keys(JSON.parse(readFileSync(r.file, 'utf8')))).toEqual(['fin:s3']);
  });
});

describe('Inbox dispatch id and ask text', () => {
  it('carries the dispatch id of a dispatched session on its items, null on others', () => {
    const { sessions, inbox, dispatched } = rig();
    dispatched.set('a', 'dsp_1');
    sessions.set(summary('a'), turn({ lastMessage: 'Should I go on?' }), T0 + 5000);
    sessions.set(summary('b'), turn({ lastMessage: 'Should I go on?' }), T0 + 5000);
    sessions.set(summary('c'), turn(), T0 + 5000);
    dispatched.set('c', 'dsp_2');
    expect(inbox.list().map((item) => [item.id, item.dispatchId])).toEqual([['ask:a', 'dsp_1'], ['ask:b', null], ['fin:c', 'dsp_2']]);
  });

  it('carries the whole last message as askText on an ask item, null on the others', () => {
    const { sessions, inbox } = rig();
    const long = `${'x'.repeat(3000)}\nShould I go on?`;
    sessions.set(summary('a'), turn({ lastMessage: 'Should I go on?', lastText: long }), T0 + 5000);
    sessions.set(summary('c'), turn(), T0 + 5000);
    const items = inbox.list();
    expect(items.find((i) => i.id === 'ask:a')?.askText).toBe(long);
    expect(items.find((i) => i.id === 'ask:a')?.ask).toBe('Should I go on?');
    expect(items.find((i) => i.id === 'fin:c')?.askText).toBeNull();
  });

  it('falls back to the ask line when a waiting session has no last message', () => {
    const { sessions, inbox } = rig();
    sessions.set(summary('w', { state: 'waiting', waitingFor: 'reply', askLine: 'Which?' }), turn({ lastMessage: null, lastText: null }), T0 + 5000);
    expect(inbox.list()[0]?.askText).toBe('Which?');
  });
});

describe('Inbox gate cards', () => {
  const gateRun = (kind: string, at: number) => ({
    key: 'AS-657', summary: 'test ticket', branch: 'AS-657-x', repos: ['Backend/x'],
    card: { kind, at, dispatchId: 'dsp-1', reason: null, text: 'ok', criteria: null, findings: [], findingsText: null },
  });

  function gateRig() {
    const base = rig();
    const source = Object.assign(new EventEmitter(), { runs: [] as unknown[], cards() { return this.runs; } });
    const inbox = new Inbox({
      sessions: base.sessions as never, decisions: base.decisions as never, glossary: base.glossary as never, seenFile: join(base.dir, 'inbox', 'seen-gate.json'),
      bus: base.bus, ledger: base.ledger, now: () => T0 + 60_000, autopilot: source as never,
    });
    const counts: number[] = [];
    base.bus.on('inbox', (items) => counts.push(items.length));
    return { source, inbox, counts };
  }

  it('lists one gate item per card, keeps it after markSeen, and announces when it appears and goes', () => {
    const { source, inbox, counts } = gateRig();
    source.runs = [gateRun('held', T0 + 3000)];
    source.emit('changed');
    expect(counts).toEqual([1]);
    expect(inbox.list()).toMatchObject([{
      id: 'gate:AS-657', kind: 'gate', at: T0 + 3000, sessionId: null, dispatchId: 'dsp-1', name: 'AS-657 test ticket', branch: 'AS-657-x', repo: 'Backend/x', autopilot: { key: 'AS-657' },
    }]);
    expect(inbox.markSeen('gate:AS-657')).toBe(false);
    expect(inbox.list()).toHaveLength(1);
    source.runs = [];
    source.emit('changed');
    expect(counts).toEqual([1, 0]);
  });

  it('announces a new card of the same ticket', () => {
    const { source, counts } = gateRig();
    source.runs = [gateRun('held', T0 + 3000)];
    source.emit('changed');
    source.runs = [gateRun('yourCall', T0 + 4000)];
    source.emit('changed');
    expect(counts).toEqual([1, 1]);
  });
});
