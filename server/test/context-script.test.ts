import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GlossaryEntry, KbIndex } from '@taskmaster/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CAP, renderBlock, renderEntryLine } from '../src/glossary/render';
import { wordIn } from '../src/glossary/select';
import { parseEntry } from '../src/glossary/validate';
import { kbHint, queryWords, repoMatches, STOPWORDS, surface } from '../src/kb/search';
import { NOT_A_PROMPT } from '../src/sources/transcript';

// These tests run the real hook script with python3 -I -S, as Claude Code does, against the fixtures of the TypeScript renderer.

const SCRIPT = fileURLToPath(new URL('../../hooks/taskmaster_context.py', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/glossary', import.meta.url));
const WORKSPACE = '/Users/meet/workspace';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

interface RunResult { code: number | null; stdout: string; stderr: string; ms: number; }

async function spawnPython(args: string[], stdin: string, env: Record<string, string | undefined>): Promise<RunResult> {
  const { TASKMASTER_DISABLE: _disable, TASKMASTER_PORT: _port, ...rest } = process.env;
  const started = performance.now();
  const child = spawn('python3', args, { env: { ...rest, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  child.stdin.on('error', () => undefined);
  child.stdin.end(stdin);
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr, ms: performance.now() - started };
}

async function deadPort(): Promise<number> {
  const server = createTcpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

let dead = 0;
async function runHook(
  glossary: string, mode: string, input: unknown, env: Record<string, string | undefined> = {}, workspace = WORKSPACE, kb?: string,
): Promise<RunResult> {
  if (dead === 0) dead = await deadPort();
  const stdin = typeof input === 'string' ? input : JSON.stringify(input);
  const args = ['-I', '-S', SCRIPT, '--glossary', glossary, '--kb', kb ?? join(glossary, 'no-kb'), '--workspace', workspace, mode];
  return spawnPython(args, stdin, { TASKMASTER_PORT: String(dead), ...env });
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'taskmaster-context-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function entriesIn(dir: string): GlossaryEntry[] {
  return readdirSync(join(FIXTURES, dir)).sort().map((file) => {
    const parsed = parseEntry(JSON.parse(readFileSync(join(FIXTURES, dir, file), 'utf8')), file);
    if ('error' in parsed) throw new Error(parsed.error);
    return parsed.entry;
  });
}

const ENTRIES = join(FIXTURES, 'entries');
const cases = JSON.parse(readFileSync(join(FIXTURES, 'cases.json'), 'utf8')) as
  { file: string; repo: string | null; kb: string | null; entries: string | null; overCap: boolean }[];

function sessionStart(repo: string | null, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const cwd = repo === null ? '/Users/meet/elsewhere' : repo === '.' ? WORKSPACE : `${WORKSPACE}/${repo}`;
  return { cwd, hook_event_name: 'SessionStart', source: 'startup', session_id: 's1', ...extra };
}

/** Calls the script's own functions (the script is loaded by path, its main not run), with a kb hint. */
async function renderDirect(entriesDir: string | null, repo: string | null, kb: string | null) {
  const dir = entriesDir === null ? tempDir() : join(FIXTURES, entriesDir);
  const code = [
    'import json, runpy, sys',
    'm = runpy.run_path(sys.argv[1], run_name="context_under_test")',
    'args = json.loads(sys.stdin.read())',
    'entries, invalid = m["read_entries"](args["dir"])',
    'block, included, omitted = m["render"](entries, args["repo"], args["kb"])',
    'print(json.dumps({"block": block, "included": included, "omitted": omitted, "invalid": invalid}))',
  ].join('\n');
  const result = await spawnPython(['-I', '-S', '-c', code, SCRIPT], JSON.stringify({ dir, repo, kb }), {});
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout) as { block: string; included: string[]; omitted: string[]; invalid: string[] };
}

describe('taskmaster_context.py parity with the TypeScript renderer', () => {
  it.each(cases)('renders $file ($entries, $repo, kb $kb) byte for byte', async ({ file, repo, kb, entries, overCap }) => {
    const expected = readFileSync(join(FIXTURES, file), 'utf8');
    const direct = await renderDirect(entries, repo, kb);
    expect(direct.block).toBe(expected);
    expect(direct.invalid).toEqual([]);
    expect(direct.omitted.length > 0 || expected.length > CAP).toBe(overCap);
    if (entries === null) return;
    if (kb === null) {   // the script reads its kb section from its own --kb dir
      const run = await runHook(join(FIXTURES, entries), 'SessionStart', sessionStart(repo));
      expect(run.stderr).toBe('');
      expect(run.stdout).toBe(expected);
    }
  });

  it('prints every entry line, for every repo, as renderEntryLine does (the fallback prints terms the start block leaves out)', async () => {
    const repos = [null, '.', 'Backend/pipelines', 'Backend/pipelines/x', 'Frontend/web', 'tools'];
    const code = [
      'import json, runpy, sys',
      'm = runpy.run_path(sys.argv[1], run_name="context_under_test")',
      'args = json.loads(sys.stdin.read())',
      'entries, invalid = m["read_entries"](args["dir"])',
      'print(json.dumps({e["slug"]: [m["entry_line"](e, repo) for repo in args["repos"]] for e in entries}))',
    ].join('\n');
    const result = await spawnPython(['-I', '-S', '-c', code, SCRIPT], JSON.stringify({ dir: ENTRIES, repos }), {});
    expect(result.stderr).toBe('');
    const lines = JSON.parse(result.stdout) as Record<string, string[]>;
    const entries = entriesIn('entries');
    expect(Object.keys(lines).sort()).toEqual(entries.map((entry) => entry.slug).sort());
    for (const entry of entries) expect(lines[entry.slug]).toEqual(repos.map((repo) => renderEntryLine(entry, repo)));
  });

  it('counts UTF-16 code units: the astral fixture entry is posted with the TS byte count, not the code point count', async () => {
    const capture = await captureServer();
    const run = await runHook(ENTRIES, 'SessionStart', sessionStart('.'), { TASKMASTER_PORT: String(capture.port) });
    const ts = renderBlock(entriesIn('entries'), '.', null);
    expect([...ts.block].length).toBeLessThan(ts.block.length);
    expect(run.stdout).toBe(ts.block);
    await capture.waitFor(1);
    const body = JSON.parse(capture.requests[0]?.body ?? '{}') as { payload: { bytes: number } };
    expect(body.payload.bytes).toBe(ts.bytes);
  });
});

describe('taskmaster_context.py modes', () => {
  it('SubagentStart wraps the same block in the additionalContext shape', async () => {
    const expected = readFileSync(join(FIXTURES, 'expected-Backend__pipelines.txt'), 'utf8');
    const run = await runHook(ENTRIES, 'SubagentStart', { ...sessionStart('Backend/pipelines'), hook_event_name: 'SubagentStart', agent_type: 'Explore', agent_id: 'a1' });
    expect(run.stderr).toBe('');
    expect(JSON.parse(run.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: expected } });
  });

  it('prints nothing for a forked agent or a forked session', async () => {
    const agent = await runHook(ENTRIES, 'SubagentStart', { ...sessionStart('.'), agent_type: 'fork' });
    const session = await runHook(ENTRIES, 'SessionStart', sessionStart('.', { source: 'fork' }));
    for (const run of [agent, session]) {
      expect(run).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
  });

  it('prints nothing, not even a JSON wrapper, when nothing renders', async () => {
    const empty = tempDir();
    const sub = await runHook(empty, 'SubagentStart', { ...sessionStart('.'), agent_type: 'Explore' });
    const start = await runHook(empty, 'SessionStart', sessionStart('.'));
    for (const run of [sub, start]) expect(run).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });
});

describe('taskmaster_context.py never gets in the way', () => {
  it('is quiet and exits 0 for a missing dir, an unreadable file, bad stdin, and TASKMASTER_DISABLE=1', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'unreadable.json'), JSON.stringify({ slug: 'unreadable', term: 'unreadable', meaning: 'm' }));
    chmodSync(join(dir, 'unreadable.json'), 0o000);
    writeFileSync(join(dir, 'fine.json'), JSON.stringify({ slug: 'fine', term: 'fine', meaning: 'A fine one.', priority: 2 }));
    const runs = [
      await runHook(join(dir, 'missing'), 'SessionStart', sessionStart('.')),
      await runHook(dir, 'SessionStart', 'this is not json'),
      await runHook(dir, 'SessionStart', ''),
      await runHook(dir, 'SessionStart', '[1, 2]'),
      await runHook(ENTRIES, 'SessionStart', sessionStart('.'), { TASKMASTER_DISABLE: '1' }),
    ];
    for (const run of runs) expect(run).toMatchObject({ code: 0, stdout: '', stderr: '' });
    const unreadable = await runHook(dir, 'SessionStart', sessionStart('.'));
    expect(unreadable.stderr).toBe('');
    expect(unreadable.stdout).toContain('**fine**: A fine one.');
  });

  it('skips an invalid entry among valid ones without a word on stderr', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'good.json'), JSON.stringify({ slug: 'good', term: 'good', meaning: 'Fine.', priority: 2 }));
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ slug: 'other', term: 'bad', meaning: 'Wrong slug.' }));
    writeFileSync(join(dir, 'broken.json'), '{ nope');
    mkdirSync(join(dir, 'sub.json'));
    const run = await runHook(dir, 'SessionStart', sessionStart('.'));
    expect(run).toMatchObject({ code: 0, stderr: '' });
    expect(run.stdout).toContain('**good**: Fine.');
    expect(run.stdout).not.toContain('Wrong slug');
    expect(run.stdout).toContain('for the workspace root');
  });

  it('gives a session outside the workspace only the * entries', async () => {
    const run = await runHook(ENTRIES, 'SessionStart', sessionStart(null));
    expect(run.stdout).toBe(readFileSync(join(FIXTURES, 'outside.txt'), 'utf8'));
    expect(run.stdout).toContain('for sessions outside the workspace');
  });

  it('keeps the cut fixture under the cap, with the marker', async () => {
    const run = await runHook(join(FIXTURES, 'entries-cut'), 'SessionStart', sessionStart('.'));
    expect(run.stdout.length).toBeLessThan(9_500);
    expect(run.stdout).toContain('[taskmaster: 10 entries omitted; the board shows which]');
  });
});

