import type { AutopilotRun } from '@taskmaster/shared';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { registerAutopilotRoutes } from '../../src/api/autopilot';

const run = { key: 'AS-657', stage: 'building' } as unknown as AutopilotRun;

async function rig(over: Record<string, unknown> = {}) {
  const autopilot = {
    view: vi.fn((key: string, hold?: boolean) => ({ run: key === 'AS-657' ? run : null, brief: `brief hold=${String(hold)}`, holdDefault: false })),
    start: vi.fn(async () => ({ run })),
    answer: vi.fn(async () => run),
    ...over,
  };
  const app = Fastify();
  registerAutopilotRoutes(app, { autopilot: autopilot as never, config: { boardUrl: 'http://localhost:4242' } });
  await app.ready();
  const send = async (method: 'GET' | 'POST', url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method, url, payload: payload as never, headers });
    return { status: r.statusCode, body: r.json() };
  };
  return { autopilot, send };
}

describe('GET /api/autopilot/:key', () => {
  it('passes hold 0 and 1 to the view', async () => {
    const r = await rig();
    expect((await r.send('GET', '/api/autopilot/AS-657?hold=1')).body.brief).toBe('brief hold=true');
    expect((await r.send('GET', '/api/autopilot/AS-657?hold=0')).body.brief).toBe('brief hold=false');
    expect((await r.send('GET', '/api/autopilot/AS-657')).body.brief).toBe('brief hold=undefined');
  });

  it('rejects a key that is not AS-n and a foreign origin', async () => {
    const r = await rig();
    expect((await r.send('GET', '/api/autopilot/foo')).status).toBe(400);
    expect((await r.send('GET', '/api/autopilot/AS-657', undefined, { origin: 'http://evil.test' })).status).toBe(403);
  });
});

describe('POST /api/autopilot/:key/start', () => {
  it('answers 201 with the run', async () => {
    const r = await rig();
    const res = await r.send('POST', '/api/autopilot/AS-657/start', { hold: true });
    expect(res.status).toBe(201);
    expect(res.body.key).toBe('AS-657');
    expect(r.autopilot.start).toHaveBeenCalledWith('AS-657', true);
  });

  it('answers 400 when hold is not a boolean or the key is bad', async () => {
    const r = await rig();
    expect((await r.send('POST', '/api/autopilot/AS-657/start', { hold: 'yes' })).status).toBe(400);
    expect((await r.send('POST', '/api/autopilot/AS-657/start', {})).status).toBe(400);
    expect((await r.send('POST', '/api/autopilot/nope/start', { hold: true })).status).toBe(400);
    expect(r.autopilot.start).not.toHaveBeenCalled();
  });

  it('answers 409 with the failed checks', async () => {
    const checks = [{ name: 'jira', ok: false, detail: 'x' }];
    const r = await rig({ start: vi.fn(async () => ({ checks })) });
    const res = await r.send('POST', '/api/autopilot/AS-657/start', { hold: false });
    expect(res).toEqual({ status: 409, body: { error: 'checks failed', checks } });
  });

  it('answers 409 when the ticket is already on autopilot', async () => {
    const r = await rig({ start: vi.fn(async () => { throw new Error('already on autopilot'); }) });
    const res = await r.send('POST', '/api/autopilot/AS-657/start', { hold: false });
    expect(res).toEqual({ status: 409, body: { error: 'already on autopilot' } });
  });
});

describe('POST /api/autopilot/:key/answer', () => {
  const url = '/api/autopilot/AS-657/answer';

  it('passes a valid answer to the engine and returns the run', async () => {
    const r = await rig();
    const answers = [
      { action: 'release' }, { action: 'sendBack', note: 'redo' }, { action: 'takeOver' }, { action: 'fix', picked: ['a'] },
      { action: 'fixNone' }, { action: 'rerunCriteria' }, { action: 'reply', text: 'go' }, { action: 'takeOff' }, { action: 'dismiss' },
    ];
    for (const answer of answers) {
      const res = await r.send('POST', url, answer);
      expect(res.status).toBe(200);
      expect(r.autopilot.answer).toHaveBeenLastCalledWith('AS-657', answer);
    }
  });

  it('answers 400 for a malformed body', async () => {
    const r = await rig();
    const bodies: unknown[] = [
      {}, { action: 'nope' }, { action: 'sendBack' }, { action: 'sendBack', note: 5 }, { action: 'reply', text: 'x'.repeat(20_001) },
      { action: 'reply' }, { action: 'fix' }, { action: 'fix', picked: [] }, { action: 'fix', picked: [1] }, { action: 'fix', picked: [''] }, { action: 'fix', picked: 'a' },
    ];
    for (const body of bodies) expect((await r.send('POST', url, body)).status, JSON.stringify(body)).toBe(400);
    expect((await r.send('POST', '/api/autopilot/x/answer', { action: 'release' })).status).toBe(400);
    expect(r.autopilot.answer).not.toHaveBeenCalled();
  });

  it('answers 404 with no run for the key', async () => {
    const r = await rig();
    expect((await r.send('POST', '/api/autopilot/AS-1/answer', { action: 'release' })).status).toBe(404);
    expect(r.autopilot.answer).not.toHaveBeenCalled();
  });

  it('answers 409 when the engine throws', async () => {
    const r = await rig({ answer: vi.fn(async () => { throw new Error('no card'); }) });
    expect(await r.send('POST', url, { action: 'release' })).toEqual({ status: 409, body: { error: 'no card' } });
  });
});
