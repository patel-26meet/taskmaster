import type { LearnState } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import { LessonError, type Learner } from '../learn/learner';
import type { LessonStore } from '../learn/store';
import { isRecord, textOrNull } from '../util/values';
import { fail } from './glossary';

// GET /api/learn (lessons with quotes, last run, running), POST /api/learn/run (202, or 409), GET /api/learn/summary?since=,
// POST /api/learn/lessons/:id/reject ("not a rule"; the lesson), POST /api/learn/lessons/:id/restore (undo of reject; the lesson), POST /api/learn/lessons/:id/merge ({ slug, meaning? }; 201 and the proposal).
// An unknown lesson is a 404, one that is not open a 409.

export interface LearnRouteDeps { learner: Learner; store: LessonStore; }

export function registerLearnRoutes(app: FastifyInstance, deps: LearnRouteDeps): void {
  const { learner, store } = deps;

  app.get('/api/learn', (): LearnState => ({ lessons: store.list(), lastRun: store.lastRun, watermark: store.watermark, running: learner.running, enabled: learner.enabled }));

  app.get('/api/learn/summary', (request) => {
    const since = Number((request.query as { since?: unknown }).since);
    return learner.summary(Number.isFinite(since) && since > 0 ? since : undefined);
  });

  app.post('/api/learn/run', (_request, reply) => (learner.trigger() ? reply.code(202).send({ started: true }) : fail(reply, 409, 'a run is going')));

  app.post('/api/learn/lessons/:id/reject', (request, reply) => {
    try {
      return learner.reject((request.params as { id: string }).id);
    } catch (error) {
      return refuse(reply, error);
    }
  });

  app.post('/api/learn/lessons/:id/restore', (request, reply) => {
    try {
      return learner.restore((request.params as { id: string }).id);
    } catch (error) {
      return refuse(reply, error);
    }
  });

  app.post('/api/learn/lessons/:id/merge', (request, reply) => {
    const body: unknown = request.body;
    const slug = isRecord(body) ? textOrNull(body.slug) : null;
    if (slug === null) return fail(reply, 400, 'slug is required');
    try {
      return reply.code(201).send(learner.merge((request.params as { id: string }).id, slug, isRecord(body) ? (textOrNull(body.meaning) ?? undefined) : undefined));
    } catch (error) {
      return refuse(reply, error);
    }
  });
}

function refuse(reply: Parameters<typeof fail>[0], error: unknown) {
  if (error instanceof LessonError) return fail(reply, error.status, error.message);
  return fail(reply, 400, error instanceof Error ? error.message : String(error));
}
