import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KbNote } from '@taskmaster/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { KbStore } from '../src/store/kb';
import { Ledger } from '../src/store/ledger';
import { listenOn, run, useDeadServer, viaServer } from './helpers/cli-run';
import type { DataRig } from './helpers/stores';
import { dataRig } from './helpers/stores';
import { useTempDirs } from './helpers/temp';

const SHIM = join(fileURLToPath(new URL('../../', import.meta.url)), 'server', 'bin', 'taskmaster.js');
const tempDir = useTempDirs('taskmaster-cli-kb-');
const server = useDeadServer();
const rigs: DataRig[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const rig of rigs.splice(0)) await rig.app.close();
});

const idOf = (text: string): string => /^added (\S+)\n$/.exec(text)?.[1] as string;
const open = (data: string): KbStore => {
  const kb = new KbStore({ dir: join(data, 'kb'), ledger: new Ledger(join(data, 'ledger')) });
  kb.load();
  return kb;
};
const addGotcha = (data: string, ...more: string[]) =>
  run('kb', 'add', '--data', data, '--title', 'Zip the build, not the folder', '--body', 'Zip the contents.', '--why', 'The handler nests one level.', '--repo', 'Backend/pipelines', ...more);

describe('kb, with no server', () => {
  it('adds a note, then gets, lists and searches it', async () => {
    const data = tempDir();
    const added = await addGotcha(data, '--kind', 'gotcha', '--verify', 'unzip -l', '--tag', 'zip', '--tag', 'lambda', '--moment', 'before a deploy');
    expect(added).toMatchObject({ code: 0, err: '' });
    const id = idOf(added.out);
    expect(id).toMatch(/^[0-9A-Z]{26}$/);

    const got = await run('kb', 'get', id, '--data', data);
    expect(got.code).toBe(0);
    expect(got.out).toContain(`Zip the build, not the folder  [${id}]`);
    expect(got.out).toContain('kind: gotcha   status: active');
    expect(got.out).toContain('repos: Backend/pipelines');
    expect(got.out).toContain('moment: before a deploy');
    expect(got.out).toContain('tags: zip, lambda');
    expect(got.out).toContain('\nZip the contents.\n');
    expect(got.out).toContain('why: The handler nests one level.');
    expect(got.out).toContain('verify: unzip -l');
    expect(got.out).toContain('no session id');
    expect(got.out).toContain('confirmed 0 times');

    expect((await run('kb', 'list', '--data', data)).out).toBe(`${id}  gotcha  Zip the build, not the folder  (Backend/pipelines)\n`);
    expect((await run('kb', 'list', '--kind', 'fact', '--data', data)).out).toBe('');
    expect((await run('kb', 'list', '--repo', 'Frontend/x', '--data', data)).out).toBe('');
    expect((await run('kb', 'list', '--since', '0', '--data', data)).out).toContain(id);
    expect((await run('kb', 'list', '--since', '2999-01-01', '--data', data)).out).toBe('');

    const found = await run('kb', 'search', 'zip', 'folder', '--data', data);
    const [foundId, score, ...title] = (found.out.trimEnd().split('  '));
    expect(foundId).toBe(id);
    expect(Number(score)).toBeGreaterThan(0);
    expect(title.join('  ')).toBe('Zip the build, not the folder');
    expect((await run('kb', 'search', 'zip', '--repo', 'Frontend/x', '--data', data)).out).toBe('');
    expect((await run('kb', 'search', 'zip', '--limit', '1', '--data', data)).out.trimEnd().split('\n')).toHaveLength(1);
  });

  it('confirms and retires, and prints JSON with --json', async () => {
    const data = tempDir();
    const id = idOf((await addGotcha(data, '--kind', 'gotcha')).out);

    expect(await run('kb', 'confirm', id, '--session', 's-9', '--data', data)).toMatchObject({ code: 0, out: `confirmed ${id}\n` });
    const confirmed = JSON.parse((await run('kb', 'get', id, '--json', '--data', data)).out) as KbNote;
    expect(confirmed.confirmations.map((item) => item.sessionId)).toEqual(['s-9']);

    expect(await run('kb', 'retire', id, '--data', data)).toMatchObject({ code: 0, out: `retired ${id}\n` });
    expect(open(data).get(id)?.status).toBe('retired');
    expect((await run('kb', 'list', '--data', data)).out).toBe('');
    const listed = JSON.parse((await run('kb', 'list', '--json', '--data', data)).out) as KbNote[];
    expect(listed).toEqual([]);
  });

  it('writes the ledger row of a note, and records the session, agent and model', async () => {
    const data = tempDir();
    const id = idOf((await addGotcha(data, '--session', 's-1', '--agent-type', 'Explore', '--model', 'sonnet')).out);

    const [row] = new Ledger(join(data, 'ledger')).query({ event: 'kb.written' });

    expect(row?.payload).toMatchObject({ id, kind: 'fact', repos: ['Backend/pipelines'] });
    expect(open(data).get(id)?.createdBy).toMatchObject({ sessionId: 's-1', agentType: 'Explore', model: 'sonnet' });
  });

  it('refuses a gotcha with no --why, writing nothing', async () => {
    const data = tempDir();

    const result = await run('kb', 'add', '--data', data, '--title', 't', '--body', 'b', '--kind', 'gotcha', '--repo', 'Backend/x');

    expect(result).toMatchObject({ code: 1, out: '', err: 'taskmaster: a gotcha needs --why: the incident that proved it\n' });
    expect(open(data).list()).toEqual([]);
    expect(new Ledger(join(data, 'ledger')).query({})).toEqual([]);
  });

  it('refuses a gotcha with no --why before any request, with the server up too', async () => {
    const r = await dataRig(tempDir(), tempDir());
    rigs.push(r);
    await listenOn(r, server.use);

    const result = await run('kb', 'add', ...viaServer(r.config.dataDir), '--title', 't', '--body', 'b', '--kind', 'gotcha', '--repo', 'Backend/x');

    expect(result).toMatchObject({ code: 1, err: 'taskmaster: a gotcha needs --why: the incident that proved it\n' });
    expect(r.kb.list()).toEqual([]);
  });

  it('puts a note in the repo of the working directory when --repo is not given, and exits 1 outside the workspace', async () => {
    const data = tempDir();
    vi.spyOn(process, 'cwd').mockReturnValue('/Users/meet/workspace/Backend/storefront-server');
    process.env.CLAUDE_CODE_SESSION_ID = 'from-env';

    const id = idOf((await run('kb', 'add', '--data', data, '--title', 'A fact', '--body', 'b')).out);

    expect(open(data).get(id)).toMatchObject({
      kind: 'fact', when: { repos: ['Backend/storefront-server'] }, createdBy: { sessionId: 'from-env', repo: 'Backend/storefront-server' },
    });

    vi.spyOn(process, 'cwd').mockReturnValue(tmpdir());
    const outside = await run('kb', 'add', '--data', data, '--title', 'A fact', '--body', 'b');
    expect(outside.code).toBe(1);
    expect(outside.err).toContain('outside the workspace');
    expect(open(data).list()).toHaveLength(1);
  });

  it('exits 1 for an unknown note and 2 for a wrong command line', async () => {
    const data = tempDir();

    expect(await run('kb', 'get', 'nope', '--data', data)).toMatchObject({ code: 1, err: 'taskmaster: no note nope\n' });
    expect(await run('kb', 'confirm', 'nope', '--data', data)).toMatchObject({ code: 1, err: 'taskmaster: no note nope\n' });
    expect(await run('kb', 'retire', 'nope', '--data', data)).toMatchObject({ code: 1, err: 'taskmaster: no note nope\n' });
    for (const args of [['kb'], ['kb', 'frobnicate'], ['kb', 'get'], ['kb', 'search'], ['kb', 'add', '--body', 'b'], ['kb', 'add', '--title', 't'],
      ['kb', 'add', '--title', 't', '--body', 'b', '--kind', 'idea'], ['kb', 'list', '--since', 'soon'], ['kb', 'search', 'x', '--limit', '0'], ['kb', 'list', '--bogus']]) {
      const result = await run(...args, '--data', data);
      expect(result.code, args.join(' ')).toBe(2);
      expect(result.err, args.join(' ')).toContain('Usage: taskmaster kb');
    }
  });

  it('prints the usage for --help', async () => {
    const result = await run('kb', 'add', '--help');

    expect(result).toMatchObject({ code: 0, err: '' });
    expect(result.out).toContain('Usage: taskmaster kb');
  });
});

