import type { FastifyInstance } from 'fastify';
import type { AwayStore } from '../store/away';
import { isRecord } from '../util/values';

// The Away switch over HTTP, for the board's navbar. Like every route it is behind the loopback guard of the server.

export function registerAwayRoutes(app: FastifyInstance, deps: { away: AwayStore }): void {
  const { away } = deps;

  app.get('/api/away', () => away.get());

  app.put('/api/away', (request, reply) => {
    const body = request.body;
    if (!isRecord(body) || typeof body.on !== 'boolean') return reply.code(400).send({ error: 'expected { on: boolean }' });
    return away.set(body.on, 'board');
  });
}
