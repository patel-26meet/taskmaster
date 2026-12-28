import type { GlossaryEntry } from '@taskmaster/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { DataRig } from '../helpers/stores';
import { dataRig } from '../helpers/stores';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-api-glossary-');
const rigs: DataRig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.app.close();
});

async function rig(): Promise<DataRig> {
  const made = await dataRig(tempDir(), tempDir());
  rigs.push(made);
  return made;
}

function entry(slug: string, over: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    slug, kind: 'term', term: slug, aliases: [], names: [], meaning: `meaning of ${slug}`, not: null, examples: [], detail: null,
    scope: ['workspace'], priority: 0, related: [], sources: [], status: 'active', createdAt: 0, updatedAt: 0, updatedBy: '', ...over,
  };
}

const proposal = (slug: string) => {
  const { status: _status, ...fields } = entry(slug);
  return { ...fields, proposedBy: { sessionId: 's1', repo: 'Backend/x', agentType: null, model: null }, evidence: 'Meet said so' };
};

describe('/api/glossary', () => {
  it('saves, reads, lists and retires an entry', async () => {
    const r = await rig();
    const saved = await r.call('PUT', '/api/glossary/zip-root', entry('zip-root', { scope: ['Backend/x'] }));
    expect(saved.status).toBe(200);
    expect(saved.body.updatedBy).toBe('board');
    expect((await r.call('GET', '/api/glossary/zip-root')).body.term).toBe('zip-root');
    await r.call('PUT', '/api/glossary/other', entry('other', { kind: 'rule' }));

    const all = await r.call('GET', '/api/glossary');
    expect(all.body.entries.map((item: GlossaryEntry) => item.slug)).toEqual(['other', 'zip-root']);
    expect(all.body.invalid).toEqual([]);
    expect((await r.call('GET', '/api/glossary?kind=rule')).body.entries).toHaveLength(1);
    expect((await r.call('GET', '/api/glossary?repo=Frontend/y')).body.entries.map((item: GlossaryEntry) => item.slug)).toEqual(['other']);
    expect((await r.call('GET', '/api/glossary?repo=outside')).body.entries).toEqual([]);

    const retired = await r.call('DELETE', '/api/glossary/zip-root');
    expect(retired.body.status).toBe('retired');
    expect((await r.call('GET', '/api/glossary')).body.entries).toHaveLength(1);
    expect((await r.call('GET', '/api/glossary?includeRetired=true')).body.entries).toHaveLength(2);
  });

  it('answers 400 for a bad entry, kind, or slug mismatch, and 404 for an unknown slug', async () => {
    const r = await rig();
    const bad = await r.call('PUT', '/api/glossary/x', { ...entry('x'), meaning: '' });
    expect(bad).toEqual({ status: 400, body: { error: 'missing meaning' } });
    expect((await r.call('PUT', '/api/glossary/x', entry('y'))).status).toBe(400);
    expect((await r.call('GET', '/api/glossary?kind=nope')).status).toBe(400);
    expect((await r.call('GET', '/api/glossary/missing')).status).toBe(404);
    expect((await r.call('DELETE', '/api/glossary/missing')).status).toBe(404);
  });

  it('proposes, lists, approves with edits and rejects', async () => {
    const r = await rig();
    const first = await r.call('POST', '/api/glossary/proposals', proposal('alpha'));
    expect(first.status).toBe(201);
    const second = await r.call('POST', '/api/glossary/proposals', proposal('beta'));
    expect((await r.call('GET', '/api/glossary/proposals')).body).toHaveLength(2);

    const approved = await r.call('POST', `/api/glossary/proposals/${first.body.file as string}/approve`, { edits: { meaning: 'edited' } });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ slug: 'alpha', meaning: 'edited', status: 'active' });
    expect((await r.call('POST', `/api/glossary/proposals/${second.body.file as string}/reject`, { reason: 'no' })).status).toBe(204);
    expect((await r.call('GET', '/api/glossary/proposals')).body).toEqual([]);
    expect(r.ledger.query({}).map((row) => row.event).sort()).toEqual(['glossary.approved', 'glossary.proposed', 'glossary.proposed', 'glossary.rejected']);
  });

  it('answers 400 for a bad proposal or bad edits and 404 for a missing file', async () => {
    const r = await rig();
    expect((await r.call('POST', '/api/glossary/proposals', { slug: 'x' })).status).toBe(400);
    expect((await r.call('POST', '/api/glossary/proposals/nope.json/approve', {})).status).toBe(404);
    expect((await r.call('POST', '/api/glossary/proposals/nope.json/reject', {})).status).toBe(404);
    const made = await r.call('POST', '/api/glossary/proposals', proposal('alpha'));
    const file = made.body.file as string;
    expect((await r.call('POST', `/api/glossary/proposals/${file}/approve`, { edits: { meaning: '' } })).status).toBe(400);
    expect((await r.call('GET', '/api/glossary/proposals')).body).toHaveLength(1);
  });

  it('renders for a repo, for outside and for all, with the kb hint once the kb has an index', async () => {
    const r = await rig();
    await r.call('PUT', '/api/glossary/zip-root', entry('zip-root', { scope: ['Backend/x'], priority: 2 }));
    expect((await r.call('GET', '/api/glossary/render?repo=Backend/x')).body.block).not.toContain('Knowledge base');
    await r.call('POST', '/api/kb', { title: 'Zip it', kind: 'fact', when: { repos: ['*'], moment: null }, body: 'b', why: null, verify: null, tags: [], createdBy: { sessionId: null, repo: null, agentType: null, model: null } });
    const render = await r.call('GET', '/api/glossary/render?repo=Backend/x');
    expect(render.status).toBe(200);
    expect(render.body.included).toEqual(['zip-root']);
    expect(render.body.block).toContain('## Knowledge base');
    expect((await r.call('GET', '/api/glossary/render')).status).toBe(400);
    const outside = await r.call('GET', '/api/glossary/render?repo=outside');
    expect(outside.body.included).toEqual([]);
    const everything = await r.call('GET', '/api/glossary/render/all');
    expect(everything.body.map((item: { repo: string }) => item.repo)).toEqual(['.', 'Backend/x', '']);
  });

  it('tries a sentence', async () => {
    const r = await rig();
    await r.call('PUT', '/api/glossary/zip-root', entry('zip-root', { term: 'zip root', scope: ['*'] }));
    const found = await r.call('GET', `/api/glossary/try?repo=workspace&text=${encodeURIComponent('fix the zip root')}`);
    expect(found.body).toHaveLength(1);
    expect(found.body[0]).toMatchObject({ slug: 'zip-root' });
    expect((await r.call('GET', '/api/glossary/try?text=x')).status).toBe(400);
  });
});

