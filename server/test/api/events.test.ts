import { join } from 'node:path';
import { NOTIFICATION_DEFAULTS, type ActivityEvent, type SessionSummary } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KEEPALIVE_MS, registerEventRoutes } from '../../src/api/events';
import { Bus } from '../../src/bus';
import type { Config } from '../../src/config';
import { DispatchStore } from '../../src/dispatch/store';
import { AwayStore } from '../../src/store/away';
import { DecisionStore } from '../../src/store/decisions';
import { GlossaryStore } from '../../src/store/glossary';
import { KbStore } from '../../src/store/kb';
import { Ledger } from '../../src/store/ledger';
import { SessionStore } from '../../src/store/sessions';
import type { Stream } from '../helpers/stream';
import { closeStreams, dataOf, openStream } from '../helpers/stream';
import { useTempDirs } from '../helpers/temp';

// ---------------------------------------------------------------------------------------------------------------------
// GET /api/events is a stream, so these tests listen on a real socket (port 0, loopback) and read it with fetch.
// ---------------------------------------------------------------------------------------------------------------------

const T0 = Date.UTC(2026, 9, 22, 9, 0, 0);
const tempDir = useTempDirs('taskmaster-events-');
const apps: FastifyInstance[] = [];
const stores: SessionStore[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  closeStreams();
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
  for (const store of stores.splice(0)) store.close();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const PING = 'event: ping\ndata: {}';

interface Rig {
  app: FastifyInstance;
  store: SessionStore;
  bus: Bus;
  glossary: GlossaryStore;
  kb: KbStore;
  decisions: DecisionStore;
  away: AwayStore;
  dispatches: DispatchStore;
  url: string;
  open: () => Promise<Stream>;
}

async function rig(options: { keepaliveMs?: number } = {}): Promise<Rig> {
  const claudeHome = tempDir();
  const dataDir = tempDir();
  const config: Config = {
    workspaceRoot: '/Users/meet/workspace',
    port: 4242,
    staleAfterDays: 7,
    staleSkipsWeekends: false,
    retainEndedHours: 24,
    includeOutsideWorkspace: false,
    contextWindow: { default: 200_000 },
    claudeHome,
    dataDir,
    glossaryDir: join(dataDir, 'glossary'),
    kbDir: join(dataDir, 'kb'), repoGroupsDir: join(dataDir, 'repo-groups'), repoBasesFile: join(dataDir, 'repo-bases.json'),
    notifications: NOTIFICATION_DEFAULTS,
    boardUrl: 'http://localhost:5173', decisions: { holdHours: 8 }, autopilot: { holdBeforePush: false }, finishedMinMinutes: 2,
    glossarySelect: { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 },
    dispatch: { settleMs: 5000, turnProofTimeoutMs: 120_000, permissionMode: 'acceptEdits', useWorktree: true },
    router: { cursorBin: 'cursor-agent', cursorModel: null, earlyFailureSeconds: 120 },
    learn: { enabled: true, hour: 6, model: 'claude-sonnet-5-5', maxOpenProposals: 3, batchSize: 40 },
  };
  const store = new SessionStore({ config, isPidAlive: () => false, now: () => T0, listAgents: async () => [] });
  stores.push(store);
  const bus = new Bus();
  const app = Fastify({ logger: false });
  apps.push(app);
  const ledger = new Ledger(join(dataDir, 'ledger'));
  const glossary = new GlossaryStore({ dir: config.glossaryDir, ledger, workspaceRoot: config.workspaceRoot });
  const kb = new KbStore({ dir: config.kbDir, ledger, glossary });
  glossary.load();
  kb.load();
  const decisions = new DecisionStore({ ledger, bus, sessions: store, routesFile: join(dataDir, 'inbox', 'routes.json'), holdSeconds: 120 });
  const dispatches = new DispatchStore({ dir: join(dataDir, 'dispatch'), ledger });
  const away = new AwayStore({ file: join(dataDir, 'inbox', 'away.json'), ledger });
  registerEventRoutes(app, { store, bus, glossary, kb, decisions, away, dispatches, ...options });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const url = `http://127.0.0.1:${String(typeof address === 'object' && address !== null ? address.port : 0)}`;
  return { app, store, bus, glossary, kb, decisions, away, dispatches, url, open: () => openStream(url) };
}

function summary(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    pid: 41001,
    alive: true,
    agentsId: null,
    name: 'demo',
    title: null,
    cwd: '/Users/meet/workspace/Backend/storefront-server',
    repo: 'Backend/storefront-server',
    kind: 'interactive',
    state: 'working',
    staleAged: false,
    startedAt: T0 - 60_000,
    updatedAt: T0,
    activity: 'Running Bash: List files',
    model: 'claude-opus-5-5',
    effort: null,
    tokens: { context: 1000, windowSize: 200_000, windowSource: 'default' },
    subagents: [],
    pendingDecision: false,
    waitingFor: null,
    askLine: null,
    ticket: null,
    lastApiError: null,
    transcriptPath: null,
    transcriptBytes: 0,
    endedAt: null,
    endReason: null,
    job: null,
    ...over,
  };
}

