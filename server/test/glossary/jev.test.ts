import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GlossaryEntry } from '@taskmaster/shared';
import { describe, expect, it, vi } from 'vitest';
import { jevJudge, readTypesafeKey, selectionState } from '../../src/glossary/jev';

const fixture = (name: string): any => JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'jev', name), 'utf8'));
const KEY = 'test-key-not-real';

function entry(slug: string, over: Partial<GlossaryEntry> = {}): GlossaryEntry {
  return {
    slug, kind: 'term', term: slug, aliases: [], names: [], meaning: `meaning of ${slug}`, not: null, examples: [], detail: null,
    scope: ['workspace'], priority: 0, related: [], sources: [], status: 'active', createdAt: 0, updatedAt: 0, updatedBy: '', ...over,
  };
}

const TERMS = [
  entry('find', {
    aliases: ['find task'], meaning: 'The v2 find-task API: claims the next open task.', not: 'Not a search.',
    examples: [{ say: 'why can he not find a task', infer: 'trace the v2 find path' }, { say: 'other', infer: 'other' }],
  }),
  entry('stage', { meaning: "One step of a queue's workflow." }),
];
const PROMPT = 'why can he not find a task for the new stage';

function fakeFetch(body: unknown, status = 200): { fetch: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (url: unknown, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  };
  return { fetch: impl as typeof fetch, calls };
}

describe('selectionState', () => {
  it('is the spec shape, pinned by the fixture', () => {
    const { state, questions } = selectionState('Backend/storefront-server', PROMPT, TERMS);
    const request = fixture('request.json');
    expect(state).toEqual(request.state);
    expect(Object.fromEntries(Object.entries(questions).map(([slug, instructions]) => [slug, { type: 'noul', instructions }]))).toEqual(request.questions);
  });
});

describe('jevJudge', () => {
  it('posts the request of the fixture with both headers and reads answers.<slug>.noul', async () => {
    const { fetch: f, calls } = fakeFetch(fixture('response.json'));
    const { state, questions } = selectionState('Backend/storefront-server', PROMPT, TERMS);
    const out = await jevJudge(KEY, 'jev-latest', f).noul(state, questions, 900);
    expect(out).toEqual({ probs: { find: 0.57, stage: 0.12 }, inputTokens: 7662, model: 'jev-1.14.0' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.headers).toEqual({
      Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'TypeSafe-Danger-Zone-Long-Context': 'true',
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(fixture('request.json'));
  });

  it('gives null input tokens when usage is absent', async () => {
    const { fetch: f } = fakeFetch({ model: 'm', answers: { a: { noul: 0.5 } } });
    expect((await jevJudge(KEY, 'jev-latest', f).noul({}, { a: 'q' }, 900)).inputTokens).toBeNull();
  });

  it.each([
    ['a non-2xx', 'x', 500],
    ['text that is not JSON', 'not json', 200],
    ['a missing slug', JSON.stringify({ model: 'm', answers: { a: { noul: 0.5 } } }), 200],
    ['a non-number', JSON.stringify({ model: 'm', answers: { a: { noul: 0.5 }, b: { noul: 'high' } } }), 200],
    ['a value above 1', JSON.stringify({ model: 'm', answers: { a: { noul: 0.5 }, b: { noul: 1.7 } } }), 200],
    ['a negative value', JSON.stringify({ model: 'm', answers: { a: { noul: 0.5 }, b: { noul: -0.1 } } }), 200],
  ])('throws on %s, without the key in the message', async (_name, body, status) => {
    const { fetch: f } = fakeFetch(body, status);
    const error = await jevJudge(KEY, 'jev-latest', f).noul({}, { a: 'q', b: 'q' }, 900).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(KEY);
  });

  it('throws when the network fails, without the key in the message', async () => {
    const f = vi.fn().mockRejectedValue(new Error(`boom Bearer ${KEY}`)) as unknown as typeof fetch;
    const error = await jevJudge(KEY, 'jev-latest', f).noul({}, { a: 'q' }, 900).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(KEY);
  });
});

describe('readTypesafeKey', () => {
  const missing = (): string => {
    throw new Error('ENOENT');
  };

  it('prefers the environment variable', () => {
    const read = vi.fn(() => 'file-key');
    expect(readTypesafeKey({ TYPESAFE_API_KEY: ' env-key ' }, '/home/x', read)).toBe('env-key');
    expect(read).not.toHaveBeenCalled();
  });

  it('trims the file and reads it under the home directory', () => {
    const read = vi.fn(() => 'file-key\n');
    expect(readTypesafeKey({}, '/home/x', read)).toBe('file-key');
    expect(read).toHaveBeenCalledWith('/home/x/.config/taskmaster/typesafe.key');
  });

  it('falls back to the key file under the old workbus name', () => {
    const read = vi.fn((path: string) => {
      if (path.includes('taskmaster')) throw new Error('ENOENT');
      return 'old-key\n';
    });
    expect(readTypesafeKey({}, '/home/x', read)).toBe('old-key');
  });

  it('gives null when there is neither, or the file is empty', () => {
    expect(readTypesafeKey({}, '/home/x', missing)).toBeNull();
    expect(readTypesafeKey({ TYPESAFE_API_KEY: '  ' }, '/home/x', () => '\n')).toBeNull();
  });
});

describe.skipIf(process.env.TASKMASTER_LIVE_JEV !== '1')('live Jev (opt-in)', () => {
  it('answers two terms in under 2 s', async () => {
    const { homedir } = await import('node:os');
    const key = readTypesafeKey(process.env, homedir());
    expect(key).not.toBeNull();
    const { state, questions } = selectionState('Backend/storefront-server', PROMPT, TERMS);
    const started = Date.now();
    const out = await jevJudge(key ?? '', 'jev-latest').noul(state, questions, 1900);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(Object.keys(out.probs).sort()).toEqual(['find', 'stage']);
  });
});
