import type { KbKind, KbNote } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import { KB_KINDS } from '../kb/validate';
import type { KbScorecard } from '../kb/scorecard';
import type { GlossaryStore } from '../store/glossary';
import type { KbStore } from '../store/kb';
import { KbValidationError } from '../store/kb';
import { isRecord, textOrNull } from '../util/values';
import { fail } from './glossary';
import { queryInteger, queryNumber, queryRepo, queryText } from './query';

// The knowledge base, as the board's Notes tab uses it (a validation error is a 400 with its message, an unknown id a 404):
//   GET   /api/kb?repo=&kind=&status=&since=   { notes, invalid, staleBefore }
//   GET   /api/kb/search?q=&repo=&limit=       the notes that answer, best first
//   GET   /api/kb/scorecard                    { scores: KbScore[] }: shown, opened, confirmed and flags per note
//   GET   /api/kb/index                        the index the hooks read
//   GET|PATCH /api/kb/:id                      one note; PATCH changes title, body, why, verify, tags, when or kind
//   POST  /api/kb                              a new note
//   POST  /api/kb/:id/confirm | retire | promote   promote answers with the glossary proposal; 409 when the note cannot be promoted now

const BY = 'board';
const STATUSES: readonly string[] = ['active', 'retired', 'promoted'];
const PATCHABLE = ['title', 'body', 'why', 'verify', 'tags', 'when', 'kind'] as const;

export interface KbRouteDeps {
  kb: KbStore;
  glossary: GlossaryStore;
  scorecard?: KbScorecard;
}

export function registerKbRoutes(app: FastifyInstance, deps: KbRouteDeps): void {
  const { kb, glossary, scorecard } = deps;

  app.get('/api/kb', (request, reply) => {
    const query = request.query as { repo?: unknown; kind?: unknown; status?: unknown; since?: unknown };
    const kind = queryText(query.kind);
    const status = queryText(query.status);
    if (kind !== undefined && !(KB_KINDS as readonly string[]).includes(kind)) return fail(reply, 400, `kind must be one of ${KB_KINDS.join(', ')}`);
    if (status !== undefined && !STATUSES.includes(status)) return fail(reply, 400, `status must be one of ${STATUSES.join(', ')}`);
    const repo = queryRepo(query.repo);
    const since = queryNumber(query.since);
    return {
      notes: kb.list({
        ...(repo === undefined ? {} : { repo }),
        ...(kind === undefined ? {} : { kind: kind as KbKind }),
        ...(status === undefined ? {} : { status: status as KbNote['status'] }),
        ...(since === undefined ? {} : { since }),
      }),
      invalid: kb.invalid,
      staleBefore: kb.staleBefore(Date.now()),
    };
  });

  // The fixed paths come before /:id so that they are not taken for an id.
  app.get('/api/kb/search', (request) => {
    const query = request.query as { q?: unknown; repo?: unknown; limit?: unknown };
    const repo = queryRepo(query.repo);
    const limit = queryInteger(query.limit);
    return kb.search(queryText(query.q) ?? '', { ...(repo === undefined ? {} : { repo }), ...(limit === undefined || limit < 1 ? {} : { limit }) });
  });

  app.get('/api/kb/index', () => kb.index());

  app.get('/api/kb/scorecard', async () => {
    await scorecard?.load();
    return { scores: scorecard?.scores(kb.list(), Date.now()) ?? [] };
  });

  app.get('/api/kb/:id', (request, reply) => kb.get((request.params as { id: string }).id) ?? fail(reply, 404, 'not found'));

  app.post('/api/kb', (request, reply) => {
    if (!isRecord(request.body)) return fail(reply, 400, 'the body must be a note object');
    try {
      return reply.code(201).send(kb.add(request.body as unknown as Parameters<KbStore['add']>[0]));
    } catch (error) {
      return fail(reply, error instanceof KbValidationError ? 400 : 500, error instanceof Error ? error.message : String(error));
    }
  });

  app.patch('/api/kb/:id', (request, reply) => {
    const { id } = request.params as { id: string };
    if (kb.get(id) === null) return fail(reply, 404, 'not found');
    if (!isRecord(request.body)) return fail(reply, 400, 'the body must be an object of the fields to change');
    const patch = Object.fromEntries(PATCHABLE.filter((key) => key in (request.body as object)).map((key) => [key, (request.body as Record<string, unknown>)[key]]));
    try {
      return kb.update(id, patch, BY);
    } catch (error) {
      return fail(reply, error instanceof KbValidationError ? 400 : 500, error instanceof Error ? error.message : String(error));
    }
  });

  app.post('/api/kb/:id/confirm', (request, reply) => {
    const { id } = request.params as { id: string };
    if (kb.get(id) === null) return fail(reply, 404, 'not found');
    const body: unknown = request.body;
    return kb.confirm(id, isRecord(body) ? textOrNull(body.sessionId) : null);
  });

  app.post('/api/kb/:id/retire', (request, reply) => {
    const { id } = request.params as { id: string };
    if (kb.get(id) === null) return fail(reply, 404, 'not found');
    return kb.retire(id, BY);
  });

  app.post('/api/kb/:id/promote', (request, reply) => {
    const { id } = request.params as { id: string };
    const note = kb.get(id);
    if (note === null) return fail(reply, 404, 'not found');
    if (note.status !== 'active') return fail(reply, 409, `note ${id} is ${note.status}, not active`);
    try {
      return kb.promote(id, glossary, BY);
    } catch (error) {
      return fail(reply, error instanceof KbValidationError ? 409 : 400, error instanceof Error ? error.message : String(error));
    }
  });
}
