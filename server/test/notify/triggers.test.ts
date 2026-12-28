import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { NOTIFICATION_DEFAULTS } from '@taskmaster/shared';
import type { DecisionRequest, GlossaryProposal, InboxItem, GlossaryRender, KbNote, NotificationKind, SessionSummary } from '@taskmaster/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bus } from '../../src/bus';
import { Notifier } from '../../src/notify';
import { attachTriggers } from '../../src/notify/triggers';
import type { DecisionStore } from '../../src/store/decisions';
import type { GlossaryStore } from '../../src/store/glossary';
import type { KbStore } from '../../src/store/kb';
import type { Inbox } from '../../src/store/inbox';
import { Ledger } from '../../src/store/ledger';
import type { SessionStore } from '../../src/store/sessions';
import { blankSummary } from '../../src/store/summary';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-triggers-');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

class FakeStore extends EventEmitter {
  sessions = new Map<string, SessionSummary>();
  list(): SessionSummary[] { return [...this.sessions.values()]; }
  put(summary: SessionSummary): void { this.sessions.set(summary.sessionId, summary); this.emit('session', summary); }
}
class FakeGlossary extends EventEmitter {
  open: GlossaryProposal[] = [];
  renders: GlossaryRender[] = [];
  hints: (string | null)[] = [];
  proposals(): GlossaryProposal[] { return this.open; }
  renderAll(hintFor: (repo: string | null) => string | null): GlossaryRender[] { this.hints.push(hintFor('Backend/x')); return this.renders; }
  changed(): void { this.emit('changed', { entries: [], proposals: this.open }); }
}
class FakeDecisions extends EventEmitter {
  open: DecisionRequest[] = [];
  unrouted = new Set<string>();
  pending(): DecisionRequest[] { return this.open; }
  routed(sessionId: string): boolean { return !this.unrouted.has(sessionId); }
  ask(request: DecisionRequest): void { this.open = [...this.open, request]; this.emit('changed', this.open); }
}
const decision = (id: string, sessionId = 'a'): DecisionRequest =>
  ({ id, kind: 'permission', sessionId, agentId: null, agentType: null, repo: 'Backend/x', sessionName: `name-${sessionId}`, toolName: 'Bash', toolUseId: null, input: {}, askedAt: 0, expiresAt: 0 });
const finItem = (sessionId: string, startedAt: number, endedAt: number | null): InboxItem =>
  ({ id: `fin:${sessionId}`, kind: 'finished', at: endedAt ?? startedAt, sessionId, name: `name-${sessionId}`, repo: 'Backend/x', turn: { startedAt, endedAt } }) as InboxItem;
class FakeKb extends EventEmitter {
  notes: KbNote[] = [];
  index() { return { v: 1 as const, builtAt: 0, notes: this.notes.map((note) => ({ id: note.id, title: note.title, tags: [], repos: [], kind: note.kind, status: note.status, lastConfirmedAt: 0 })) }; }
  changed(): void { this.emit('changed', { notes: this.notes }); }
}

const session = (id: string, over: Partial<SessionSummary> = {}): SessionSummary => ({ ...blankSummary(id), name: `name-${id}`, repo: 'Backend/x', state: 'working', ...over });
const proposal = (file: string, over: Partial<GlossaryProposal> = {}): GlossaryProposal =>
  ({ file, term: file, status: 'proposed', proposedBy: { sessionId: 's1', repo: 'Backend/x', agentType: 'reviewer', model: null }, ...over }) as GlossaryProposal;
const note = (id: string): KbNote => ({ id, title: `title ${id}`, kind: 'fact', status: 'active', createdBy: { sessionId: 's1', repo: null, agentType: null, model: null } }) as KbNote;
const render = (repo: string, overCap: boolean): GlossaryRender => ({ repo, block: '', bytes: 0, included: [], omitted: [], overCap });