function activity(id: string, over: Partial<ActivityEvent> = {}): ActivityEvent {
  return { id, at: T0, sessionId: 'sess-1', repo: 'Backend/storefront-server', kind: 'tool', summary: 'Running Bash: List files', ledgerId: id, ...over };
}

// ---------------------------------------------------------------------------------------------------------------------

describe('GET /api/events: the stream', () => {
  it('answers 200 with the headers of an event stream, and sends nothing until there is something to say', async () => {
    const r = await rig();

    const stream = await r.open();

    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get('content-type')).toBe('text/event-stream');
    expect(stream.response.headers.get('cache-control')).toBe('no-cache');
    expect(stream.response.headers.get('connection')).toBe('keep-alive');
    expect(await stream.frame(80)).toBeNull();
  });

  it('sends a session event within 100 ms of the store emitting one', async () => {
    const r = await rig();
    const stream = await r.open();
    const sent = summary('sess-1');

    const emittedAt = performance.now();
    r.store.emit('session', sent);
    const frame = await stream.frame(500);
    const elapsed = performance.now() - emittedAt;

    expect(frame).toBe(`event: session\ndata: ${JSON.stringify(sent)}`);
    expect(elapsed).toBeLessThan(100);
    expect(dataOf(frame ?? '')).toEqual(sent);
  });

  it('sends a removed event with the session id', async () => {
    const r = await rig();
    const stream = await r.open();

    r.store.emit('removed', 'sess-9');

    expect(await stream.frame()).toBe('event: removed\ndata: {"sessionId":"sess-9"}');
  });

  it('sends an activity event for what the bus announces', async () => {
    const r = await rig();
    const stream = await r.open();
    const event = activity('01JABC');

    r.bus.emit('activity', event);

    expect(await stream.frame()).toBe(`event: activity\ndata: ${JSON.stringify(event)}`);
  });

  it('sends a dispatch frame with every dispatch on each store change', async () => {
    const r = await rig();
    const stream = await r.open();
    const d = r.dispatches.create({ title: 'T', repo: 'Backend/x', brief: 'b', route: 'auto', model: null, effort: null, permissionMode: 'acceptEdits', useWorktree: true, repoDir: '/w/Backend/x' });
    r.dispatches.update(d.id, { status: 'running' });

    const [created, updated] = await stream.frames(2);
    expect(created?.split('\n')[0]).toBe('event: dispatch');
    expect(dataOf(created)).toMatchObject([{ id: d.id, status: 'starting' }]);
    expect(dataOf(updated)).toMatchObject([{ id: d.id, status: 'running' }]);
  });

  it('sends an away frame with the state when the switch is flipped', async () => {
    const r = await rig();
    const stream = await r.open();
    r.away.set(true, 'board');

    const [flipped] = await stream.frames(1);
    expect(flipped?.split('\n')[0]).toBe('event: away');
    expect(dataOf(flipped)).toMatchObject({ on: true, by: 'board' });
  });

  it('sends a decision frame with the pending count on every change', async () => {
    const r = await rig();
    const stream = await r.open();
    const { id } = r.decisions.ask({ kind: 'permission', payload: { session_id: 's1', tool_name: 'Bash' } });
    r.decisions.release(id);

    const [asked, released] = await stream.frames(2);
    expect(asked?.split('\n')[0]).toBe('event: decision');
    expect(dataOf(asked)).toEqual({ pending: 1 });
    expect(dataOf(released)).toEqual({ pending: 0 });
  });

  it('counts a stream opened with notify=1 on the bus until it closes', async () => {
    const r = await rig();
    expect(r.bus.notifyStreams).toBe(0);
    const plain = await r.open();
    await vi.waitFor(() => expect(r.store.listenerCount('session')).toBeGreaterThan(1));
    expect(r.bus.notifyStreams).toBe(0);
    const watching = await openStream(r.url, '?notify=1');
    await vi.waitFor(() => expect(r.bus.notifyStreams).toBe(1));
    watching.close();
    await vi.waitFor(() => expect(r.bus.notifyStreams).toBe(0));
    plain.close();
  });

  it('sends an inbox frame with the count when the bus announces a change', async () => {
    const r = await rig();
    const stream = await r.open();

    r.bus.emit('inbox', [{ id: 'a' }, { id: 'b' }] as never);

    expect(await stream.frame()).toBe('event: inbox\ndata: {"count":2}');
  });

  it('sends the events in the order they happened, one frame each, to every client that is listening', async () => {
    const r = await rig();
    const [a, b] = [await r.open(), await r.open()];

    r.store.emit('session', summary('sess-1'));
    r.bus.emit('activity', activity('act-1'));
    r.store.emit('removed', 'sess-2');
    r.store.emit('session', summary('sess-1', { state: 'idle' }));

    for (const stream of [a, b]) {
      const frames = await stream.frames(4);
      expect(frames.map((frame) => frame.split('\n')[0])).toEqual(['event: session', 'event: activity', 'event: removed', 'event: session']);
      expect((dataOf(frames[3]) as SessionSummary).state).toBe('idle');
    }
  });

  it('does not replay what happened before the client connected', async () => {
    const r = await rig();
    r.store.emit('session', summary('sess-1'));
    r.bus.emit('activity', activity('act-1'));

    const stream = await r.open();

    expect(await stream.frame(80)).toBeNull();
  });

  it('keeps each event on one line: a line break inside a value is escaped, so it cannot end the frame early', async () => {
    const r = await rig();
    const stream = await r.open();
    const event = activity('act-1', { summary: 'line one\n\nline two\r\nline three ' });

    r.bus.emit('activity', event);
    r.store.emit('session', summary('sess-2'));
    const [first, second] = await stream.frames(2);

    expect(first.split('\n')).toHaveLength(2);
    expect(dataOf(first)).toEqual(event);
    expect(second.split('\n')[0]).toBe('event: session');
  });

  it('sends a keepalive comment while nothing else is happening, and the events still arrive between them', async () => {
    const r = await rig({ keepaliveMs: 30 });
    const stream = await r.open();

    const first = await stream.frame(500);
    r.store.emit('removed', 'sess-1');
    const frames = await stream.frames(10, 300);

    expect(first).toBe(': keepalive');
    expect(frames.filter((frame) => frame !== ': keepalive' && frame !== PING)).toEqual(['event: removed\ndata: {"sessionId":"sess-1"}']);
  });

  // A comment is for whatever sits between the server and the browser, and the EventSource API does not show a comment to the page. A ping
  // is an event the page hears, so that a page that hears nothing for a while knows the stream has died (the Vite proxy, or the server
  // killed with no goodbye, leaves a connection that looks open for good).
  it('sends a ping event with each keepalive, right after it, for the page to hear', async () => {
    const r = await rig({ keepaliveMs: 30 });
    const stream = await r.open();

    const frames = await stream.frames(6, 500);

    expect(frames).toEqual([': keepalive', PING, ': keepalive', PING, ': keepalive', PING]);
    expect(PING.split('\n')).toEqual(['event: ping', 'data: {}']);
    expect(dataOf(PING)).toEqual({});
  });

  it('sends the ping on the same 15 second timer as the keepalive, and a ping with an event in between is not held back by it', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const r = await rig({ keepaliveMs: 40 });
    const stream = await r.open();
    expect(await stream.until((frame) => frame === PING, 1000)).toBe(PING);

    r.bus.emit('activity', activity('act-1'));
    const frame = await stream.until((one) => one.startsWith('event: activity'), 1000);

    expect(dataOf(frame ?? '')).toMatchObject({ id: 'act-1' });
    expect(setIntervalSpy.mock.calls.filter(([, delay]) => delay === 40)).toHaveLength(1);   // one timer for both
  });

  it('keeps alive every 15 seconds by default', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const r = await rig();

    await r.open();

    expect(KEEPALIVE_MS).toBe(15_000);
    expect(setIntervalSpy.mock.calls.some(([, delay]) => delay === 15_000)).toBe(true);
  });
});

