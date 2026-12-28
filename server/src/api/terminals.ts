import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import websocket from '@fastify/websocket';
import type { TerminalRow, TermClientMsg } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import { ulid } from 'ulid';
import type { Config } from '../config';
import { termKey, listRows, resolveTarget, runSummary, type TargetDeps } from '../term/targets';
import type { ClaudeRunner } from '../dispatch/claude';
import type { Dispatcher } from '../dispatch/dispatcher';
import type { ClosedTerminals } from '../term/closed';
import type { TermClient, TerminalHub } from '../term/hub';
import { originHook } from './dispatch';

export const IMAGE_MAX = 10 * 1024 * 1024;
const IMAGE_EXT: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const SIZE_MIN = 1;
const SIZE_MAX = 500;
const CLOSE_NOT_FOUND = 4404;
const CLOSE_CONFLICT = 4409;
const GONE = /No job matching|not found/i;
const REFUSALS = /still running|stop it first|made a copy|reply to continue in Cursor|no saved conversation/;

export interface TerminalRouteDeps extends TargetDeps {
  hub: Pick<TerminalHub, 'join' | 'leave' | 'input' | 'resize'>;
  dispatcher: Pick<Dispatcher, 'resume' | 'stop'>;
  claude: Pick<ClaudeRunner, 'stop'>;
  closed: Pick<ClosedTerminals, 'has' | 'add'>;
  config: Pick<Config, 'boardUrl' | 'dataDir'>;
}

export function parseClientMsg(raw: string): TermClientMsg | null {
  let m: unknown;
  try { m = JSON.parse(raw); } catch { return null; }
  if (typeof m !== 'object' || m === null) return null;
  const v = m as Record<string, unknown>;
  if (v.t === 'in' && typeof v.d === 'string') return { t: 'in', d: v.d };
  if (v.t === 'size' && inRange(v.cols) && inRange(v.rows)) return { t: 'size', cols: v.cols, rows: v.rows };
  return null;
}

const inRange = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= SIZE_MIN && (n as number) <= SIZE_MAX;

/** The size the page measured before connecting, so the terminal is spawned at it and paints once. */
export function parseSize(cols: string | undefined, rows: string | undefined): { cols: number; rows: number } | null {
  const size = { cols: Number(cols), rows: Number(rows) };
  return inRange(size.cols) && inRange(size.rows) ? size : null;
}

export function registerTerminalRoutes(root: FastifyInstance, deps: TerminalRouteDeps): void {
  void root.register(async (app) => {
    await app.register(websocket);
    app.addHook('onRequest', originHook(deps.config.boardUrl));
    terminalRoutes(app, deps);
  });
}

function terminalRoutes(app: FastifyInstance, deps: TerminalRouteDeps): void {
  const { hub, config } = deps;

  app.get('/api/terminals', (): TerminalRow[] => listRows(deps));

  app.get<{ Params: { id: string }; Querystring: { cols?: string; rows?: string } }>('/api/terminals/:id/ws', { websocket: true }, (socket, request) => {
    const resolved = resolveTarget(request.params.id, deps);
    if ('error' in resolved) {
      socket.send(JSON.stringify({ t: 'error', text: resolved.error }));
      socket.close(resolved.status === 404 ? CLOSE_NOT_FOUND : CLOSE_CONFLICT, resolved.error);
      return;
    }
    const key = termKey(resolved.row);
    const client: TermClient = { send: (m) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m)); } };
    hub.join(key, resolved.target, client, parseSize(request.query.cols, request.query.rows));
    socket.on('message', (data) => {
      const m = parseClientMsg(data.toString());
      if (m === null) return;
      if (m.t === 'in') hub.input(key, client, m.d);
      else hub.resize(key, client, m.cols, m.rows);
    });
    socket.on('close', () => hub.leave(key, client));
  });

  app.post<{ Params: { id: string } }>('/api/terminals/:id/open', async (request, reply) => {
    const owner = deps.dispatches.get(request.params.id);
    const run = owner?.runs.at(-1);
    if (owner !== undefined) {
      if (run === undefined) return reply.code(409).send({ error: 'not started yet' });
      if (run.engine === 'cursor') return reply.code(409).send({ error: 'reply to continue in Cursor' });
      if (run.sessionId === null) return reply.code(409).send({ error: 'no session to open yet' });
    }
    const sessionId = run?.sessionId ?? request.params.id;
    const s = deps.sessions.get(sessionId);
    const gone = s === undefined ? (run ?? deps.dispatches.bySession(sessionId)?.runs.findLast((r) => r.sessionId === sessionId)) : undefined;
    if (s === undefined && gone === undefined) return reply.code(404).send({ error: 'not found' });
    const live = s === undefined ? deps.sessions.worker?.(sessionId, gone?.agentsId ?? null) !== undefined
      : run === undefined ? s.alive : runSummary(run, deps.sessions)?.alive === true;
    if (live) return reply.code(409).send({ error: 'still running' });
    try {
      const d = await deps.dispatcher.resume(sessionId);
      return reply.code(201).send({ dispatchId: d.id });
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e);
      return reply.code(REFUSALS.test(text) ? 409 : text === 'not found' ? 404 : 502).send({ error: text });
    }
  });

  app.post<{ Params: { id: string } }>('/api/terminals/:id/close', async (request, reply) => {
    const row = listRows(deps).find((r) => r.id === request.params.id || r.sessionId === request.params.id);
    // A row already gone (closed twice, or aged out) has nothing left to close.
    if (row === undefined) return { closed: request.params.id };
    if (row.state === 'live') {
      try {
        if (row.dispatchId !== null) await deps.dispatcher.stop(row.dispatchId);
        else {
          const session = row.sessionId === null ? undefined : deps.sessions.get(row.sessionId);
          if (session?.agentsId == null) return reply.code(409).send({ error: 'not attachable yet' });
          await deps.claude.stop(session.agentsId);
        }
      } catch (e) {
        const text = e instanceof Error ? e.message : String(e);
        if (!GONE.test(text)) return reply.code(502).send({ error: text });
      }
    }
    deps.closed.add(termKey(row), (deps.now ?? Date.now)());
    return { closed: termKey(row) };
  });

  // Only the four image types have a parser, so any other content type is a 415.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(Object.keys(IMAGE_EXT), { parseAs: 'buffer', bodyLimit: IMAGE_MAX }, (_request, body, done) => done(null, body));
  app.post<{ Params: { id: string } }>('/api/terminals/:id/image', { bodyLimit: IMAGE_MAX }, async (request, reply) => {
    const resolved = resolveTarget(request.params.id, deps);
    if ('error' in resolved && resolved.status === 404) return reply.code(404).send({ error: resolved.error });
    const ext = IMAGE_EXT[(request.headers['content-type'] ?? '').split(';')[0]?.trim() ?? ''];
    const body = request.body;
    if (ext === undefined || !Buffer.isBuffer(body)) return reply.code(415).send({ error: 'send a png, jpeg, gif or webp image' });
    const dir = join(config.dataDir, 'term-paste', request.params.id);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${ulid()}.${ext}`);
    await writeFile(path, body);
    return { path };
  });
}
