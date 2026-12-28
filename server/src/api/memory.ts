import type { FastifyInstance } from 'fastify';
import { listMemory, readMemory } from '../sources/memory';
import { queryText } from './query';

// GET /api/memory            every <claudeHome>/projects/*/memory/*.md
// GET /api/memory/file?path= { path, text } for one of them; 403 for any other path (a `..`, a symlink out), 404 for one that is not there

export function registerMemoryRoutes(app: FastifyInstance, deps: { claudeHome: string }): void {
  const { claudeHome } = deps;

  app.get('/api/memory', () => listMemory(claudeHome));

  app.get('/api/memory/file', (request, reply) => {
    const path = queryText((request.query as { path?: unknown }).path);
    if (path === undefined) return reply.code(400).send({ error: 'path is required' });
    const read = readMemory(claudeHome, path);
    if ('text' in read) return { path, text: read.text };
    return reply.code(read.error === 'forbidden' ? 403 : 404).send({ error: read.error === 'forbidden' ? 'forbidden path' : 'not found' });
  });
}
