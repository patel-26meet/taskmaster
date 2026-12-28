import type { TicketLinks, TicketView } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import type { TicketStore } from '../tickets/store';

// GET /api/tickets[?scope=] (cached), POST /api/tickets/refresh, GET /api/tickets/:key (links always; `error` when Jira failed).
// Read-only: nothing here writes Jira.

const SITE = 'https://your-team.atlassian.net/browse/';
const FRESH_MS = 60_000;
const KEY = /^AS-\d+$/;

export interface TicketRouteDeps {
  tickets: TicketStore;
  links: (key: string) => TicketLinks;
  now?: () => number;
}

function scopeOf(value: unknown): 'mine' | 'all' | null {
  if (value === undefined) return 'mine';
  return value === 'mine' || value === 'all' ? value : null;
}

export function registerTicketRoutes(app: FastifyInstance, deps: TicketRouteDeps): void {
  const { tickets } = deps;
  const now = deps.now ?? Date.now;
  const bad = { error: 'scope must be mine or all' };

  app.get<{ Querystring: { scope?: string } }>('/api/tickets', async (request, reply) => {
    const scope = scopeOf(request.query.scope);
    if (scope === null) return reply.code(400).send(bad);
    const cached = tickets.list(scope);
    if (cached.fetchedAt === null) return tickets.refresh(scope);
    if (now() - cached.fetchedAt >= FRESH_MS) void tickets.refresh(scope);
    return cached;
  });

  app.post<{ Querystring: { scope?: string } }>('/api/tickets/refresh', async (request, reply) => {
    const scope = scopeOf(request.query.scope);
    if (scope === null) return reply.code(400).send(bad);
    return tickets.refresh(scope);
  });

  app.get<{ Params: { key: string } }>('/api/tickets/:key', async (request, reply) => {
    if (!KEY.test(request.params.key)) return reply.code(400).send({ error: 'key must look like AS-<number>' });
    const key = request.params.key;
    try {
      const view: TicketView = { ...(await tickets.detail(key)), links: deps.links(key), error: null };
      return view;
    } catch (error) {
      const row = tickets.cached(key) ?? { key, type: '', summary: '', status: '', assignee: null, mine: false, epic: null, subtasks: [] };
      const view: TicketView = { ...row, description: '', descriptionDoc: null, parent: null, url: `${SITE}${key}`, links: deps.links(key), error: error instanceof Error ? error.message : String(error) };
      return view;
    }
  });
}
