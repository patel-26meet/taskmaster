import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerAwayRoutes } from '../../src/api/away';
import { AwayStore } from '../../src/store/away';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-away-api-');
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function rig() {
  const dir = tempDir();
  const away = new AwayStore({ file: join(dir, 'inbox', 'away.json'), ledger: new Ledger(join(dir, 'ledger')) });
  const app = Fastify({ logger: false });
  apps.push(app);
  registerAwayRoutes(app, { away });
  await app.ready();
  const call = async (method: 'GET' | 'PUT', url: string, payload?: unknown) => {
    const res = await app.inject({ method, url, payload: payload as object | undefined });
    return { status: res.statusCode, body: res.body === '' ? null : (JSON.parse(res.body) as any) };
  };
  return { call, away };
}

describe('away routes', () => {
  it('reads the switch and flips it, marked as flipped from the board', async () => {
    const { call, away } = await rig();
    expect((await call('GET', '/api/away')).body).toEqual({ on: false, changedAt: null, by: null });
    const put = await call('PUT', '/api/away', { on: true });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ on: true, by: 'board' });
    expect(away.get().on).toBe(true);
    expect((await call('GET', '/api/away')).body.on).toBe(true);
  });

  it('400s on a body that is not { on: boolean }', async () => {
    const { call, away } = await rig();
    for (const body of [{}, { on: 'yes' }, [true]]) expect((await call('PUT', '/api/away', body)).status).toBe(400);
    expect(away.get().on).toBe(false);
  });
});
