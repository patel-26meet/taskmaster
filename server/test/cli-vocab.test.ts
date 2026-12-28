import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlossaryStore } from '../src/store/glossary';
import { KbStore } from '../src/store/kb';
import { Ledger } from '../src/store/ledger';
import { kbHint } from '../src/kb/search';
import { listenOn, run, useDeadServer, viaServer } from './helpers/cli-run';
import type { DataRig } from './helpers/stores';
import { dataRig } from './helpers/stores';
import { useTempDirs } from './helpers/temp';

const SHIM = join(fileURLToPath(new URL('../../', import.meta.url)), 'server', 'bin', 'taskmaster.js');
const tempDir = useTempDirs('taskmaster-cli-vocab-');
const server = useDeadServer();
const rigs: DataRig[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const rig of rigs.splice(0)) await rig.app.close();
});

const propose = (data: string, ...more: string[]) =>
  run('vocab', 'propose', '--data', data, '--term', 'the pipeline', '--meaning', 'the build job', '--scope', 'Backend/pipelines', ...more);

async function proposeAndApprove(data: string): Promise<string> {
  const proposed = await propose(data, '--not', 'the deploy', '--example', 'run the pipeline|start the build', '--alias', 'pipe');
  const file = /^proposed (\S+), pending Meet\n$/.exec(proposed.out)?.[1];
  expect(file).toBeDefined();
  expect((await run('vocab', 'approve', file as string, '--data', data)).out).toBe('approved the-pipeline\n');
  return file as string;
}

describe('vocab, with no server', () => {
  it('proposes, approves, lists and gets', async () => {
    const data = tempDir();
    const proposed = await propose(data, '--not', 'the deploy', '--example', 'run the pipeline|start the build', '--alias', 'pipe');
    expect(proposed).toMatchObject({ code: 0, err: '' });
    expect(proposed.out).toMatch(/^proposed the-pipeline-[0-9A-Z]{26}\.json, pending Meet\n$/);
    expect(readdirSync(join(data, 'glossary', 'proposals'))).toHaveLength(1);
    expect((await run('vocab', 'list', '--data', data)).out).toBe('');

    await proposeAndApprove(data);

    expect(await run('vocab', 'list', '--data', data)).toMatchObject({ code: 0, out: 'the-pipeline  term  the pipeline  (Backend/pipelines)\n' });
    expect((await run('vocab', 'list', '--repo', 'Frontend/x', '--data', data)).out).toBe('');
    expect((await run('vocab', 'list', '--kind', 'rule', '--data', data)).out).toBe('');
    const got = await run('vocab', 'get', 'the-pipeline', '--data', data);
    expect(got.code).toBe(0);
    expect(got.out).toBe(
      '- **the pipeline** (pipe): the build job Not: the deploy e.g. "run the pipeline" → start the build\n\n'
      + 'examples:\n  "run the pipeline" → start the build\naliases: pipe\nscope: Backend/pipelines\nstatus: active\n',
    );
  });

  it('prints JSON with --json', async () => {
    const data = tempDir();
    await proposeAndApprove(data);

    const listed = JSON.parse((await run('vocab', 'list', '--json', '--data', data)).out) as { slug: string }[];
    const got = JSON.parse((await run('vocab', 'get', 'the-pipeline', '--json', '--data', data)).out) as { slug: string; status: string };

    expect(listed.map((entry) => entry.slug)).toEqual(['the-pipeline']);
    expect(got).toMatchObject({ slug: 'the-pipeline', status: 'active' });
  });

  it('rejects a proposal with its reason', async () => {
    const data = tempDir();
    const file = /^proposed (\S+),/.exec((await propose(data)).out)?.[1] as string;

    const rejected = await run('vocab', 'reject', file, '--reason', 'too vague', '--data', data);

    expect(rejected).toMatchObject({ code: 0, out: `rejected ${file}\n`, err: '' });
    expect(readdirSync(join(data, 'glossary', 'proposals'))).toEqual([]);
    expect(new Ledger(join(data, 'ledger')).query({ event: 'glossary.rejected' })[0]?.payload).toMatchObject({ reason: 'too vague' });
  });

  it('writes the ledger row of a proposal, with the session, agent and model it was given', async () => {
    const data = tempDir();
    await propose(data, '--session', 's-1', '--agent-type', 'Explore', '--model', 'sonnet', '--evidence', 'Meet said so');

    const [row] = new Ledger(join(data, 'ledger')).query({ event: 'glossary.proposed' });

    expect(row).toMatchObject({ sessionId: 's-1', agentType: 'Explore' });
    expect(row?.payload).toMatchObject({ slug: 'the-pipeline', proposedBy: { sessionId: 's-1', model: 'sonnet' }, evidence: 'Meet said so' });
  });

  it('takes the session from CLAUDE_CODE_SESSION_ID when --session is not given, and the repo from the directory', async () => {
    const data = tempDir();
    process.env.CLAUDE_CODE_SESSION_ID = 'from-env';
    vi.spyOn(process, 'cwd').mockReturnValue('/Users/meet/workspace/Backend/storefront-server');

    const file = /^proposed (\S+),/.exec((await propose(data)).out)?.[1] as string;
    const glossary = new GlossaryStore({ dir: join(data, 'glossary'), ledger: new Ledger(join(data, 'ledger')), workspaceRoot: '/Users/meet/workspace' });
    glossary.load();

    expect(glossary.proposals().find((proposal) => proposal.file === file)?.proposedBy).toEqual({
      sessionId: 'from-env', repo: 'Backend/storefront-server', agentType: null, model: null,
    });
  });

  it('exits 1 with the reason for an unknown slug and an unknown proposal, and 2 for a wrong command line', async () => {
    const data = tempDir();

    expect(await run('vocab', 'get', 'nope', '--data', data)).toMatchObject({ code: 1, out: '', err: 'taskmaster: no glossary entry "nope"\n' });
    expect(await run('vocab', 'approve', 'x.json', '--data', data)).toMatchObject({ code: 1, err: 'taskmaster: no proposal x.json\n' });
    expect(await run('vocab', 'reject', 'x.json', '--data', data)).toMatchObject({ code: 1, err: 'taskmaster: no proposal x.json\n' });
    for (const args of [['vocab'], ['vocab', 'frobnicate'], ['vocab', 'get'], ['vocab', 'list', '--kind', 'word'], ['vocab', 'propose', '--meaning', 'm'],
      ['vocab', 'propose', '--term', 't'], ['vocab', 'propose', '--term', 't', '--meaning', 'm', '--example', 'no bar'], ['vocab', 'list', '--bogus']]) {
      const result = await run(...args, '--data', data);
      expect(result.code, args.join(' ')).toBe(2);
      expect(result.err, args.join(' ')).toContain('Usage: taskmaster vocab');
    }
  });

  it('refuses a term that has no letters or digits for a slug', async () => {
    const data = tempDir();

    const result = await run('vocab', 'propose', '--data', data, '--term', '???', '--meaning', 'm');

    expect(result).toMatchObject({ code: 1, out: '', err: 'taskmaster: the term "???" has no letters or digits to make a slug from\n' });
    expect(existsSync(join(data, 'glossary'))).toBe(false);
  });

  it('prints the usage for --help', async () => {
    const result = await run('vocab', '--help');

    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.out).toContain('Usage: taskmaster vocab');
  });
});