interface Capture { port: number; requests: { url: string | undefined; body: string }[]; waitFor: (count: number) => Promise<void>; }

async function captureServer(): Promise<Capture> {
  const requests: Capture['requests'] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      res.statusCode = 204;
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });
  const waitFor = async (count: number): Promise<void> => {
    for (let i = 0; i < 100 && requests.length < count; i += 1) await new Promise((done) => setTimeout(done, 20));
  };
  return { port: (server.address() as AddressInfo).port, requests, waitFor };
}

describe('taskmaster_context.py glossary.injected post', () => {
  it('reaches the server with the slugs and the bytes', async () => {
    const capture = await captureServer();
    const expected = readFileSync(join(FIXTURES, 'expected-tools.txt'), 'utf8');
    const input = { ...sessionStart('tools', { session_id: 's9' }), agent_id: 'a1', agent_type: 'Explore' };
    const run = await runHook(ENTRIES, 'SessionStart', input, { TASKMASTER_PORT: String(capture.port) });
    expect(run.stdout).toBe(expected);
    await capture.waitFor(1);
    expect(capture.requests).toHaveLength(1);
    expect(capture.requests[0]?.url).toBe('/api/hook');
    const sent = JSON.parse(capture.requests[0]?.body ?? '{}') as { event: string; payload: Record<string, unknown> };
    const ts = renderBlock(entriesIn('entries'), 'tools', null);
    expect(sent.event).toBe('glossary.injected');
    expect(sent.payload).toEqual({
      session_id: 's9', cwd: `${WORKSPACE}/tools`, repo: 'tools', agent_id: 'a1', agent_type: 'Explore',
      slugs: ts.included, bytes: ts.bytes, mode: 'SessionStart', source: 'startup',
    });
  });

  it('changes nothing on stdout when the port is dead', async () => {
    const expected = readFileSync(join(FIXTURES, 'expected-tools.txt'), 'utf8');
    const run = await runHook(ENTRIES, 'SessionStart', sessionStart('tools'));
    expect(run).toMatchObject({ code: 0, stdout: expected, stderr: '' });
  });
});