function setup(over: Partial<Record<NotificationKind, boolean>> = {}) {
  const store = new FakeStore();
  const glossary = new FakeGlossary();
  const kb = new FakeKb();
  const decisions = new FakeDecisions();
  const bus = new Bus();
  const inbox = { items: [] as InboxItem[], list(): InboxItem[] { return this.items; } };
  const clock = { t: 1_800_000_000_000 };
  const scripts: string[] = [];
  const ledger = new Ledger(join(tempDir(), 'ledger'));
  const makeNotifier = () => new Notifier({ enabled: { ...NOTIFICATION_DEFAULTS, kbWritten: true, stale: true, ...over }, ledger, bus, boardUrl: 'http://board', now: () => clock.t, run: async (script) => void scripts.push(script) });
  const parts = { notifier: makeNotifier() };
  const restart = (): void => { parts.notifier = makeNotifier(); };
  const attach = (extra: { staleAfterDays?: number; staleSkipsWeekends?: boolean; away?: { get(): { on: boolean } }; learner?: EventEmitter } = {}) => attachTriggers({ store: store as unknown as SessionStore, glossary: glossary as unknown as GlossaryStore, kb: kb as unknown as KbStore, notifier: parts.notifier, ledger, decisions: decisions as unknown as DecisionStore, inbox: inbox as unknown as Inbox, bus, finishedMinMinutes: 2, boardUrl: 'http://board', staleAfterDays: 7, staleSkipsWeekends: false, now: () => clock.t, ...(extra as object) });
  const sent = (kind?: NotificationKind) => ledger.query({ event: 'notify.sent' }).toReversed().map((row) => row.payload).filter((payload) => kind === undefined || payload.kind === kind);
  const finished = (...items: InboxItem[]): void => { inbox.items = items; bus.emit('inbox', items); };
  return { store, glossary, kb, decisions, inbox, bus, finished, clock, scripts, get notifier() { return parts.notifier; }, attach, restart, sent };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('waiting', () => {
  it('notifies when a session starts waiting, with its name, repo and ask line', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.attach();
    t.store.put(session('a', { state: 'waiting', waitingFor: 'reply', askLine: 'Which one?', activity: 'Done' }));
    expect(t.sent('waiting')).toEqual([{ kind: 'waiting', title: 'Waiting for you', text: 'name-a (Backend/x) waits: Which one?' }]);
  });

  it('falls back to the activity line', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.attach();
    t.store.put(session('a', { state: 'waiting', waitingFor: 'permission', activity: 'Needs permission: Bash git push' }));
    vi.advanceTimersByTime(2000);
    expect(t.sent('waiting')[0]?.text).toBe('name-a (Backend/x) waits: Needs permission: Bash git push');
  });

  it('says nothing for a session that was already waiting when it attached, or that appears waiting', () => {
    const t = setup();
    t.store.sessions.set('a', session('a', { state: 'waiting' }));
    t.attach();
    t.store.put(session('a', { state: 'waiting', activity: 'more' }));
    t.store.put(session('b', { state: 'waiting' }));
    expect(t.sent()).toEqual([]);
  });

  it('flapping waiting -> working -> waiting inside 5 minutes is one notification, and a later wait is another', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.attach();
    t.store.put(session('a', { state: 'waiting' }));
    t.clock.t += MINUTE;
    t.store.put(session('a', { state: 'working' }));
    t.clock.t += MINUTE;
    t.store.put(session('a', { state: 'waiting' }));
    expect(t.sent('waiting')).toHaveLength(1);
    t.store.put(session('a', { state: 'working' }));
    t.clock.t += 5 * MINUTE;
    t.store.put(session('a', { state: 'waiting' }));
    expect(t.sent('waiting')).toHaveLength(2);
  });

  it('notifies again for a different ask after the session left waiting', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.attach();
    t.store.put(session('a', { state: 'waiting', waitingFor: 'reply', askLine: 'First?' }));
    t.store.put(session('a', { state: 'working' }));
    t.store.put(session('a', { state: 'waiting', waitingFor: 'reply', askLine: 'Second?' }));
    expect(t.sent('waiting').map((payload) => payload.text)).toEqual(['name-a (Backend/x) waits: First?', 'name-a (Backend/x) waits: Second?']);
  });

  it('is silent when the kind is off, and does not hold the key for it', () => {
    const t = setup({ waiting: false });
    t.store.sessions.set('a', session('a'));
    t.attach();
    t.store.put(session('a', { state: 'waiting', askLine: 'Which one?' }));
    expect(t.sent()).toEqual([]);
    expect(t.notifier.isSuppressed('waiting:a:Which one?')).toBe(false);
  });
});

