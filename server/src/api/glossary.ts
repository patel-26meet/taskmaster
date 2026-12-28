import type { GlossaryEntry, GlossaryKind } from '@taskmaster/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { GlossarySelector, SelectInput } from '../glossary/select';
import { blockCost, ruleSizes } from '../glossary/cost';
import { parseEntry } from '../glossary/validate';
import { kbHintFor } from '../kb/hint';
import type { GlossaryStore } from '../store/glossary';
import type { KbStore } from '../store/kb';
import { isRecord, textOrNull } from '../util/values';
import { queryInteger, queryRepo, queryText } from './query';

// The glossary, as the board's Glossary tab uses it (all JSON; a validation error is a 400 with its message, an unknown slug or file a 404):
//   GET    /api/glossary?repo=&kind=&includeRetired=      { entries, invalid }
//   GET|PUT|DELETE /api/glossary/:slug                    one entry; PUT saves the body, DELETE retires it
//   GET|POST /api/glossary/proposals                      the proposals; POST adds one (201)
//   POST   /api/glossary/proposals/:file/approve|reject   approve takes { edits? }, reject { reason? } and answers 204
//   GET    /api/glossary/render?repo=                     the block a session in that repo gets (repo is required; `outside`, `workspace`)
//   GET    /api/glossary/proposals/costs                  { [file]: BlockCost[] } for every proposal; .../proposals/:file/cost for one (404 unknown)
//   POST   /api/glossary/cost                             { entry }: the same cost for an entry body that is not a proposal yet (400 when it does not parse)
//   GET    /api/glossary/render/rules?repo=               the rules of that repo's block with their characters, longest first
//   GET    /api/glossary/render/all                       one render per repo named anywhere, "." first and outside last
//   GET    /api/glossary/try?repo=&text=                  the words of a text that the glossary knows
//   POST   /api/glossary/select                           the hook's { session_id, agent_id, agent_type, cwd, prompt, mode } -> { text, picked, source, ms }
//   GET    /api/glossary/selections?limit=                recent selections, newest first
//   POST   /api/glossary/selections/:id/missed            { slug }: "should have had it"; 204, 404 for an unknown selection
// Whoever saves from the board is `board`. A render carries the kb hint the hooks would print: when the kb has at least one note.

const BY = 'board';
const KINDS: readonly string[] = ['term', 'rule'];

export interface GlossaryRouteDeps {
  glossary: GlossaryStore;
  kb: KbStore;
  selector?: GlossarySelector;
}

export function fail(reply: FastifyReply, code: number, message: string): FastifyReply {
  return reply.code(code).send({ error: message });
}