const median = (values: number[]): number => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/** The median of ten runs of `run` above the median of a bare interpreter measured in the same loop, so a loaded machine does not fail the budget. */
async function medianAboveInterpreter(run: () => Promise<RunResult>): Promise<number> {
  await run();
  const script: number[] = [];
  const bare: number[] = [];
  for (let i = 0; i < 10; i += 1) {
    bare.push((await spawnPython(['-I', '-S', '-c', ''], '', {})).ms);
    const result = await run();
    expect(result.code).toBe(0);
    script.push(result.ms);
  }
  return median(script) - median(bare);
}

describe('taskmaster_context.py speed', () => {
  it('renders 60 entries within 100 ms of a bare interpreter, median of ten runs', async () => {
    const dir = tempDir();
    for (let i = 0; i < 60; i += 1) {
      const slug = `term-${String(i).padStart(2, '0')}`;
      const entry = { slug, term: `Term ${i}`, meaning: `Meaning of term ${i}.`, priority: 2, aliases: ['a', 'b'], examples: [{ say: 'say it', infer: 'do it' }], scope: i % 3 === 0 ? ['tools'] : ['workspace'] };
      writeFileSync(join(dir, `${slug}.json`), JSON.stringify(entry));
    }
    const over = await medianAboveInterpreter(async () => {
      const run = await runHook(dir, 'SessionStart', sessionStart('tools'));
      expect(run.stdout).toContain('## Terms');
      return run;
    });
    expect(over).toBeLessThan(100);
  });
});

const KB = fileURLToPath(new URL('./fixtures/kb', import.meta.url));
const kbIndex = JSON.parse(readFileSync(join(KB, 'index.json'), 'utf8')) as KbIndex;
const kbCases = JSON.parse(readFileSync(join(KB, 'cases.json'), 'utf8')) as {
  surface: { prompt: string; repo: string | null; expect: string[]; index?: KbIndex }[];
  kbHint: { repo: string | null; without: string[]; expect: string; now: number }[];
};
const CLI = 'node /Users/meet/workspace/meet-taskmaster/server/bin/taskmaster.js';