describe('decision', () => {
  it('notifies once per new decision id, with the inbox url, and not for one pending at boot', () => {
    const t = setup();
    t.decisions.open = [decision('old')];
    t.attach();
    t.decisions.ask(decision('new'));
    t.decisions.ask(decision('newer'));
    expect(t.sent('decision').map((payload) => payload.text)).toEqual(['name-a (Backend/x) asks: Bash', 'name-a (Backend/x) asks: Bash']);
    const urls: (string | null)[] = [];
    t.bus.on('notify', (event) => urls.push(event.url));
    t.decisions.emit('changed', t.decisions.open);
    t.decisions.ask(decision('third'));
    expect(t.sent('decision')).toHaveLength(3);
    expect(urls).toEqual(['http://board/inbox?item=third']);
  });

  it('raises no decision banner while Away is on, and not later for the same id', () => {
    const t = setup();
    const away = { on: true };
    t.attach({ away: { get: () => away } });
    t.decisions.ask(decision('quiet'));
    away.on = false;
    t.decisions.emit('changed', t.decisions.open);
    expect(t.sent('decision')).toEqual([]);
    t.decisions.ask(decision('loud'));
    expect(t.sent('decision')).toHaveLength(1);
  });

  it('keeps the waiting twin silent when the decision lands first or within the grace', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.store.sessions.set('b', session('b'));
    t.store.sessions.set('c', session('c'));
    t.attach();
    t.decisions.ask(decision('d1', 'a'));
    t.store.put(session('a', { state: 'waiting', waitingFor: 'permission' }));
    t.store.put(session('b', { state: 'waiting', waitingFor: 'permission' }));
    vi.advanceTimersByTime(1000);
    t.decisions.ask(decision('d2', 'b'));
    t.store.put(session('c', { state: 'waiting', waitingFor: 'permission', activity: 'Needs permission' }));
    vi.advanceTimersByTime(2000);
    expect(t.sent('waiting').map((payload) => payload.text)).toEqual(['name-c (Backend/x) waits: Needs permission']);
    expect(t.sent('decision')).toHaveLength(2);
  });

  it('sends one waiting banner after the grace when no decision arrives, and none when the wait ends first', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.store.sessions.set('b', session('b'));
    t.attach();
    t.store.put(session('a', { state: 'waiting', waitingFor: 'permission', activity: 'x' }));
    expect(t.sent('waiting')).toEqual([]);
    vi.advanceTimersByTime(2000);
    expect(t.sent('waiting')).toHaveLength(1);
    t.store.put(session('b', { state: 'waiting', waitingFor: 'question', activity: 'y' }));
    t.store.put(session('b', { state: 'working' }));
    vi.advanceTimersByTime(2000);
    expect(t.sent('waiting')).toHaveLength(1);
  });

  it('still sends waiting for a session that is not routed', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.decisions.unrouted.add('a');
    t.attach();
    t.decisions.open = [decision('d1', 'a')];
    t.store.put(session('a', { state: 'waiting', waitingFor: 'permission' }));
    expect(t.sent('waiting')).toHaveLength(1);
  });
});

describe('the seen sets', () => {
  it('forget a decision that is no longer pending and a turn whose card is gone', () => {
    const t = setup();
    t.attach();
    t.decisions.ask(decision('d1'));
    t.decisions.open = [];
    t.decisions.emit('changed', []);
    t.decisions.ask(decision('d1'));
    expect(t.sent('decision')).toHaveLength(2);
    t.finished(finItem('a', 0, 3 * MINUTE));
    t.finished();
    t.finished(finItem('a', 0, 3 * MINUTE));
    expect(t.sent('finished')).toHaveLength(2);
  });
});

describe('finished', () => {
  it('notifies for a 3-minute turn and not for a 1-minute one', () => {
    const t = setup();
    t.attach();
    t.finished(finItem('a', 0, MINUTE), finItem('b', 0, 3 * MINUTE));
    expect(t.sent('finished')).toEqual([{ kind: 'finished', title: 'Turn finished', text: 'name-b (Backend/x) finished a 3-minute turn' }]);
  });

  it('sends one per turn, and another for the next turn of the session', () => {
    const t = setup();
    t.attach();
    t.finished(finItem('a', 0, 3 * MINUTE));
    t.finished(finItem('a', 0, 3 * MINUTE));
    t.finished(finItem('a', 10 * MINUTE, 14 * MINUTE));
    expect(t.sent('finished')).toHaveLength(2);
  });

  it('does not send for a turn that was listed at boot, or one still running', () => {
    const t = setup();
    t.inbox.items = [finItem('a', 0, 5 * MINUTE)];
    t.attach();
    t.finished(finItem('a', 0, 5 * MINUTE), finItem('b', 0, null));
    expect(t.sent('finished')).toEqual([]);
  });

  it('gives the finished card as the click url', () => {
    const t = setup();
    t.attach();
    const urls: (string | null)[] = [];
    t.bus.on('notify', (event) => urls.push(event.url));
    t.finished(finItem('a', 0, 3 * MINUTE));
    expect(urls).toEqual(['http://board/inbox?item=fin:a']);
  });
});

