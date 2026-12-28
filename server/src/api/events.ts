import type { ServerResponse } from 'node:http';
import type { ActivityEvent, AwayState, DecisionRequest, Dispatch, GlossaryEntry, GlossaryProposal, InboxItem, KbNote, SessionSummary } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import type { Bus, NotifyEvent } from '../bus';
import type { DispatchStore } from '../dispatch/store';
import type { Learner } from '../learn/learner';
import type { LessonStore } from '../learn/store';
import { indexEntry } from '../kb/search';
import type { AwayStore } from '../store/away';
import type { DecisionStore } from '../store/decisions';
import type { GlossaryStore } from '../store/glossary';
import type { KbStore } from '../store/kb';
import type { SessionStore } from '../store/sessions';

// GET /api/events: the live stream of what the board shows (Server-Sent Events). Each frame is one line of data:
//   event: session    data: <SessionSummary>          a session was created or changed (store `session`)
//   event: removed    data: {"sessionId": "..."}      a session was dropped (store `removed`)
//   event: activity   data: <ActivityEvent>           a line for the activity feed (bus `activity`)
//   event: glossary  data: {"entries": n, "proposals": n}   the glossary changed (store `changed`): its active entries and open proposals
//   event: kb        data: {"notes": n, "latest": <KbIndexEntry> | null}   the kb changed: its active notes and the one updated last
//   event: learn     data: {"lessons": n, "running": bool}   the lessons changed (store `changed`) or a pass started or ended
//   event: decision  data: {"pending": n}            the decisions waiting for an answer changed (store `changed`)
//   event: away      data: AwayState                 the Away switch was flipped
//   event: inbox     data: {"count": n}             the inbox list changed (bus `inbox`); the page fetches GET /api/inbox
//   event: dispatch  data: <Dispatch[]>             a dispatch was created or changed (store `changed`): all of them
//   event: notify    data: {"kind", "text", "at"}    a notification was sent (bus `notify`)
//   (a stream opened with ?notify=1 is a browser that shows the notifications itself: the server then leaves the banner of decisions, finished
//   turns and proposals to it)
//   event: ping       data: {}                        nothing happened: the stream is alive (every 15 seconds)
// and, with each ping, a `: keepalive` comment, so that nothing between the server and the browser closes a quiet connection. The page
// does not see a comment (the EventSource API leaves them out), so the ping is what it hears: a stream that is silent for 45 seconds is
// dead (a server that was killed leaves a connection that looks open), and the page opens another.
// Nothing is replayed: a client reads GET /api/sessions first and the stream after it (the browser reconnects by itself). Every
// client gets its own three listeners and its own timer; all of them go when it does, and when the server closes.

export const KEEPALIVE_MS = 15_000;

export interface EventRouteDeps {
  store: SessionStore;
  bus: Bus;
  glossary?: GlossaryStore;
  kb?: KbStore;
  decisions?: DecisionStore;
  away?: AwayStore;
  dispatches?: DispatchStore;
  learn?: { store: LessonStore; learner: Learner };
  ticketOf?: (summary: SessionSummary) => string | null;
  keepaliveMs?: number;
}

export function registerEventRoutes(app: FastifyInstance, deps: EventRouteDeps): void {
  const { store, bus, glossary, kb, decisions, away, dispatches, keepaliveMs = KEEPALIVE_MS } = deps;
  const open = new Set<ServerResponse>();

  app.get<{ Querystring: { notify?: string } }>('/api/events', (request, reply) => {
    // The stream is written to the socket directly: Fastify has nothing more to do with this reply.
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();   // the client has its answer now, not with the first frame
    open.add(res);
    const showsNotifications = request.query.notify === '1';
    if (showsNotifications) bus.notifyStreams += 1;

    const write = (text: string): void => {
      if (!res.destroyed && !res.writableEnded) res.write(text);
    };
    const send = (event: string, data: unknown): void => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const onSession = (summary: SessionSummary): void => send('session', deps.ticketOf === undefined ? summary : { ...summary, ticket: deps.ticketOf(summary) });
    const onRemoved = (sessionId: string): void => send('removed', { sessionId });
    const onActivity = (event: ActivityEvent): void => send('activity', event);
    const onNotify = (event: NotifyEvent): void => send('notify', event);
    const onGlossary = ({ entries, proposals }: { entries: GlossaryEntry[]; proposals: GlossaryProposal[] }): void =>
      send('glossary', { entries: entries.filter((entry) => entry.status === 'active').length, proposals: proposals.length });
    const onKb = ({ notes }: { notes: KbNote[] }): void =>
      send('kb', { notes: notes.filter((note) => note.status === 'active').length, latest: notes[0] === undefined ? null : indexEntry(notes[0]) });
    const onInbox = (items: InboxItem[]): void => send('inbox', { count: items.length });
    const onDecision = (pending: DecisionRequest[]): void => send('decision', { pending: pending.length });
    const onAway = (state: AwayState): void => send('away', state);
    const onDispatch = (all: Dispatch[]): void => send('dispatch', all);
    const onLearn = (): void => send('learn', { lessons: deps.learn?.store.list().length ?? 0, running: deps.learn?.learner.running ?? false });
    const keepalive = setInterval(() => {
      write(': keepalive\n\n');
      send('ping', {});
    }, keepaliveMs);
    keepalive.unref();

    store.on('session', onSession);
    store.on('removed', onRemoved);
    bus.on('activity', onActivity);
    bus.on('notify', onNotify);
    bus.on('inbox', onInbox);
    glossary?.on('changed', onGlossary);
    kb?.on('changed', onKb);
    decisions?.on('changed', onDecision);
    away?.on('changed', onAway);
    dispatches?.on('changed', onDispatch);
    deps.learn?.store.on('changed', onLearn);
    deps.learn?.learner.on('started', onLearn);
    deps.learn?.learner.on('ran', onLearn);
    // A browser that goes away without a word must not take the server with it: an error on its stream is the end of its stream.
    res.on('error', () => undefined);
    res.once('close', () => {
      clearInterval(keepalive);
      if (showsNotifications) bus.notifyStreams -= 1;
      store.off('session', onSession);
      store.off('removed', onRemoved);
      bus.off('activity', onActivity);
      bus.off('notify', onNotify);
      bus.off('inbox', onInbox);
      glossary?.off('changed', onGlossary);
      kb?.off('changed', onKb);
      decisions?.off('changed', onDecision);
      away?.off('changed', onAway);
      dispatches?.off('changed', onDispatch);
      deps.learn?.store.off('changed', onLearn);
      deps.learn?.learner.off('started', onLearn);
      deps.learn?.learner.off('ran', onLearn);
      open.delete(res);
    });
  });

  // Closing the server waits for its connections, and a stream is a connection that never ends by itself.
  app.addHook('preClose', () => {
    for (const res of open) res.end();
  });
}