/** Calls the script's own kb functions in one python process: each call is [name, ...args]. */
async function callScript(calls: unknown[][]): Promise<unknown[]> {
  const code = [
    'import json, runpy, sys',
    'm = runpy.run_path(sys.argv[1], run_name="context_under_test")',
    'out = [m[name](*args) for name, *args in json.loads(sys.stdin.read())]',
    'print(json.dumps(out))',
  ].join('\n');
  const result = await spawnPython(['-I', '-S', '-c', code, SCRIPT], JSON.stringify(calls), {});
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout) as unknown[];
}

function noteDir(extra: Record<string, string> = {}): string {
  const dir = tempDir();
  for (const file of readdirSync(KB).filter((name) => name.startsWith('01K8M'))) copyFileSync(join(KB, file), join(dir, file));
  for (const [file, text] of Object.entries(extra)) writeFileSync(join(dir, file), text);
  return dir;
}

function promptInput(prompt: string, repo: string | null = 'Backend/pipelines', extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { prompt, cwd: repo === null ? '/Users/meet/elsewhere' : `${WORKSPACE}/${repo}`, hook_event_name: 'UserPromptSubmit', session_id: 's1', ...extra };
}

async function runPrompt(kb: string, input: unknown, env: Record<string, string | undefined> = {}): Promise<RunResult> {
  if (dead === 0) dead = await deadPort();
  const args = ['-I', '-S', SCRIPT, '--kb', kb, '--workspace', WORKSPACE, 'UserPromptSubmit'];
  return spawnPython(args, JSON.stringify(input), { TASKMASTER_PORT: String(dead), ...env });
}

function line(ids: string[]): string {
  const titles = new Map(kbIndex.notes.map((note) => [note.id, note.title]));
  return `taskmaster notes that may apply: ${ids.map((id) => `${titles.get(id)} (${CLI} kb get ${id})`).join('; ')}\n`;
}

describe('taskmaster_context.py kb parity with the TypeScript search', () => {
  it('surface gives the ids of every case in cases.json, in order', async () => {
    const got = await callScript(kbCases.surface.map((item) => ['surface', item.index ?? kbIndex, item.prompt, item.repo]));
    const ids = (got as { id: string }[][]).map((entries) => entries.map((entry) => entry.id));
    expect(ids).toEqual(kbCases.surface.map((item) => item.expect));
    expect(ids).toEqual(kbCases.surface.map((item) => surface(item.index ?? kbIndex, item.prompt, item.repo).map((entry) => entry.id)));
  });

  it('kb_hint equals the text of every kbHint case', async () => {
    const indexes = kbCases.kbHint.map((item) => ({ ...kbIndex, notes: kbIndex.notes.filter((note) => !item.without.includes(note.id)) }));
    const got = await callScript(kbCases.kbHint.map((item, i) => ['kb_hint', indexes[i], item.repo, item.now]));
    expect(got).toEqual(kbCases.kbHint.map((item) => item.expect));
    expect(got).toEqual(kbCases.kbHint.map((item, i) => kbHint(indexes[i] as KbIndex, item.repo, item.now)));
  });

  it('terms gives the TypeScript query words, in order', async () => {
    const texts = ['Deploy the Lambda: zip-root_handler!', 'a b cc ZIP--ROOT __ x_y_ -z-', 'İstanbul Kelvin K ünï 日本語 abc123', '', 'the and fix test', 'snake_case-and-kebab'];
    const got = await callScript(texts.map((text) => ['terms', text]));
    expect(got).toEqual(texts.map((text) => queryWords(text)));
  });

  it('repo_matches equals repoMatches for every pair', async () => {
    const itemsets = [['*'], ['workspace'], ['Backend'], ['Backend/pipelines'], ['Back'], ['/abs'], ['/abs/x'], ['workspace', 'Frontend'], []];
    const repos = [null, '.', 'Backend', 'Backend/pipelines', 'Backend/pipelines/x', 'Backendish', '/abs', '/abs/x/y', '/elsewhere'];
    const pairs = itemsets.flatMap((items) => repos.map((repo) => [items, repo] as const));
    const got = await callScript(pairs.map(([items, repo]) => ['repo_matches', items, repo]));
    expect(got).toEqual(pairs.map(([items, repo]) => repoMatches(items, repo)));
  });

  it('carries the TypeScript STOPWORDS and NOT_A_PROMPT exactly', async () => {
    const code = ['import json, runpy, sys', 'm = runpy.run_path(sys.argv[1], run_name="context_under_test")',
      'print(json.dumps({"stop": sorted(m["STOPWORDS"]), "prompts": m["NOT_A_PROMPT"]}))'].join('\n');
    const result = await spawnPython(['-I', '-S', '-c', code, SCRIPT], '', {});
    const got = JSON.parse(result.stdout) as { stop: string[]; prompts: string[] };
    expect(got.stop).toEqual([...STOPWORDS].sort());
    expect(got.prompts).toEqual([...NOT_A_PROMPT]);
  });
});

