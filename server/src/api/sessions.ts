import type { SessionSummary } from '@taskmaster/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { focusSession } from '../focus';
import { MAX_PAGE_LINES, readTranscriptPage } from '../render';
import type { SessionStore } from '../store/sessions';
import { resolveInside } from '../util/paths';
import { queryInteger, queryText } from './query';

// The sessions the board shows and the transcripts behind them:
//   GET /api/sessions?all=true|false                        the sessions (default: those inside the workspace), newest update first
//   GET /api/sessions/:id                                   one session
//   GET /api/sessions/:id/transcript?before=<byte>&limit=<n>  a page of the transcript: the last `limit` lines (at most 200) before the
//                                                           byte offset `before` (the end of the file by default), and `nextBefore`, where
//                                                           the earliest of them begins: the `before` of the page that precedes this one
//   POST /api/sessions/:id/focus                            brings the session's terminal forward: { focused, fallback } (404 for an unknown session)
//   GET /api/sessions/:id/subagents/:agentId/transcript     the whole transcript of a subagent
// An unknown session or subagent, one with no transcript path, and one whose transcript path is not under <claudeHome>/projects/ (where
// Claude Code keeps them: the routes read no file anywhere else) is a 404 with { error: "not found" }. A transcript that cannot be read
// is an empty page: the path is where the session says it is, and the file may simply not be written yet.

export interface SessionRouteDeps {
  store: SessionStore;
  focus?: typeof focusSession;
  projectsDir: string;   // <claudeHome>/projects
  ticketOf?: (summary: SessionSummary) => string | null;
}

interface Query {
  all?: unknown;
  before?: unknown;
  limit?: unknown;
}

function notFound(reply: FastifyReply): FastifyReply {
  return reply.code(404).send({ error: 'not found' });
}

export function registerSessionRoutes(app: FastifyInstance, deps: SessionRouteDeps): void {
  const { store, projectsDir } = deps;
  const stamp = (s: SessionSummary): SessionSummary => (deps.ticketOf === undefined ? s : { ...s, ticket: deps.ticketOf(s) });

  /** The file to read for the transcript path a session holds, in its normal form: null when it has none, or when the path is not under the projects directory. */
  const servable = (path: string | null | undefined): string | null => (path === null || path === undefined ? null : resolveInside(projectsDir, path));

  app.get('/api/sessions', (request) => store.list({ all: queryText((request.query as Query).all) === 'true' }).map(stamp));

  app.get<{ Params: { id: string } }>('/api/sessions/:id', (request, reply) => {
    const session = store.get(request.params.id);
    return session === undefined ? notFound(reply) : stamp(session);
  });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/focus', async (request, reply) => {
    const session = store.get(request.params.id);
    return session === undefined ? notFound(reply) : (deps.focus ?? focusSession)(session);
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id/transcript', (request, reply) => {
    const path = servable(store.get(request.params.id)?.transcriptPath);
    if (path === null) return notFound(reply);
    const query = request.query as Query;
    // A limit of 0 (or one that is not a number) is the default, and the page never holds more than 200 lines.
    const limit = Math.min(queryInteger(query.limit) || MAX_PAGE_LINES, MAX_PAGE_LINES);
    return readTranscriptPage(path, { before: queryInteger(query.before), limit });
  });

  app.get<{ Params: { id: string; agentId: string } }>('/api/sessions/:id/subagents/:agentId/transcript', (request, reply) => {
    const { id, agentId } = request.params;
    const path = servable(store.get(id)?.subagents.find((subagent) => subagent.agentId === agentId)?.transcriptPath);
    if (path === null) return notFound(reply);
    // The whole file, with the lines a subagent's transcript marks as its own, and no page behind it.
    return { ...readTranscriptPage(path, { limit: Infinity, sidechain: true }), nextBefore: null };
  });
}