describe('kb, with the server up', () => {
  it('writes through the server, so that the server holds the note at once', async () => {
    const r = await dataRig(tempDir(), tempDir());
    rigs.push(r);
    await listenOn(r, server.use);
    const via = viaServer(r.config.dataDir);
    const data = via[1] as string;

    const id = idOf((await addGotcha(data, ...via.slice(2), '--kind', 'gotcha', '--session', 's-2')).out);
    expect(r.kb.get(id)).toMatchObject({ title: 'Zip the build, not the folder', createdBy: { sessionId: 's-2' } });

    expect((await run('kb', 'get', id, ...via)).out).toContain(`[${id}]`);
    expect((await run('kb', 'search', 'zip', ...via)).out).toContain(id);
    expect((await run('kb', 'list', ...via)).out).toContain(id);
    expect(await run('kb', 'confirm', id, '--session', 's-3', ...via)).toMatchObject({ code: 0, out: `confirmed ${id}\n` });
    expect(r.kb.get(id)?.confirmations.map((item) => item.sessionId)).toEqual(['s-3']);
    expect(await run('kb', 'retire', id, ...via)).toMatchObject({ code: 0, out: `retired ${id}\n` });
    expect(r.kb.get(id)?.status).toBe('retired');
    expect(await run('kb', 'get', 'nope', ...via)).toMatchObject({ code: 1, err: 'taskmaster: no note nope\n' });
  });
});