describe('taskmaster_context.py UserPromptSubmit', () => {
  it.each([
    ['deploying the lambda to dev', 'Backend/pipelines'],
    ['lambda zip root handler', 'Backend/pipelines'],
    ['the staging database reset', 'Backend/pipelines'],
    ['pnpm bundling for the web', 'Frontend/web'],
    ['region flag on a deploy', '.'],
  ])('prints the one-line titles for %j in %s, as surface ranks them', async (prompt, repo) => {
    const expected = surface(kbIndex, prompt, repo).map((entry) => entry.id);
    expect(expected.length).toBeGreaterThan(0);
    const run = await runPrompt(KB, promptInput(prompt, repo));
    expect(run).toMatchObject({ code: 0, stderr: '', stdout: line(expected) });
  });

  it('prints nothing when no note matches, for an outside session without a * note, and for a prompt without words', async () => {
    for (const input of [promptInput('fix the tests'), promptInput('deploying the lambda', null), promptInput(''), { cwd: WORKSPACE, prompt: 7 }, promptInput('lambda', 'Backend/pipelines', { prompt: null })]) {
      expect(await runPrompt(KB, input)).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
  });

  it.each(NOT_A_PROMPT)('prints nothing for a prompt that starts with %j, also after leading whitespace', async (prefix) => {
    for (const prompt of [`${prefix} lambda zip root handler deploy`, ` \n\t ${prefix} lambda zip root handler deploy`]) {
      expect(await runPrompt(KB, promptInput(prompt))).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
  });

  it('builds the index from the note files when index.json is missing, skipping invalid notes', async () => {
    const dir = noteDir({ 'broken.json': '{ nope', 'bad.json': JSON.stringify({ id: 'other', title: 'lambda', body: 'b', kind: 'fact', when: { repos: ['*'] } }) });
    const run = await runPrompt(dir, promptInput('deploying the lambda to dev'));
    expect(run).toMatchObject({ code: 0, stderr: '', stdout: line(['01K8M000000000000000000001']) });
  });

  it('gives the same block with the index missing as with the index present', async () => {
    const withIndex = await runHook(ENTRIES, 'SessionStart', sessionStart('Backend/pipelines'), {}, WORKSPACE, KB);
    const without = await runHook(ENTRIES, 'SessionStart', sessionStart('Backend/pipelines'), {}, WORKSPACE, noteDir({ 'x.json.tmp': '{}' }));
    expect(withIndex.stdout).toContain('## Knowledge base\n4 notes apply to Backend/pipelines');
    expect(without).toMatchObject({ code: 0, stderr: '', stdout: withIndex.stdout });
    const sub = await runHook(ENTRIES, 'SubagentStart', { ...sessionStart('.'), agent_type: 'Explore' }, {}, WORKSPACE, noteDir());
    expect(JSON.parse(sub.stdout).hookSpecificOutput.additionalContext).toContain('## Knowledge base\n1 notes apply to the workspace root');
  });

  it('keeps the block of a session without a kb dir or with an empty one free of the section', async () => {
    const plain = await runHook(ENTRIES, 'SessionStart', sessionStart('tools'));
    expect(plain.stdout).not.toContain('## Knowledge base');
    const empty = await runHook(ENTRIES, 'SessionStart', sessionStart('tools'), {}, WORKSPACE, tempDir());
    expect(empty).toMatchObject({ stderr: '', stdout: plain.stdout });
    const emptyIndex = noteDir({ 'index.json': JSON.stringify({ v: 1, builtAt: 1, notes: [] }) });
    expect(await runHook(ENTRIES, 'SessionStart', sessionStart('tools'), {}, WORKSPACE, emptyIndex)).toMatchObject({ stderr: '', stdout: plain.stdout });
  });

  it('posts kb.surfaced with the hash and the ids, and posts nothing when no note surfaced', async () => {
    const capture = await captureServer();
    const prompt = 'deploying the lambda to dev';
    const run = await runPrompt(KB, promptInput(prompt, 'Backend/pipelines', { agent_id: 'a7' }), { TASKMASTER_PORT: String(capture.port) });
    expect(run.stdout).toBe(line(['01K8M000000000000000000001']));
    await capture.waitFor(2);
    const hooks = () => capture.requests.filter((request) => request.url === '/api/hook' && (JSON.parse(request.body) as { event: string }).event === 'kb.surfaced');
    expect(hooks()).toHaveLength(1);
    expect(JSON.parse(hooks()[0]?.body ?? '{}')).toEqual({
      event: 'kb.surfaced',
      payload: { session_id: 's1', repo: 'Backend/pipelines', agent_id: 'a7', prompt_sha256: createHash('sha256').update(prompt, 'utf8').digest('hex'), note_ids: ['01K8M000000000000000000001'] },
    });
    await runPrompt(KB, promptInput('fix the tests'), { TASKMASTER_PORT: String(capture.port) });
    await new Promise((done) => setTimeout(done, 150));
    expect(hooks()).toHaveLength(1);
  });

  it('prints the same with the port dead and exits 0 quietly', async () => {
    expect(await runPrompt(KB, promptInput('deploying the lambda to dev'))).toMatchObject({ code: 0, stderr: '', stdout: line(['01K8M000000000000000000001']) });
    expect(await runPrompt(KB, 'not json')).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(await runPrompt(join(KB, 'missing'), promptInput('lambda'))).toMatchObject({ code: 0, stdout: '', stderr: '' });
    expect(await runPrompt(KB, promptInput('lambda zip root'), { TASKMASTER_DISABLE: '1' })).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });

  it('answers within 50 ms of a bare interpreter, median of ten runs', async () => {
    const over = await medianAboveInterpreter(async () => {
      const run = await runPrompt(KB, promptInput('deploying the lambda to dev'));
      expect(run.stdout).toContain('taskmaster notes that may apply');
      return run;
    });
    expect(over).toBeLessThan(50);
  });
});

interface Stub { port: number; requests: { url: string | undefined; body: string }[]; }

/** Answers POST /api/glossary/select with `answer` after `delayMs`; every other path gets a 204 at once. */
async function selectStub(answer: unknown, delayMs = 0, odd: { status?: number; hangHook?: boolean } = {}): Promise<Stub> {
  const requests: Stub['requests'] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url !== '/api/glossary/select') {
        if (odd.hangHook === true) return;
        res.statusCode = 204;
        res.end();
        return;
      }
      const timer = setTimeout(() => {
        res.statusCode = odd.status ?? 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(answer));
      }, delayMs);
      res.on('close', () => clearTimeout(timer));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });
  return { port: (server.address() as AddressInfo).port, requests };
}

