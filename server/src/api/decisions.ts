import type { DecisionAnswer, DecisionKind } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import type { DecisionStore } from '../store/decisions';
import { isRecord } from '../util/values';

// The decision inbox over HTTP: the sync hook asks and long-polls (POST /api/decisions, GET .../wait), the Inbox page lists
// and answers, the Session page switches a session's routing on and off.

const KINDS: readonly string[] = ['permission', 'question', 'plan'];
const DEFAULT_WAIT_MS = 25_000;

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

function readAnswer(body: unknown): DecisionAnswer | null {
  if (!isRecord(body)) return null;
  switch (body.kind) {
    case 'permission':
      if (body.behavior === 'allow') return { kind: 'permission', behavior: 'allow' };
      return body.behavior === 'deny' && isText(body.message) ? { kind: 'permission', behavior: 'deny', message: body.message } : null;
    case 'question':
      if (!isRecord(body.answers) || !Object.values(body.answers).every(isText)) return null;
      return { kind: 'question', answers: body.answers as Record<string, string> };
    case 'plan':
      if (body.approve === true) return { kind: 'plan', approve: true };
      return body.approve === false && isText(body.feedback) ? { kind: 'plan', approve: false, feedback: body.feedback } : null;
    default:
      return null;
  }
}

export function registerDecisionRoutes(app: FastifyInstance, deps: { decisions: DecisionStore }): void {
  const { decisions } = deps;

  app.post('/api/decisions', (request, reply) => {
    const body = request.body;
    if (!isRecord(body) || !isText(body.kind) || !KINDS.includes(body.kind) || !isRecord(body.payload)) {
      return reply.code(400).send({ error: 'expected { kind, payload }' });
    }
    return decisions.ask({ kind: body.kind as DecisionKind, payload: body.payload });
  });

  app.get('/api/decisions', () => decisions.pending());

  app.get<{ Params: { id: string }; Querystring: { timeout?: string } }>('/api/decisions/:id/wait', (request) => {
    const asked = Number(request.query.timeout ?? DEFAULT_WAIT_MS);
    return decisions.wait(request.params.id, Number.isFinite(asked) ? asked : DEFAULT_WAIT_MS);
  });

  app.post<{ Params: { id: string } }>('/api/decisions/:id/answer', (request, reply) => {
    const answer = readAnswer(request.body);
    if (answer === null) return reply.code(400).send({ error: 'not a decision answer' });
    const result = decisions.answer(request.params.id, answer);
    if (result === 'gone') return reply.code(409).send({ error: 'answered elsewhere' });
    if (result === 'mismatch') return reply.code(400).send({ error: 'answer kind does not match the request' });
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/decisions/:id/release', (request, reply) => {
    if (decisions.release(request.params.id) === 'gone') return reply.code(409).send({ error: 'answered elsewhere' });
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id/route', (request) => ({ on: decisions.routed(request.params.id) }));

  app.put<{ Params: { id: string } }>('/api/sessions/:id/route', (request, reply) => {
    const body = request.body;
    if (!isRecord(body) || typeof body.on !== 'boolean') return reply.code(400).send({ error: 'expected { on: boolean }' });
    decisions.setRouted(request.params.id, body.on);
    return reply.code(204).send();
  });
}