describe('backgroundDone and processGone', () => {
  it('notifies when a background session is done, with its end reason', () => {
    const t = setup();
    t.store.sessions.set('a', session('a', { kind: 'background' }));
    t.store.sessions.set('b', session('b', { kind: 'interactive' }));
    t.attach();
    t.store.put(session('a', { kind: 'background', state: 'done', endReason: 'completed' }));
    t.store.put(session('b', { kind: 'interactive', state: 'done', endReason: 'completed' }));
    expect(t.sent()).toEqual([{ kind: 'backgroundDone', title: 'Background session done', text: 'name-a finished: completed' }]);
  });

  it('does not notify when a /clear ends the old session id of a background session', () => {
    const t = setup();
    t.store.sessions.set('a', session('a', { kind: 'background' }));
    t.attach();
    t.store.put(session('a', { kind: 'background', state: 'done', endReason: 'clear' }));
    expect(t.sent()).toEqual([]);
  });

  it('notifies once per session when the process is gone, of any kind, and not as a finished background session', () => {
    const t = setup();
    t.store.sessions.set('a', session('a', { kind: 'background' }));
    t.store.sessions.set('b', session('b'));
    t.attach();
    for (const id of ['a', 'b']) {
      t.store.put(session(id, { kind: id === 'a' ? 'background' : 'interactive', state: 'done', endReason: 'process gone' }));
      t.store.put(session(id, { kind: id === 'a' ? 'background' : 'interactive', state: 'done', endReason: 'process gone', activity: 'again' }));
    }
    expect(t.sent().map((payload) => [payload.kind, payload.text])).toEqual([
      ['processGone', 'name-a (Backend/x): the process is gone'],
      ['processGone', 'name-b (Backend/x): the process is gone'],
    ]);
  });
});

describe('processGone off', () => {
  it('falls back to backgroundDone for a background session whose process is gone', () => {
    const t = setup({ processGone: false });
    t.store.sessions.set('a', session('a', { kind: 'background' }));
    t.attach();
    t.store.put(session('a', { kind: 'background', state: 'done', endReason: 'process gone' }));
    expect(t.sent()).toEqual([{ kind: 'backgroundDone', title: 'Background session done', text: 'name-a finished: process gone' }]);
  });
});

describe('proposal and kbWritten', () => {
  it('notifies for a proposal file not seen before, once', () => {
    const t = setup();
    t.glossary.open = [proposal('old.json')];
    t.attach();
    t.glossary.changed();
    expect(t.sent()).toEqual([]);
    t.glossary.open = [proposal('old.json'), proposal('foo.json', { term: 'Foo' }), proposal('bar.json', { term: 'Bar', proposedBy: { sessionId: null, repo: null, agentType: null, model: null } })];
    const urls: (string | null)[] = [];
    t.bus.on('notify', (event) => urls.push(event.url));
    t.glossary.changed();
    t.glossary.changed();
    expect(urls).toEqual(['http://board/inbox?item=prop:foo.json', 'http://board/inbox?item=prop:bar.json']);
    expect(t.sent('proposal').map((payload) => payload.text)).toEqual(['Foo proposed by reviewer in Backend/x', 'Bar proposed by an agent in the workspace']);
  });

  it('leaves the learned proposals to one notification per run', () => {
    const t = setup();
    const learner = new EventEmitter();
    t.attach({ learner });
    const learned = (file: string) => proposal(file, { proposedBy: { sessionId: null, repo: null, agentType: 'learner', model: null } });
    t.glossary.open = [learned('a.json'), learned('b.json'), proposal('c.json', { term: 'C' })];
    t.glossary.changed();
    expect(t.sent('proposal').map((payload) => payload.text)).toEqual(['C proposed by reviewer in Backend/x']);
    learner.emit('ran', { proposed: 0 });
    learner.emit('ran', { proposed: 2 });
    expect(t.sent('proposal').map((payload) => payload.text)).toEqual(['C proposed by reviewer in Backend/x', 'The learner proposed 2 rules']);
  });

  it('notifies for a new kb note id only', () => {
    const t = setup();
    t.kb.notes = [note('n1')];
    t.attach();
    t.kb.changed();
    t.kb.notes = [note('n1'), note('n2')];
    t.kb.changed();
    t.kb.changed();
    expect(t.sent('kbWritten').map((payload) => payload.text)).toEqual(['Note written: title n2']);
  });
});