export function registerGlossaryRoutes(app: FastifyInstance, deps: GlossaryRouteDeps): void {
  const { glossary, kb, selector } = deps;

  const hintFor = (repo: string | null): string | null => kbHintFor(kb, repo);
  const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

  app.get('/api/glossary', (request, reply) => {
    const query = request.query as { repo?: unknown; kind?: unknown; includeRetired?: unknown };
    const kind = queryText(query.kind);
    if (kind !== undefined && !KINDS.includes(kind)) return fail(reply, 400, `kind must be term or rule, not "${kind}"`);
    const repo = queryRepo(query.repo);
    const includeRetired = ['true', '1'].includes(queryText(query.includeRetired) ?? '');
    return {
      entries: glossary.list({ includeRetired, ...(kind === undefined ? {} : { kind: kind as GlossaryKind }), ...(repo === undefined ? {} : { repo }) }),
      invalid: glossary.invalid,
    };
  });

  // The fixed paths come before /:slug so that they are not taken for a slug.
  app.get('/api/glossary/proposals', () => glossary.proposals());

  app.get('/api/glossary/proposals/costs', () => {
    const entries = glossary.list();
    return Object.fromEntries(glossary.proposals().map((proposal) => [proposal.file, blockCost(entries, proposal, hintFor)]));
  });

  app.get('/api/glossary/proposals/:file/cost', (request, reply) => {
    const proposal = glossary.proposals().find((item) => item.file === (request.params as { file: string }).file);
    return proposal === undefined ? fail(reply, 404, 'not found') : blockCost(glossary.list(), proposal, hintFor);
  });

  app.post('/api/glossary/cost', (request, reply) => {
    const body: unknown = request.body;
    const parsed = parseEntry(isRecord(body) ? body.entry : undefined, `${isRecord(body) && isRecord(body.entry) && typeof body.entry.slug === 'string' ? body.entry.slug : 'entry'}.json`);
    if ('error' in parsed) return fail(reply, 400, parsed.error);
    return blockCost(glossary.list(), parsed.entry, hintFor);
  });

  app.post('/api/glossary/proposals', (request, reply) => {
    if (!isRecord(request.body)) return fail(reply, 400, 'the body must be a proposal object');
    try {
      return reply.code(201).send(glossary.propose(request.body as Parameters<GlossaryStore['propose']>[0]));
    } catch (error) {
      return fail(reply, 400, message(error));
    }
  });

  app.post('/api/glossary/proposals/:file/approve', (request, reply) => {
    const { file } = request.params as { file: string };
    if (!glossary.proposals().some((proposal) => proposal.file === file)) return fail(reply, 404, 'not found');
    const body: unknown = request.body;
    const edits = isRecord(body) && isRecord(body.edits) ? (body.edits as Partial<GlossaryEntry>) : null;
    try {
      return glossary.approve(file, edits, BY);
    } catch (error) {
      return fail(reply, 400, message(error));
    }
  });

  app.post('/api/glossary/proposals/:file/reject', (request, reply) => {
    const { file } = request.params as { file: string };
    if (!glossary.proposals().some((proposal) => proposal.file === file)) return fail(reply, 404, 'not found');
    const body: unknown = request.body;
    const reason = isRecord(body) && typeof body.reason === 'string' && body.reason !== '' ? body.reason : null;
    glossary.reject(file, BY, reason);
    return reply.code(204).send();
  });

  app.get('/api/glossary/render', (request, reply) => {
    const repo = queryRepo((request.query as { repo?: unknown }).repo);
    if (repo === undefined) return fail(reply, 400, 'repo is required (a repo path, workspace or outside)');
    return glossary.render(repo, hintFor(repo));
  });

  app.get('/api/glossary/render/rules', (request, reply) => {
    const repo = queryRepo((request.query as { repo?: unknown }).repo);
    if (repo === undefined) return fail(reply, 400, 'repo is required (a repo path, workspace or outside)');
    return ruleSizes(glossary.list(), repo);
  });

  app.get('/api/glossary/render/all', () => glossary.renderAll(hintFor));

  app.get('/api/glossary/try', (request, reply) => {
    const query = request.query as { repo?: unknown; text?: unknown };
    const repo = queryRepo(query.repo);
    if (repo === undefined) return fail(reply, 400, 'repo is required (a repo path, workspace or outside)');
    return glossary.try(queryText(query.text) ?? '', repo);
  });

  if (selector !== undefined) {
    app.post('/api/glossary/select', async (request, reply) => {
      const body: unknown = request.body;
      const sessionId = isRecord(body) ? textOrNull(body.session_id) : null;
      if (!isRecord(body) || sessionId === null) return fail(reply, 400, 'session_id is required');
      const input: SelectInput = {
        sessionId, agentId: textOrNull(body.agent_id), agentType: textOrNull(body.agent_type), cwd: typeof body.cwd === 'string' ? body.cwd : '',
        prompt: typeof body.prompt === 'string' ? body.prompt : null, mode: body.mode === 'subagent' ? 'subagent' : 'prompt',
      };
      return selector.select(input);
    });

    app.get('/api/glossary/selections', (request) => selector.selections(queryInteger((request.query as { limit?: unknown }).limit) ?? 50));

    app.post('/api/glossary/selections/:id/missed', (request, reply) => {
      const slug = isRecord(request.body) ? textOrNull(request.body.slug) : null;
      if (slug === null) return fail(reply, 400, 'slug is required');
      if (!selector.markMissed((request.params as { id: string }).id, slug)) return fail(reply, 404, 'not found');
      return reply.code(204).send();
    });
  }

  app.get('/api/glossary/:slug', (request, reply) => {
    const entry = glossary.get((request.params as { slug: string }).slug);
    return entry ?? fail(reply, 404, 'not found');
  });

  app.put('/api/glossary/:slug', (request, reply) => {
    const { slug } = request.params as { slug: string };
    if (!isRecord(request.body)) return fail(reply, 400, 'the body must be an entry object');
    if (request.body.slug !== slug) return fail(reply, 400, `the entry's slug must be "${slug}"`);
    try {
      return glossary.put(request.body as unknown as GlossaryEntry, BY);
    } catch (error) {
      return fail(reply, 400, message(error));
    }
  });

  app.delete('/api/glossary/:slug', (request, reply) => {
    const entry = glossary.retire((request.params as { slug: string }).slug, BY);
    return entry ?? fail(reply, 404, 'not found');
  });
}
