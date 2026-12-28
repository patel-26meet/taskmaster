import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerDecisionRoutes } from '../../src/api/decisions';
import { Bus } from '../../src/bus';
import { DecisionStore } from '../../src/store/decisions';
import { Ledger } from '../../src/store/ledger';
import type { SessionStore } from '../../src/store/sessions';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-decisions-api-');
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function rig() {
  const dir = tempDir();
  const store = new DecisionStore({
    ledger: new Ledger(join(dir, 'ledger')), bus: new Bus(), sessions: Object.assign(new EventEmitter(), { get: () => undefined }) as unknown as SessionStore,
    routesFile: join(dir, 'inbox', 'routes.json'), holdSeconds: 120,
  });
  const app = Fastify({ logger: false });
  apps.push(app);
  registerDecisionRoutes(app, { decisions: store });
  await app.ready();
  const call = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as object | undefined });
    return { status: res.statusCode, body: res.body === '' ? null : (JSON.parse(res.body) as any) };
  };
  return { call, store };
}

const BODY = { kind: 'permission', payload: { session_id: 's1', tool_name: 'Bash', tool_input: {} } };

describe('decision routes', () => {
  it('asks, lists, waits and answers', async () => {
    const { call } = await rig();
    const asked = await call('POST', '/api/decisions', BODY);
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ routed: true });
    const { id } = asked.body;
    expect((await call('GET', '/api/decisions')).body).toHaveLength(1);
    expect((await call('GET', `/api/decisions/${id}/wait?timeout=10`)).body).toEqual({ status: 'pending' });
    const waiting = call('GET', `/api/decisions/${id}/wait?timeout=5000`);
    expect((await call('POST', `/api/decisions/${id}/answer`, { kind: 'permission', behavior: 'allow' })).status).toBe(204);
    expect((await waiting).body).toEqual({ status: 'answered', answer: { kind: 'permission', behavior: 'allow' } });
    const again = await call('POST', `/api/decisions/${id}/answer`, { kind: 'permission', behavior: 'allow' });
    expect(again).toEqual({ status: 409, body: { error: 'answered elsewhere' } });
  });

  it('400s on a kind mismatch, a bad body or a bad answer; releases with 204 then 409', async () => {
    const { call } = await rig();
    expect((await call('POST', '/api/decisions', { kind: 'nope', payload: {} })).status).toBe(400);
    const { id } = (await call('POST', '/api/decisions', BODY)).body;
    expect((await call('POST', `/api/decisions/${id}/answer`, { kind: 'plan', approve: true })).status).toBe(400);
    expect((await call('POST', `/api/decisions/${id}/answer`, { kind: 'permission' })).status).toBe(400);
    expect((await call('POST', `/api/decisions/${id}/release`)).status).toBe(204);
    expect((await call('POST', `/api/decisions/${id}/release`)).status).toBe(409);
  });

  it('reads and sets the route of a session', async () => {
    const { call } = await rig();
    expect((await call('GET', '/api/sessions/s1/route')).body).toEqual({ on: true });
    expect((await call('PUT', '/api/sessions/s1/route', { on: false })).status).toBe(204);
    expect((await call('GET', '/api/sessions/s1/route')).body).toEqual({ on: false });
    expect((await call('PUT', '/api/sessions/s1/route', { on: 'x' })).status).toBe(400);
    const asked = await call('POST', '/api/decisions', BODY);
    expect(asked.body.routed).toBe(false);
  });
});