describe('injectionOverCap', () => {
  it('notifies for each repo whose block was cut, once a day, however often it is rendered', () => {
    const t = setup();
    t.attach();
    t.glossary.renders = [render('.', false), render('Backend/x', true)];
    t.glossary.changed();
    t.glossary.changed();
    expect(t.sent('injectionOverCap')).toHaveLength(1);
    expect(t.sent('injectionOverCap')[0]?.text).toContain('Backend/x');
    t.clock.t += 24 * HOUR;
    t.glossary.changed();
    expect(t.sent('injectionOverCap')).toHaveLength(2);
  });

  it('renders with a kb hint only when the kb has a note', () => {
    const t = setup();
    t.attach();
    t.glossary.changed();
    t.kb.notes = [note('n1')];
    t.glossary.changed();
    expect(t.glossary.hints.at(-2)).toBeNull();
    expect(typeof t.glossary.hints.at(-1)).toBe('string');
  });
});

describe('injectionOverCap at attach and on a kb change', () => {
  it('is evaluated when the triggers attach, and again when the kb changes, with the key held for a day', () => {
    const t = setup();
    t.glossary.renders = [render('Backend/x', true)];
    t.attach();
    expect(t.sent('injectionOverCap')).toHaveLength(1);
    t.kb.changed();
    expect(t.sent('injectionOverCap')).toHaveLength(1);
    t.clock.t += 24 * HOUR;
    t.kb.changed();
    expect(t.sent('injectionOverCap')).toHaveLength(2);
  });

  it('does not send again when the triggers attach a second time over one ledger, and names the repo by its label', () => {
    const t = setup();
    t.glossary.renders = [render('.', true), render('Backend/x', true)];
    const detach = t.attach();
    detach();
    expect(t.sent('injectionOverCap').map((payload) => payload.text)).toEqual([
      'The glossary block for the workspace root was cut to fit the cap',
      'The glossary block for Backend/x was cut to fit the cap',
    ]);
    t.clock.t += HOUR;
    t.restart();
    t.attach();
    expect(t.sent('injectionOverCap')).toHaveLength(2);
    t.clock.t += 24 * HOUR;
    t.restart();
    t.attach();
    expect(t.sent('injectionOverCap')).toHaveLength(4);
  });
});

describe('stale', () => {
  it('says weekdays when the weekend is skipped', () => {
    const t = setup();
    t.store.sessions.set('a', session('a', { staleAged: false }));
    t.attach({ staleAfterDays: 3, staleSkipsWeekends: true });
    t.store.put(session('a', { staleAged: true }));
    expect(t.sent('stale').map((payload) => payload.text)).toEqual(['name-a (Backend/x) has been idle for 3 weekdays']);
  });

  it('notifies when staleAged flips true, once a day', () => {
    const t = setup();
    t.store.sessions.set('a', session('a', { staleAged: false }));
    t.store.sessions.set('b', session('b', { staleAged: true }));
    t.attach();
    t.store.put(session('b', { staleAged: true, activity: 'x' }));
    t.store.put(session('a', { staleAged: true }));
    t.store.put(session('a', { staleAged: false }));
    t.store.put(session('a', { staleAged: true }));
    expect(t.sent('stale').map((payload) => payload.text)).toEqual(['name-a (Backend/x) has been idle for 7 days']);
  });
});

