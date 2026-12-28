import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerLearnRoutes } from '../../src/api/learn';
import { useTempDirs } from '../helpers/temp';
import { DAY, learnRig } from '../learn/rig';

const tempDir = useTempDirs('taskmaster-api-learn-');
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

const WORDING = 'Never add a trailer.';
const rule = { slug: 'commit-style', kind: 'rule' as const, term: 'commit style', aliases: [], names: [], meaning: 'Commit messages are short.', not: null, examples: [], detail: null, scope: ['*'], priority: 0, related: [], sources: [], status: 'active' as const, createdAt: 0, updatedAt: 0, updatedBy: '' };

async function rig() {
  const r = learnRig(tempDir());
  const app = Fastify({ logger: false });
  registerLearnRoutes(app, { learner: r.learner, store: r.store });
  await app.ready();
  apps.push(app);
  const call = async (method: 'GET' | 'POST', url: string, body?: object) => {
    const response = await app.inject({ method, url, ...(body === undefined ? {} : { payload: body }) });
    return { status: response.statusCode, body: response.body === '' ? null : response.json() };
  };
  return { ...r, call };
}

describe('/api/learn', () => {
  it('lists the lessons with their quotes, the last run and whether one is running', async () => {
    const r = await rig();
    expect((await r.call('GET', '/api/learn')).body).toEqual({ lessons: [], lastRun: null, watermark: 0, running: false, enabled: true });
    r.session('a', ['use rebase please']);
    r.script.says.set('use rebase please', { match: 'new', wording: 'Use rebase.', standing: true });
    await r.learner.run();
    const { body } = await r.call('GET', '/api/learn');
    expect(body.lessons).toHaveLength(1);
    expect(body.lessons[0]).toMatchObject({ text: 'Use rebase.', status: 'proposed', observations: [{ quote: 'use rebase please', source: 'prompt', sessionId: 'a', standing: true }] });
    expect(body.lastRun).toMatchObject({ ok: true, candidates: 1, observed: 1, proposed: 1 });
  });

  it('starts a run and answers 202, then 409 while one is going', async () => {
    const r = await rig();
    r.session('a', ['one']);
    const started = await r.call('POST', '/api/learn/run');
    expect(started).toEqual({ status: 202, body: { started: true } });
    expect((await r.call('GET', '/api/learn')).body.running).toBe(true);
    expect((await r.call('POST', '/api/learn/run')).status).toBe(409);
    await new Promise((done) => setTimeout(done, 50));
    expect((await r.call('GET', '/api/learn')).body).toMatchObject({ running: false, lastRun: { ok: true } });
  });

  it('rejects a lesson as not a rule, and answers 404 and 409 for the wrong ones', async () => {
    const r = await rig();
    const lesson = r.store.create(WORDING, 'watching', null);
    expect((await r.call('POST', `/api/learn/lessons/${lesson.id}/reject`)).body).toMatchObject({ id: lesson.id, status: 'rejected' });
    expect((await r.call('POST', `/api/learn/lessons/${lesson.id}/reject`)).status).toBe(409);
    expect((await r.call('POST', '/api/learn/lessons/nope/reject')).status).toBe(404);
  });

  it('merges a lesson into an existing rule', async () => {
    const r = await rig();
    r.glossary.put(rule, 'meet');
    const lesson = r.store.create(WORDING, 'watching', null);
    expect((await r.call('POST', `/api/learn/lessons/${lesson.id}/merge`, {})).status).toBe(400);
    expect((await r.call('POST', `/api/learn/lessons/${lesson.id}/merge`, { slug: 'nope' })).status).toBe(400);
    const merged = await r.call('POST', `/api/learn/lessons/${lesson.id}/merge`, { slug: 'commit-style', meaning: 'Commit messages are short and have no trailer.' });
    expect(merged.status).toBe(201);
    expect(merged.body).toMatchObject({ slug: 'commit-style', lesson: lesson.id, meaning: 'Commit messages are short and have no trailer.' });
    expect((await r.call('POST', '/api/learn/lessons/nope/merge', { slug: 'commit-style' })).status).toBe(404);
  });

  it('gives the counts for a morning brief', async () => {
    const r = await rig();
    r.glossary.put(rule, 'meet');
    r.session('a', ['shorter commit', 'no trailer ever']);
    r.script.says.set('shorter commit', { match: 'rule', ref: 'commit-style' });
    r.script.says.set('no trailer ever', { match: 'new', wording: WORDING, standing: true });
    await r.learner.run();
    const { body } = await r.call('GET', `/api/learn/summary?since=${String(Date.now() - 365 * DAY)}`);
    expect(body).toMatchObject({ newProposals: 1, saidAgain: 1, open: 1, lastRun: { ok: true } });
  });
});