const HEADING = '## Terms for this prompt';
const FIND = `${HEADING}\n- **find** (find task): claims the next open task.`;

async function runPromptWith(input: unknown, env: Record<string, string | undefined> = {}, kb = KB): Promise<RunResult> {
  if (dead === 0) dead = await deadPort();
  const args = ['-I', '-S', SCRIPT, '--glossary', ENTRIES, '--kb', kb, '--workspace', WORKSPACE, 'UserPromptSubmit'];
  return spawnPython(args, JSON.stringify(input), { TASKMASTER_PORT: String(dead), ...env });
}

describe('taskmaster_context.py asks the server for the terms of a prompt', () => {
  it('posts the prompt to /api/glossary/select and prints its text before the kb line', async () => {
    const stub = await selectStub({ text: FIND, picked: ['find'], source: 'jev', ms: 80 });
    const input = promptInput('deploying the lambda to dev', 'Backend/pipelines', { agent_id: 'a7', agent_type: 'Explore' });
    const run = await runPromptWith(input, { TASKMASTER_PORT: String(stub.port) });
    expect(run).toMatchObject({ code: 0, stderr: '', stdout: `${FIND}\n${line(['01K8M000000000000000000001'])}` });
    const select = stub.requests.filter((request) => request.url === '/api/glossary/select');
    expect(select).toHaveLength(1);
    expect(JSON.parse(select[0]?.body ?? '{}')).toEqual({
      session_id: 's1', agent_id: 'a7', agent_type: 'Explore', cwd: `${WORKSPACE}/Backend/pipelines`, prompt: 'deploying the lambda to dev', mode: 'prompt',
    });
    expect(stub.requests.some((request) => request.url === '/api/hook' && request.body.includes('glossary.selected'))).toBe(false);
  });

  it('late jev with no literal match posts a fallback row with picked []', async () => {
    const stub = await selectStub({ text: FIND, picked: ['find'], source: 'jev', ms: 1_500 }, 1_500);
    const run = await runPromptWith(promptInput('fix the tests'), { TASKMASTER_PORT: String(stub.port) }, join(tmpdir(), 'taskmaster-no-kb'));
    expect(run).toMatchObject({ code: 0, stderr: '', stdout: '' });
    const posts = stub.requests.filter((request) => request.url === '/api/hook').map((request) => JSON.parse(request.body) as { event: string; payload: Record<string, unknown> });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.event).toBe('glossary.selected');
    expect(posts[0]?.payload).toMatchObject({ source: 'fallback', picked: [], mode: 'prompt', session_id: 's1' });
  });

  it('I3: on the fallback path posts the glossary.selected row before kb.surfaced, so a late answer cannot starve it', async () => {
    const stub = await selectStub({ nope: 1 });
    const run = await runPromptWith(promptInput('deploying the lambda to dev'), { TASKMASTER_PORT: String(stub.port) });
    expect(run.stdout).toContain('01K8M000000000000000000001');
    await new Promise((done) => setTimeout(done, 100));
    const events = stub.requests.filter((request) => request.url === '/api/hook').map((request) => (JSON.parse(request.body) as { event: string }).event);
    expect(events).toEqual(['glossary.selected', 'kb.surfaced']);
  });

  it('prints just the text when no note applies, and nothing when the server picked nothing', async () => {
    const some = await selectStub({ text: FIND, picked: ['find'], source: 'literal', ms: 1 });
    expect(await runPromptWith(promptInput('fix the tests'), { TASKMASTER_PORT: String(some.port) })).toMatchObject({ stderr: '', stdout: `${FIND}\n` });
    const none = await selectStub({ text: '', picked: [], source: 'skipped', ms: 1 });
    expect(await runPromptWith(promptInput('fix the tests'), { TASKMASTER_PORT: String(none.port) })).toMatchObject({ code: 0, stderr: '', stdout: '' });
    expect(none.requests.filter((request) => request.body.includes('glossary.selected'))).toHaveLength(0);
  });

  it('falls back to the literal whole-word matches when the server is down, and prints nothing extra for a prompt without a term', async () => {
    const replica = entriesIn('entries').find((entry) => entry.slug === 'replica') as GlossaryEntry;
    const run = await runPromptWith(promptInput('how many replicas per task?', 'tools'), {}, tempDir());
    expect(run).toMatchObject({ code: 0, stderr: '', stdout: `${HEADING}\n${renderEntryLine(replica, 'tools')}\n` });
    expect(await runPromptWith(promptInput('a replicated setup', 'tools'), {}, tempDir())).toMatchObject({ code: 0, stderr: '', stdout: '' });
  });

  it('falls back on a bad answer too, and posts glossary.selected with source fallback, the hash and the slugs, never the prompt', async () => {
    const prompt = 'how many replicas per task?';
    for (const answer of [{ nope: 1 }, 'text', { text: 5 }]) {
      const stub = await selectStub(answer);
      const run = await runPromptWith(promptInput(prompt, 'tools', { agent_id: 'a2' }), { TASKMASTER_PORT: String(stub.port) }, tempDir());
      expect(run.stdout).toContain('**replica**');
      await new Promise((done) => setTimeout(done, 100));
      const posted = stub.requests.filter((request) => request.url === '/api/hook').map((request) => JSON.parse(request.body) as { event: string; payload: Record<string, unknown> });
      expect(posted).toHaveLength(1);
      expect(posted[0]?.event).toBe('glossary.selected');
      expect(posted[0]?.payload).toMatchObject({
        session_id: 's1', cwd: `${WORKSPACE}/tools`, agent_id: 'a2', source: 'fallback', picked: ['replica'], scores: {}, inputTokens: null, mode: 'prompt',
        promptSha256: createHash('sha256').update(prompt, 'utf8').digest('hex'),
      });
      expect(JSON.stringify(posted[0])).not.toContain('per task');
    }
  });

  it('returns within 1.3 s of a bare interpreter when the server sleeps for 3 s, median of 5', async () => {
    const stub = await selectStub({ text: FIND, picked: [], source: 'jev', ms: 1 }, 3_000);
    const script: number[] = [];
    const bare: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      bare.push((await spawnPython(['-I', '-S', '-c', ''], '', {})).ms);
      const run = await runPromptWith(promptInput('how many replicas per task?', 'tools'), { TASKMASTER_PORT: String(stub.port) });
      expect(run).toMatchObject({ code: 0, stderr: '' });
      expect(run.stdout).toContain('**replica**');
      script.push(run.ms);
    }
    expect(median(script) - median(bare)).toBeLessThan(1_300);
  }, 30_000);

  it('does not print a start-block term from the fallback', async () => {
    expect(await runPromptWith(promptInput('what is qc, and taskmaster', 'tools'), {}, tempDir())).toMatchObject({ code: 0, stderr: '', stdout: '' });
  });

  it('still posts kb.surfaced after a 700 ms answer, and glossary.injected for a subagent', async () => {
    const stub = await selectStub({ text: FIND, picked: ['find'], source: 'jev', ms: 700 }, 700);
    const run = await runPromptWith(promptInput('deploying the lambda to dev'), { TASKMASTER_PORT: String(stub.port) });
    expect(run.stdout).toBe(`${FIND}\n${line(['01K8M000000000000000000001'])}`);
    const events = () => stub.requests.filter((request) => request.url === '/api/hook').map((request) => (JSON.parse(request.body) as { event: string }).event);
    expect(events()).toEqual(['kb.surfaced']);
    const input = { ...sessionStart('Backend/pipelines'), hook_event_name: 'SubagentStart', agent_type: 'Explore', agent_id: 'a1' };
    await runHook(ENTRIES, 'SubagentStart', input, { TASKMASTER_PORT: String(stub.port) });
    expect(events()).toEqual(['kb.surfaced', 'glossary.injected']);
  });

  it('stays within 1.3 s of a bare interpreter when nothing answers, and when an error at 0.85 s is followed by hanging fallback posts', async () => {
    const bare = (await spawnPython(['-I', '-S', '-c', ''], '', {})).ms;
    const silent = await selectStub({}, 60_000, { hangHook: true });
    const never = await runPromptWith(promptInput('how many replicas? deploying the lambda to dev', 'tools'), { TASKMASTER_PORT: String(silent.port) });
    expect(never.stdout).toContain('**replica**');
    expect(never.ms - bare).toBeLessThan(1_300);
    const failing = await selectStub({}, 850, { status: 500, hangHook: true });
    const late = await runPromptWith(promptInput('how many replicas? deploying the lambda to dev', 'tools'), { TASKMASTER_PORT: String(failing.port) });
    expect(late.stdout).toContain('**replica**');
    expect(late.ms - bare).toBeLessThan(1_300);
  }, 15_000);

  it('does nothing about terms for a harness prompt, and prints the notes alone without a session id', async () => {
    const stub = await selectStub({ text: FIND, picked: [], source: 'jev', ms: 1 });
    expect(await runPromptWith(promptInput('<system-reminder> replicas'), { TASKMASTER_PORT: String(stub.port) })).toMatchObject({ stdout: '', stderr: '' });
    expect(stub.requests).toHaveLength(0);
    const noSession = await runPromptWith(promptInput('lambda zip root handler', 'Backend/pipelines', { session_id: undefined }), { TASKMASTER_PORT: String(stub.port) });
    expect(noSession.stdout).toBe(line(surface(kbIndex, 'lambda zip root handler', 'Backend/pipelines').map((entry) => entry.id)));
    expect(stub.requests.filter((request) => request.url === '/api/glossary/select')).toHaveLength(0);
  });

  it('SubagentStart appends the picked terms to the block inside additionalContext, and posts source subagent', async () => {
    const stub = await selectStub({ text: FIND, picked: ['find'], source: 'jev', ms: 5 });
    const expected = readFileSync(join(FIXTURES, 'expected-Backend__pipelines.txt'), 'utf8');
    const input = { ...sessionStart('Backend/pipelines'), hook_event_name: 'SubagentStart', agent_type: 'Explore', agent_id: 'a1' };
    const run = await runHook(ENTRIES, 'SubagentStart', input, { TASKMASTER_PORT: String(stub.port) });
    expect(run.stderr).toBe('');
    expect(JSON.parse(run.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: `${expected}\n${FIND}\n` } });
    const select = stub.requests.find((request) => request.url === '/api/glossary/select');
    expect(JSON.parse(select?.body ?? '{}')).toEqual({
      session_id: 's1', agent_id: 'a1', agent_type: 'Explore', cwd: `${WORKSPACE}/Backend/pipelines`, prompt: null, mode: 'subagent',
    });
    await new Promise((done) => setTimeout(done, 100));
    const injected = stub.requests.find((request) => request.url === '/api/hook');
    const payload = (JSON.parse(injected?.body ?? '{}') as { payload: { source: string; slugs: string[]; bytes: number } }).payload;
    expect(payload.source).toBe('subagent');
    expect(payload.slugs).toContain('find');
    expect(payload.bytes).toBe(`${expected}\n${FIND}\n`.length);
  });

  it('SubagentStart keeps the plain block when the server is down or answers with nothing', async () => {
    const expected = readFileSync(join(FIXTURES, 'expected-Backend__pipelines.txt'), 'utf8');
    const input = { ...sessionStart('Backend/pipelines'), hook_event_name: 'SubagentStart', agent_type: 'Explore', agent_id: 'a1' };
    const down = await runHook(ENTRIES, 'SubagentStart', input);
    const empty = await selectStub({ text: '', picked: [], source: 'skipped', ms: 1 });
    const none = await runHook(ENTRIES, 'SubagentStart', input, { TASKMASTER_PORT: String(empty.port) });
    for (const run of [down, none]) expect(JSON.parse(run.stdout).hookSpecificOutput.additionalContext).toBe(expected);
  });
});

