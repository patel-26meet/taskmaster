import type { FastifyInstance } from 'fastify';
import type { Inbox } from '../store/inbox';

// The inbox over HTTP: the list, and "seen" for a finished card. Ids are `fin:<session>`, `ask:<session>`, `prop:<file>` or a decision id.

export function registerInboxRoutes(app: FastifyInstance, deps: { inbox: Inbox }): void {
  const { inbox } = deps;
  app.get('/api/inbox', () => inbox.list());
  app.post<{ Params: { id: string } }>('/api/inbox/:id/seen', (request, reply) =>
    inbox.markSeen(request.params.id) ? reply.code(204).send() : reply.code(404).send({ error: 'not in the inbox' }));
}
