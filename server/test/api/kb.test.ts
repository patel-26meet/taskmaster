import { afterEach, describe, expect, it } from 'vitest';
import type { DataRig } from '../helpers/stores';
import { dataRig } from '../helpers/stores';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-api-kb-');
const rigs: DataRig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.app.close();
});

async function rig(): Promise<DataRig> {
  const made = await dataRig(tempDir(), tempDir());
  rigs.push(made);
  return made;
}

const note = (over: Record<string, unknown> = {}) => ({
  title: 'Zip the build, not the folder', kind: 'gotcha', when: { repos: ['Backend/pipelines'], moment: null },
  body: 'Zip contents\nnot the folder.', why: 'The handler nests one level down.', verify: null, tags: ['zip-root'],
  createdBy: { sessionId: 's1', repo: 'Backend/pipelines', agentType: null, model: null }, ...over,
});

describe('/api/kb', () => {
  it('adds, reads, updates, confirms and retires a note', async () => {
    const r = await rig();
    const added = await r.call('POST', '/api/kb', note());
    expect(added.status).toBe(201);
    const id = added.body.id as string;
    expect((await r.call('GET', `/api/kb/${id}`)).body.title).toBe(note().title);

    const updated = await r.call('PATCH', `/api/kb/${id}`, { title: 'Zip contents only', id: 'ignored', status: 'retired' });
    expect(updated.body).toMatchObject({ id, title: 'Zip contents only', status: 'active' });
    const confirmed = await r.call('POST', `/api/kb/${id}/confirm`, { sessionId: 's2' });
    expect(confirmed.body.confirmations).toHaveLength(1);
    expect((await r.call('POST', `/api/kb/${id}/retire`)).body.status).toBe('retired');
    expect(r.ledger.query({}).map((row) => row.event).sort()).toEqual(['kb.confirmed', 'kb.retired', 'kb.updated', 'kb.written']);
  });

  it('lists with filters and gives the stale line', async () => {
    const r = await rig();
    await r.call('POST', '/api/kb', note());
    const other = await r.call('POST', '/api/kb', note({ title: 'Fact about frontend', kind: 'fact', when: { repos: ['Frontend/y'], moment: null } }));
    await r.call('POST', `/api/kb/${other.body.id as string}/retire`);

    const all = await r.call('GET', '/api/kb');
    expect(all.body.notes).toHaveLength(2);
    expect(all.body.invalid).toEqual([]);
    expect(all.body.staleBefore).toBeLessThan(Date.now());
    expect((await r.call('GET', '/api/kb?kind=fact')).body.notes).toHaveLength(1);
    expect((await r.call('GET', '/api/kb?status=active')).body.notes).toHaveLength(1);
    expect((await r.call('GET', '/api/kb?repo=Backend/pipelines')).body.notes).toHaveLength(1);
    expect((await r.call('GET', '/api/kb?repo=outside')).body.notes).toHaveLength(0);
    expect((await r.call('GET', `/api/kb?since=${String(Date.now() + 60_000)}`)).body.notes).toHaveLength(0);
    expect((await r.call('GET', '/api/kb?kind=nope')).status).toBe(400);
    expect((await r.call('GET', '/api/kb?status=nope')).status).toBe(400);
  });

  it('searches and serves the index, ahead of /:id', async () => {
    const r = await rig();
    const added = await r.call('POST', '/api/kb', note());
    const hits = await r.call('GET', '/api/kb/search?q=zip&repo=Backend/pipelines&limit=5');
    expect(hits.body.map((hit: { note: { id: string } }) => hit.note.id)).toEqual([added.body.id]);
    expect((await r.call('GET', '/api/kb/search?q=zip&repo=Frontend/y')).body).toEqual([]);
    const index = await r.call('GET', '/api/kb/index');
    expect(index.body).toMatchObject({ v: 1 });
    expect(index.body.notes.map((entry: { id: string }) => entry.id)).toEqual([added.body.id]);
  });

  it('answers 400 for a bad note or patch and 404 for an unknown id', async () => {
    const r = await rig();
    expect((await r.call('POST', '/api/kb', note({ title: '' }))).status).toBe(400);
    expect((await r.call('POST', '/api/kb', note({ kind: 'nope' }))).status).toBe(400);
    expect((await r.call('POST', '/api/kb', [1])).status).toBe(400);
    const added = await r.call('POST', '/api/kb', note());
    const patched = await r.call('PATCH', `/api/kb/${added.body.id as string}`, { title: '' });
    expect(patched.status).toBe(400);
    expect(typeof patched.body.error).toBe('string');
    for (const [method, url] of [['GET', '/api/kb/nope'], ['PATCH', '/api/kb/nope'], ['POST', '/api/kb/nope/confirm'], ['POST', '/api/kb/nope/retire'], ['POST', '/api/kb/nope/promote']] as const) {
      expect((await r.call(method, url, {})).status, url).toBe(404);
    }
  });

  it('promotes a note to a glossary proposal, and answers 409 for a second promotion or a taken slug', async () => {
    const r = await rig();
    const added = await r.call('POST', '/api/kb', note());
    const id = added.body.id as string;
    const promoted = await r.call('POST', `/api/kb/${id}/promote`);
    expect(promoted.status).toBe(200);
    expect(promoted.body).toMatchObject({ slug: 'zip-the-build-not-the-folder', status: 'proposed' });
    expect((await r.call('GET', '/api/glossary/proposals')).body).toHaveLength(1);
    expect((await r.call('POST', `/api/kb/${id}/promote`)).status).toBe(409);

    const taken = await r.call('POST', '/api/kb', note({ title: 'Taken' }));
    await r.call('PUT', '/api/glossary/taken', { ...promoted.body, slug: 'taken', status: 'active', term: 'taken' });
    expect((await r.call('POST', `/api/kb/${taken.body.id as string}/promote`)).status).toBe(409);

    const retired = await r.call('POST', '/api/kb', note({ title: 'Gone' }));
    await r.call('POST', `/api/kb/${retired.body.id as string}/retire`);
    expect((await r.call('POST', `/api/kb/${retired.body.id as string}/promote`)).status).toBe(409);
  });
});

describe('/api/kb/scorecard', () => {
  it('serves shown, opened and confirmed per note, ahead of /:id', async () => {
    const r = await rig();
    const id = (await r.call('POST', '/api/kb', note())).body.id as string;
    const row = (event: string, payload: Record<string, unknown>) => r.ledger.append({ event, sessionId: 's9', repo: null, agentId: null, agentType: null, cliVersion: null, payload });
    row('kb.surfaced', { note_ids: [id] });
    row('hook.PreToolUse', { tool_name: 'Bash', tool_input: { command: `node taskmaster.js kb get ${id}` } });
    await r.call('POST', `/api/kb/${id}/confirm`, { sessionId: 's2' });

    const answer = await r.call('GET', '/api/kb/scorecard');
    expect(answer.status).toBe(200);
    expect(answer.body.scores).toEqual([expect.objectContaining({ id, shown: 1, opened: 1, confirmed: 1, flags: ['used'] })]);
  });
});