describe('kb, when the server is slow or the data is elsewhere', () => {
  it('does not write a note again when the server took it and answered late: exit 1, no fallback', async () => {
    const slow = createServer((_request, response) => {
      setTimeout(() => response.writeHead(201, { 'content-type': 'application/json' }).end('{}'), 700);
    });
    await new Promise<void>((done) => slow.listen(0, '127.0.0.1', done));
    server.use((slow.address() as AddressInfo).port);

    const data = tempDir();
    const result = await run('kb', 'add', ...viaServer(data), '--title', 't', '--body', 'b', '--repo', 'Backend/x');
    slow.closeAllConnections();
    slow.close();

    expect(result).toMatchObject({ code: 1, out: '' });
    expect(result.err).toBe('taskmaster: the server did not answer in time; it may have written it, check with "taskmaster kb list"\n');
    expect(existsSync(join(data, 'kb'))).toBe(false);
  });

  it('keeps to the files when --data names another directory than the repo\'s, though a server is up', async () => {
    const r = await dataRig(tempDir(), tempDir());
    rigs.push(r);
    await listenOn(r, server.use);
    const data = tempDir();

    const id = idOf((await addGotcha(data)).out);

    expect(r.kb.list()).toEqual([]);
    expect(open(data).get(id)).not.toBeNull();
  });

  it('is found once by a server started on the data dir after a note was written to the files', async () => {
    const data = tempDir();
    const id = idOf((await addGotcha(data)).out);

    const r = await dataRig(data, tempDir());
    rigs.push(r);

    expect(r.kb.get(id)).not.toBeNull();
    expect(r.kb.list()).toHaveLength(1);
    expect(readdirSync(join(data, 'kb')).filter((name) => name !== 'index.json')).toEqual([`${id}.json`]);
    expect((JSON.parse(readFileSync(join(data, 'kb', 'index.json'), 'utf8')) as { notes: { id: string }[] }).notes.map((note) => note.id)).toEqual([id]);
  });
});

describe('from any directory', () => {
  it('searches by absolute path with another cwd', async () => {
    const data = tempDir();
    const id = idOf((await addGotcha(data)).out);

    const child = spawn(process.execPath, [SHIM, 'kb', 'search', 'zip', '--data', data], {
      cwd: tmpdir(), env: { ...process.env, TASKMASTER_PORT: String(server.port()) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    const [code] = (await once(child, 'close')) as [number | null];

    expect(code).toBe(0);
    expect(out).toContain(id);
  });
});