describe('vocab render', () => {
  it('prints the block the store renders for the repo, with the kb hint when the kb has notes, and the sizes on stderr', async () => {
    const data = tempDir();
    await proposeAndApprove(data);
    const ledger = new Ledger(join(data, 'ledger'));
    const glossary = new GlossaryStore({ dir: join(data, 'glossary'), ledger, workspaceRoot: '/Users/meet/workspace' });
    const kb = new KbStore({ dir: join(data, 'kb'), ledger, glossary });
    glossary.load();
    kb.load();

    const bare = await run('vocab', 'render', '--repo', 'Backend/pipelines', '--data', data);
    const expectedBare = glossary.render('Backend/pipelines', null);
    expect(bare.out).toBe(expectedBare.block);
    expect(bare.err).toBe(`-- ${String(expectedBare.bytes)} chars, 0 entries, 0 omitted\n`);
    expect(bare.out).not.toContain('the pipeline');
    expect(bare.out).not.toContain('## Knowledge base');

    kb.add({ title: 'Zip it', kind: 'fact', when: { repos: ['Backend/pipelines'], moment: null }, body: 'b', why: null, verify: null, tags: [], createdBy: { sessionId: null, repo: null, agentType: null, model: null } });
    const withKb = await run('vocab', 'render', '--repo', 'Backend/pipelines', '--data', data);
    const hint = kbHint(kb.index(), 'Backend/pipelines', Date.now());
    expect(withKb.out).toBe(glossary.render('Backend/pipelines', hint).block);
    expect(withKb.out).toContain('## Knowledge base');
    expect(withKb.out).not.toContain('## Terms');
  });

  it('reads outside and workspace as the hook does, and the cwd when --repo is not given', async () => {
    const data = tempDir();
    await proposeAndApprove(data);
    const glossary = new GlossaryStore({ dir: join(data, 'glossary'), ledger: new Ledger(join(data, 'ledger')), workspaceRoot: '/Users/meet/workspace' });
    glossary.load();

    expect((await run('vocab', 'render', '--repo', 'outside', '--data', data)).out).toBe(glossary.render(null, null).block);
    expect((await run('vocab', 'render', '--repo', 'workspace', '--data', data)).out).toBe(glossary.render('.', null).block);
    vi.spyOn(process, 'cwd').mockReturnValue('/Users/meet/workspace/Backend/pipelines/src');
    expect((await run('vocab', 'render', '--data', data)).out).toBe(glossary.render('Backend/pipelines/src', null).block);
    vi.spyOn(process, 'cwd').mockReturnValue(tmpdir());
    expect((await run('vocab', 'render', '--data', data)).out).toBe(glossary.render(null, null).block);
  });

  it('prints nothing for an empty block and still prints the stderr line', async () => {
    const result = await run('vocab', 'render', '--repo', 'Backend/pipelines', '--data', tempDir());

    expect(result).toMatchObject({ code: 0, out: '', err: '-- 0 chars, 0 entries, 0 omitted\n' });
  });
});