describe('usageLimit', () => {
  const hit = (id: string, at: number, text = "You've hit your session limit · resets 9:10pm (Asia/Calcutta)") => session(id, { lastApiError: { at, text } });
  // The clock and the timers of the test move together, as they do in the process.
  const pass = (t: ReturnType<typeof setup>, ms: number): void => {
    t.clock.t += ms;
    vi.advanceTimersByTime(ms);
  };

  it('sends one notification for two sessions hitting the limit 30 seconds apart, counting both', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.store.sessions.set('b', session('b'));
    t.attach();
    t.store.put(hit('a', t.clock.t));
    pass(t, 30_000);
    t.store.put(hit('b', t.clock.t));
    expect(t.sent()).toEqual([]);   // held so that the sessions that hit it together are counted together
    pass(t, 31_000);
    expect(t.sent('usageLimit')).toHaveLength(1);
    expect(t.sent('usageLimit')[0]?.text).toMatch(/^2 sessions hit the usage limit; resets /);
  });

  it('suppresses a session that hits the limit after the notification went out', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.store.sessions.set('b', session('b'));
    t.attach();
    t.store.put(hit('a', t.clock.t));
    pass(t, 61_000);
    expect(t.sent('usageLimit')).toHaveLength(1);
    t.store.put(hit('b', t.clock.t));
    pass(t, 120_000);
    expect(t.sent('usageLimit')).toHaveLength(1);
    expect(t.sent('usageLimit')[0]?.text).toMatch(/^1 session hit the usage limit/);
  });

  it('is suppressed until the reset time', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.attach();
    t.store.put(hit('a', t.clock.t, 'You have hit your usage limit, resets at 2099-01-01T00:00:00Z'));
    pass(t, 61_000);
    expect(t.sent('usageLimit')).toHaveLength(1);
    expect(t.notifier.isSuppressed('usage-limit')).toBe(true);
  });

  it('without a reset time it is suppressed for 30 minutes, then the next hit notifies again', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    t.attach();
    t.store.put(hit('a', t.clock.t, 'API Error: 429 rate limit'));
    pass(t, 61_000);
    expect(t.sent('usageLimit')[0]?.text).toBe('1 session hit the usage limit');
    pass(t, 28 * MINUTE);
    t.store.put(hit('a', t.clock.t, 'API Error: 429 rate limit again'));
    pass(t, 61_000);
    expect(t.sent('usageLimit')).toHaveLength(1);
    pass(t, 2 * MINUTE);
    t.store.put(hit('a', t.clock.t, 'API Error: 429 rate limit once more'));
    pass(t, 61_000);
    expect(t.sent('usageLimit')).toHaveLength(2);
  });

  it('ignores an error it has already seen, one that is no limit, and one that is older than the attach', () => {
    const t = setup();
    t.store.sessions.set('a', hit('a', t.clock.t - HOUR));
    t.store.sessions.set('b', session('b'));
    t.attach();
    t.store.put(hit('a', t.clock.t - HOUR));
    t.store.put(session('b', { lastApiError: { at: t.clock.t, text: 'API Error: Connection lost while your computer was asleep' } }));
    pass(t, 61_000);
    expect(t.sent()).toEqual([]);
  });

  it('ignores an old error that first shows after the attach, as a fork or a resume copies it', () => {
    const t = setup();
    t.attach();
    t.store.put(session('new'));
    t.store.put(hit('new', t.clock.t - HOUR));
    pass(t, 61_000);
    expect(t.sent()).toEqual([]);
    t.store.put(session('b'));
    pass(t, 10 * MINUTE);
    t.store.put(hit('b', t.clock.t - 6 * MINUTE));
    pass(t, 61_000);
    expect(t.sent()).toEqual([]);
    t.store.put(hit('b', t.clock.t - 4 * MINUTE));
    pass(t, 61_000);
    expect(t.sent('usageLimit')).toHaveLength(1);
  });
});

describe('detach', () => {
  it('stops listening and drops a notification that was waiting', () => {
    const t = setup();
    t.store.sessions.set('a', session('a'));
    const detach = t.attach();
    t.store.put(session('a', { lastApiError: { at: t.clock.t, text: 'API Error: 429' } }));
    detach();
    vi.advanceTimersByTime(10_000);
    t.store.put(session('a', { state: 'waiting' }));
    t.glossary.open = [proposal('x.json')];
    t.glossary.changed();
    expect(t.sent()).toEqual([]);
    expect(t.store.listenerCount('session')).toBe(0);
    expect(t.glossary.listenerCount('changed')).toBe(0);
    expect(t.kb.listenerCount('changed')).toBe(0);
  });
});