describe('GET /api/events: glossary, kb and notify', () => {
  const entry = {
    slug: 'zip-root', kind: 'term' as const, term: 'zip root', aliases: [], names: [], meaning: 'm', not: null, examples: [], detail: null,
    scope: ['workspace'], priority: 0, related: [], sources: [], createdAt: 0, updatedAt: 0, updatedBy: '',
  };
  const input = {
    title: 'Zip the build', kind: 'gotcha' as const, when: { repos: ['Backend/x'], moment: null }, body: 'Zip contents.', why: 'The handler nests.', verify: null, tags: [],
    createdBy: { sessionId: 's1', repo: 'Backend/x', agentType: null, model: null },
  };

  it('sends a glossary frame with the counts after a proposal, and after it is approved', async () => {
    const r = await rig();
    const stream = await r.open();

    const proposal = r.glossary.propose({ ...entry, proposedBy: input.createdBy, evidence: null });
    expect(await stream.frame()).toBe('event: glossary\ndata: {"entries":0,"proposals":1}');
    r.glossary.approve(proposal.file, null, 'board');
    expect(await stream.frame()).toBe('event: glossary\ndata: {"entries":1,"proposals":0}');
  });

  it('sends a kb frame with the count and the latest note after an add', async () => {
    const r = await rig();
    const stream = await r.open();

    const note = r.kb.add(input);

    const frame = await stream.frame();
    expect(frame?.split('\n')[0]).toBe('event: kb');
    expect(dataOf(frame ?? '')).toEqual({ notes: 1, latest: { id: note.id, title: 'Zip the build', tags: [], repos: ['Backend/x'], kind: 'gotcha', status: 'active', lastConfirmedAt: note.lastConfirmedAt } });
  });

  it('sends a notify frame for what the bus announces', async () => {
    const r = await rig();
    const stream = await r.open();

    r.bus.emit('notify', { kind: 'waiting', text: 'Session x is waiting', at: T0, url: 'http://localhost:5173' });

    expect(await stream.frame()).toBe(`event: notify\ndata: ${JSON.stringify({ kind: 'waiting', text: 'Session x is waiting', at: T0, url: 'http://localhost:5173' })}`);
  });

  it('takes its listeners off when the client goes away', async () => {
    const r = await rig();
    const stream = await r.open();
    await vi.waitFor(() => expect(r.glossary.listenerCount('changed')).toBeGreaterThan(1));   // the kb listens too

    stream.close();

    await vi.waitFor(() => {
      expect(r.glossary.listenerCount('changed')).toBe(1);
      expect(r.kb.listenerCount('changed')).toBe(0);
      expect(r.bus.listenerCount('notify')).toBe(0);
    });
  });
});

