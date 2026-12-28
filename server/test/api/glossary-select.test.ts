import { join } from 'node:path';
import type { GlossaryEntry } from '@taskmaster/shared';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerGlossaryRoutes } from '../../src/api/glossary';
import type { Judge } from '../../src/glossary/jev';
import { GlossarySelector } from '../../src/glossary/select';
import { GlossaryStore } from '../../src/store/glossary';
import { KbStore } from '../../src/store/kb';
import { Ledger } from '../../src/store/ledger';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-api-select-');
const WORKSPACE = '/Users/meet/workspace';
const apps: { close(): Promise<unknown> }[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

function entry(slug: string): GlossaryEntry {
  return {
    slug, kind: 'term', term: slug, aliases: [], names: [], meaning: `meaning of ${slug}`, not: null, examples: [], detail: null,
    scope: ['workspace'], priority: 0, related: [], sources: [], status: 'active', createdAt: 0, updatedAt: 0, updatedBy: '',
  };
}

async function rig() {
  const dir = tempDir();
  const ledger = new Ledger(join(dir, 'ledger'));
  const glossary = new GlossaryStore({ dir: join(dir, 'glossary'), ledger, workspaceRoot: WORKSPACE });
  const kb = new KbStore({ dir: join(dir, 'kb'), ledger, glossary });
  glossary.load();
  kb.load();
  glossary.put(entry('find'), 't');
  glossary.put(entry('stage'), 't');
  const noul = vi.fn((_s: unknown, questions: Record<string, string>) =>
    Promise.resolve({ probs: Object.fromEntries(Object.keys(questions).map((slug) => [slug, slug === 'stage' ? 0.8 : 0])), inputTokens: 5, model: 'm' }));
  const selector = new GlossarySelector({
    glossary, judge: { noul } as unknown as Judge, ledger, workspaceRoot: WORKSPACE,
    config: { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 },
  });
  const app = Fastify({ logger: false });
  registerGlossaryRoutes(app, { glossary, kb, selector });
  await app.ready();
  apps.push(app);
  const call = async (method: 'GET' | 'POST', url: string, body?: unknown) => {
    const response = await app.inject({ method, url, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: response.statusCode, body: response.body === '' ? null : response.json() };
  };
  return { call, ledger, noul };
}

describe('POST /api/glossary/select', () => {
  it('maps the hook body and answers { text, picked, source, ms }', async () => {
    const r = await rig();
    const out = await r.call('POST', '/api/glossary/select', {
      session_id: 's1', agent_id: null, agent_type: null, cwd: `${WORKSPACE}/Backend/x`, prompt: 'why can he not find it', mode: 'prompt',
    });
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ text: '## Terms for this prompt\n- **find**: meaning of find\n- **stage**: meaning of stage', picked: ['find', 'stage'], source: 'jev', ms: expect.any(Number) });
    const row = r.ledger.query({ event: 'glossary.selected' })[0];
    expect(row).toMatchObject({ sessionId: 's1', repo: 'Backend/x' });
  });

  it('answers 400 for a body without a session id', async () => {
    const r = await rig();
    expect((await r.call('POST', '/api/glossary/select', { prompt: 'x' })).status).toBe(400);
  });
});

describe('selections routes', () => {
  it('lists selections, and marks one missed', async () => {
    const r = await rig();
    await r.call('POST', '/api/glossary/select', { session_id: 's1', cwd: `${WORKSPACE}/Backend/x`, prompt: 'hello', mode: 'prompt' });
    const listed = await r.call('GET', '/api/glossary/selections?limit=5');
    expect(listed.body).toHaveLength(1);
    const id = listed.body[0].id;
    expect((await r.call('POST', `/api/glossary/selections/${id}/missed`, { slug: 'find' })).status).toBe(204);
    expect((await r.call('GET', '/api/glossary/selections')).body[0].missed).toEqual(['find']);
    expect((await r.call('POST', `/api/glossary/selections/${id}/missed`, {})).status).toBe(400);
  });

  it('answers 404 for an unknown selection', async () => {
    const r = await rig();
    expect((await r.call('POST', '/api/glossary/selections/nope/missed', { slug: 'find' })).status).toBe(404);
  });
});