describe('vocab, with the server up', () => {
  async function rig(): Promise<DataRig> {
    const made = await dataRig(tempDir(), tempDir());
    rigs.push(made);
    await listenOn(made, server.use);
    return made;
  }

  it('proposes and approves through the server, so that the server holds it with no file watcher in between', async () => {
    const r = await rig();
    const via = viaServer(r.config.dataDir);

    const proposed = await propose(via[1] as string, ...via.slice(2));
    expect(proposed.code).toBe(0);
    expect(r.glossary.proposals()).toHaveLength(1);
    const file = r.glossary.proposals()[0]?.file as string;
    expect(proposed.out).toBe(`proposed ${file}, pending Meet\n`);

    expect((await run('vocab', 'approve', file, ...via)).out).toBe('approved the-pipeline\n');
    expect(r.glossary.get('the-pipeline')?.status).toBe('active');
    expect((await run('vocab', 'list', ...via)).out).toBe('the-pipeline  term  the pipeline  (Backend/pipelines)\n');
    expect((await run('vocab', 'get', 'the-pipeline', ...via)).out).toContain('status: active');
    expect((await run('vocab', 'render', '--repo', 'Backend/pipelines', ...via)).out).toBe(r.glossary.render('Backend/pipelines', null).block);
    expect((await run('vocab', 'get', 'nope', ...via)).err).toBe('taskmaster: no glossary entry "nope"\n');
    expect((await run('vocab', 'reject', 'x.json', ...via))).toMatchObject({ code: 1, err: 'taskmaster: no proposal x.json\n' });
  });

  it('keeps to the files when --data names another directory than the repo\'s, though a server is up', async () => {
    const r = await rig();
    const data = tempDir();

    const proposed = await propose(data);

    expect(proposed.code).toBe(0);
    expect(r.glossary.proposals()).toEqual([]);
    expect(readdirSync(join(data, 'glossary', 'proposals'))).toHaveLength(1);
  });

  it('does not fall back on a refusal from a server that is up: it prints the message and exits 1', async () => {
    const data = tempDir();
    const refuser = createServer((_request, response) => {
      response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'term must be a non-empty string' }));
    });
    await new Promise<void>((done) => refuser.listen(0, '127.0.0.1', done));
    server.use((refuser.address() as AddressInfo).port);

    const via = viaServer(data);
    const result = await propose(data, ...via.slice(2));
    refuser.close();

    expect(result).toMatchObject({ code: 1, out: '', err: 'taskmaster: term must be a non-empty string\n' });
    expect(existsSync(join(data, 'glossary'))).toBe(false);
  });
});

describe('from any directory', () => {
  it('runs by absolute path with another cwd', async () => {
    const data = tempDir();
    mkdirSync(join(data, 'glossary'), { recursive: true });
    writeFileSync(join(data, 'glossary', 'zip-root.json'), JSON.stringify({ slug: 'zip-root', term: 'zip root', meaning: 'the top of the zip', scope: ['workspace'] }));

    const child = spawn(process.execPath, [SHIM, 'vocab', 'list', '--data', data], {
      cwd: tmpdir(), env: { ...process.env, TASKMASTER_PORT: String(server.port()) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk));
    const [code] = (await once(child, 'close')) as [number | null];

    expect({ code, out, err }).toEqual({ code: 0, out: 'zip-root  term  zip root  (workspace)\n', err: '' });
  });
});