describe('block cost routes', () => {
  it('costs every proposal, one proposal, and an entry body', async () => {
    const r = await rig();
    await r.call('PUT', '/api/glossary/a-rule', entry('a-rule', { kind: 'rule', scope: ['Backend/x'] }));
    const file = (await r.call('POST', '/api/glossary/proposals', { ...proposal('p-rule'), kind: 'rule', scope: ['Backend/x'] })).body.file as string;

    const all = await r.call('GET', '/api/glossary/proposals/costs');
    expect(Object.keys(all.body)).toEqual([file]);
    expect(all.body[file][0]).toMatchObject({ repo: 'Backend/x', fits: true, pushedOut: [] });
    expect(all.body[file][0].after).toBeGreaterThan(all.body[file][0].before);
    expect((await r.call('GET', `/api/glossary/proposals/${file}/cost`)).body).toEqual(all.body[file]);
    expect((await r.call('GET', '/api/glossary/proposals/nope-01/cost')).status).toBe(404);

    const body = await r.call('POST', '/api/glossary/cost', { entry: entry('new-rule', { kind: 'rule', scope: ['Backend/x'] }) });
    expect(body.body[0].repo).toBe('Backend/x');
    expect((await r.call('POST', '/api/glossary/cost', { entry: { slug: 'x' } })).status).toBe(400);
  });

  it('lists the rules of a repo longest first', async () => {
    const r = await rig();
    await r.call('PUT', '/api/glossary/short', entry('short', { kind: 'rule', meaning: 'a', scope: ['Backend/x'] }));
    await r.call('PUT', '/api/glossary/long', entry('long', { kind: 'rule', meaning: 'a'.repeat(80), scope: ['Backend/x'] }));
    const sizes = await r.call('GET', '/api/glossary/render/rules?repo=Backend/x');
    expect(sizes.body.map((size: { slug: string }) => size.slug)).toEqual(['long', 'short']);
    expect((await r.call('GET', '/api/glossary/render/rules')).status).toBe(400);
  });
});