describe('GET /api/events: when a client goes away', () => {
  it('takes the store and bus listeners off, and stops the keepalive timer', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const r = await rig({ keepaliveMs: 7_000 });
    const baseline = [r.store.listenerCount('session'), r.store.listenerCount('removed'), r.bus.listenerCount('activity')];

    const stream = await r.open();
    await vi.waitFor(() => expect(r.store.listenerCount('session')).toBe(baseline[0] + 1));
    const timers = setIntervalSpy.mock.calls.flatMap(([, delay], index) => (delay === 7_000 ? [setIntervalSpy.mock.results[index].value as unknown] : []));
    expect(timers).toHaveLength(1);
    expect(r.store.listenerCount('removed')).toBe(baseline[1] + 1);
    expect(r.bus.listenerCount('activity')).toBe(baseline[2] + 1);

    stream.close();

    await vi.waitFor(() => {
      expect(r.store.listenerCount('session')).toBe(baseline[0]);
      expect(r.store.listenerCount('removed')).toBe(baseline[1]);
      expect(r.bus.listenerCount('activity')).toBe(baseline[2]);
    });
    expect(clearIntervalSpy).toHaveBeenCalledWith(timers[0]);
  });

  it('leaves the other clients as they were, and emitting with nobody listening is harmless', async () => {
    const r = await rig();
    const base = r.store.listenerCount('session');
    const [gone, stays] = [await r.open(), await r.open()];
    await vi.waitFor(() => expect(r.store.listenerCount('session')).toBe(base + 2));

    gone.close();
    await vi.waitFor(() => expect(r.store.listenerCount('session')).toBe(base + 1));
    r.store.emit('removed', 'sess-1');

    expect(await stays.frame()).toBe('event: removed\ndata: {"sessionId":"sess-1"}');

    stays.close();
    await vi.waitFor(() => expect(r.store.listenerCount('session')).toBe(base));
    expect(() => {
      r.store.emit('session', summary('sess-1'));
      r.store.emit('removed', 'sess-1');
      r.bus.emit('activity', activity('act-1'));
    }).not.toThrow();
  });

  it('ends the open streams when the server closes, so that closing does not wait for the browsers', async () => {
    const r = await rig();
    const base = r.store.listenerCount('session');
    const stream = await r.open();
    await vi.waitFor(() => expect(r.store.listenerCount('session')).toBe(base + 1));

    const closing = r.app.close();
    const closedInTime = await Promise.race([closing.then(() => true), sleep(1500).then(() => false)]);

    expect(closedInTime).toBe(true);
    expect(await stream.frame(500)).toBeNull();
    expect(stream.ended).toBe(true);
    expect(r.store.listenerCount('session')).toBe(base);
    expect(r.bus.listenerCount('activity')).toBe(0);
  });
});
