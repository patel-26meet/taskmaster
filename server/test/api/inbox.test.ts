import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerInboxRoutes } from '../../src/api/inbox';
import type { Inbox } from '../../src/store/inbox';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function rig() {
  const inbox = { list: vi.fn(() => [{ id: 'fin:s1' }]), markSeen: vi.fn((id: string) => id === 'fin:s1') } as unknown as Inbox;
  const app = Fastify({ logger: false });
  apps.push(app);
  registerInboxRoutes(app, { inbox });
  await app.ready();
  return { app, inbox };
}

describe('inbox routes', () => {
  it('lists the items', async () => {
    const { app } = await rig();
    const res = await app.inject({ method: 'GET', url: '/api/inbox' });
    expect(res.json()).toEqual([{ id: 'fin:s1' }]);
  });

  it('marks an item seen with 204, and 404s an unknown id', async () => {
    const { app, inbox } = await rig();
    expect((await app.inject({ method: 'POST', url: `/api/inbox/${encodeURIComponent('fin:s1')}/seen` })).statusCode).toBe(204);
    expect(inbox.markSeen).toHaveBeenCalledWith('fin:s1');
    expect((await app.inject({ method: 'POST', url: '/api/inbox/zzz/seen' })).statusCode).toBe(404);
  });
});