describe('taskmaster_context.py whole-word rule, as server/src/glossary/select.ts', () => {
  const pairs: [string, string][] = [
    ['replica', 'how many replicas'], ['replicas', 'how many replicas?'], ['QC', 'run qc now'], ['qc', 'QC.'], ['a.b', 'x a.b y'], ['a.b', 'xaxb'],
    ['café', 'un café noir'], ['café', 'cafés'], ['café', 'pre-café'], ['日本', '日本語'], ['日本', 'a 日本 b'], ['ß', 'SS'], ['ss', 'ß'], ['ς', 'Σ'],
    ['ı', 'I'], ['i', 'İ'], ['İ', 'i'], ['ſ', 'S'], ['K', 'k'], ['ǆ', 'ǅ'], ['x_y', 'x_y z'], ['x', 'x_y'], ['x', '²x²'], ['x', 'x²'], ['x', '\u0663x'], ['', 'abc'],
    ['🎉 launch', 'a 🎉 launch b'], ['launch', 'the 🎉launch'], ['club together', 'club  together'], ['club together', 'club together!'],
  ];

  it('gives the same answer for every pair', async () => {
    const out = await callScript(pairs.map(([word, text]) => ['word_in', word, text]));
    expect(out).toEqual(pairs.map(([word, text]) => wordIn(word, text)));
  });
});
