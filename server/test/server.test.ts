import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { connect, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActivityEvent, LedgerRow, SessionSummary, TranscriptPage } from '@taskmaster/shared';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureCliVersion, defaultConfigPath, isLoopbackHost, isLoopbackOrigin, runServer, startServer } from '../src/server';
import { resolveConfigPath } from '../src/config';
import type { BootOverrides, RunningServer } from '../src/server';
import type { AgentsEntry } from '../src/sources/agents';
import { Ledger } from '../src/store/ledger';
import { SessionStore } from '../src/store/sessions';
import { agentsEntry } from './helpers/agents';
import { closeStreams, dataOf, openStream } from './helpers/stream';
import { useTempDirs } from './helpers/temp';

// ---------------------------------------------------------------------------------------------------------------------
// The boot, over temp directories: a taskmaster.config.json that names a temp claudeHome and a temp dataDir, port 0, the agents
// list and `claude --version` injected. Nothing here reads the real ~/.claude or writes under the repo's data/.
// ---------------------------------------------------------------------------------------------------------------------

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WORKSPACE = '/Users/meet/workspace';
const REPO_DIR = `${WORKSPACE}/Backend/storefront-server`;
const SID = '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44';   // the session id inside the Task 4 fixture, which the store finds by file name
const FIXTURE_PROMPT = 'Why do hydrate tasks keep failing? Look at the orchestrator and tell me what to build.';
const FIXTURE_AGENT_CALL = 'toolu_01Hn7VcZq3XsWm9DaRt5JyUe';
const FIXTURE_AGENT_PROMPT =
  'Read the background-job-runner hydrate_task code and report how transient errors are retried. Cite file paths and line numbers.';
const fixturePath = fileURLToPath(new URL('./fixtures/transcript-small.jsonl', import.meta.url));

const running: RunningServer[] = [];
let errors: MockInstance<typeof console.error>;
const originalPath = process.env.PATH;
// The tests that run a `claude` of their own (a script on PATH, or none at all) wait for a child process: on a machine under load (a load average above 5)
// that took longer than the 5 s that vitest gives a test.
const SPAWN_TIMEOUT_MS = 20_000;

const tempDir = useTempDirs('taskmaster-boot-');

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  closeStreams();
  for (const server of running.splice(0)) await server.stop();
  vi.restoreAllMocks();
  process.env.PATH = originalPath;
  delete process.env.TASKMASTER_FAKE_AGENTS;
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// The pid is this process's own, so the session counts as alive on every machine (the store asks the OS).
const agent = (sessionId: string, over: Partial<AgentsEntry> = {}): AgentsEntry =>
  agentsEntry(sessionId, { name: 'storefront-work', cwd: REPO_DIR, pid: process.pid, startedAt: Date.now() - 3_600_000, ...over });

interface Env {
  dir: string;
  configPath: string;
  claudeHome: string;
  dataDir: string;
  transcript: string;
  ledger: Ledger;   // a reader over <dataDir>/ledger
  agents: AgentsEntry[];
}

/** A claudeHome with the fixture transcript in it, a dataDir that does not exist yet, and the config file that names them. */
function env(options: { transcript?: boolean; port?: number; extra?: Record<string, unknown> } = {}): Env {
  const dir = tempDir();
  const claudeHome = join(dir, 'claude');
  const dataDir = join(dir, 'data');
  for (const name of ['sessions', 'jobs']) mkdirSync(join(claudeHome, name), { recursive: true });
  mkdirSync(join(claudeHome, 'projects', '-x'), { recursive: true });
  const transcript = join(claudeHome, 'projects', '-x', `${SID}.jsonl`);
  if (options.transcript !== false) writeFileSync(transcript, `${readFileSync(fixturePath, 'utf8').split('\n').slice(0, 12).join('\n')}\n`);
  const configPath = join(dir, 'taskmaster.config.json');
  writeFileSync(configPath, JSON.stringify({ workspaceRoot: WORKSPACE, port: options.port ?? 0, claudeHome, dataDir, ...options.extra }));
  return { dir, configPath, claudeHome, dataDir, transcript, ledger: new Ledger(join(dataDir, 'ledger')), agents: [agent(SID)] };
}

async function boot(e: Env, overrides: BootOverrides = {}): Promise<RunningServer> {
  const server = await startServer(e.configPath, { listAgents: async () => e.agents, readCliVersion: async () => '2.1.308', runNotification: async () => undefined, judge: null, ...overrides });
  running.push(server);
  return server;
}

async function getJson<T>(server: RunningServer, path: string): Promise<T> {
  const response = await fetch(`${server.url}${path}`);
  return (await response.json()) as T;
}

const humanPrompt = (text: string, at: number, version?: string): string =>
  `${JSON.stringify({ type: 'user', uuid: `u-${String(at)}`, timestamp: new Date(at).toISOString(), isSidechain: false, origin: { kind: 'human' }, ...(version === undefined ? {} : { version }), message: { role: 'user', content: text } })}\n`;

const agentCall = (toolUseId: string, at: number, version?: string): string =>
  `${JSON.stringify({
    type: 'assistant',
    uuid: `a-${toolUseId}`,
    timestamp: new Date(at).toISOString(),
    isSidechain: false,
    ...(version === undefined ? {} : { version }),
    message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: toolUseId, name: 'Agent', input: { subagent_type: 'reviewer', description: 'Review the retry fix', prompt: 'Review it.' } }] },
  })}\n`;

/** The local calendar day of a time, as the ledger names its day files: 2026-10-22. */
function localDay(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The local time `daysAgo` days before today at hour:minute, so that a test is the same on any day and in any time zone. */
function daysAgoAt(daysAgo: number, hour: number, minute = 0): number {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  date.setHours(hour, minute, 0, 0);
  return date.getTime();
}

const ledgerLines = (e: Env, day: string): LedgerRow[] =>
  readFileSync(join(e.dataDir, 'ledger', `${day}.jsonl`), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as LedgerRow);

// ---------------------------------------------------------------------------------------------------------------------
// startServer
// ---------------------------------------------------------------------------------------------------------------------

describe('startServer: what it gives back', () => {
  it('returns the app, the store, the ledger, the bus, the config and the version, listening on loopback at the configured port', async () => {
    const e = env();

    const server = await boot(e);

    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(server.config).toMatchObject({ workspaceRoot: WORKSPACE, claudeHome: e.claudeHome, dataDir: e.dataDir });
    expect(server.cliVersion).toBe('2.1.308');
    expect(server.app.server.listening).toBe(true);
    expect(server.app.server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
    expect(server.store.get(SID)?.repo).toBe('Backend/storefront-server');
    expect(typeof server.stop).toBe('function');
    expect(server.ledger).toBeInstanceOf(Ledger);
    expect(errors).not.toHaveBeenCalled();
  });

  it('serves the learner, runs a pass with the injected model and never lists the learner directory as a session', async () => {
    const e = env();
    const server = await boot(e, { learnModel: { ask: async () => ({ output: { results: [] }, inputTokens: 1, outputTokens: 1, costUsd: 0 }) } });
    expect(await getJson(server, '/api/learn')).toMatchObject({ lessons: [], running: false, enabled: true });
    expect((await fetch(`${server.url}/api/learn/run`, { method: 'POST' })).status).toBe(202);
    await vi.waitFor(async () => expect(await getJson(server, '/api/learn')).toMatchObject({ running: false, lastRun: { ok: true } }));
    expect(existsSync(join(e.dataDir, 'learn', 'run'))).toBe(true);
    expect(e.ledger.query({ event: 'learn.ran' })).toHaveLength(1);
  });

  it('refuses the real learner model under vitest, so that a test cannot run the claude CLI', async () => {
    const server = await boot(env());
    for (const [at, text] of [[1000, 'the brief'], [2000, 'a follow-up']] as const) {
      server.ledger.append({ event: 'prompt', at, sessionId: 'x', repo: null, agentId: null, agentType: null, cliVersion: null, payload: { text, at } });
    }
    expect(await server.learner.run()).toMatchObject({ ok: false, reason: 'failed' });
  });

  it('counts the scorecard on the first request, with one scan per scorecard event, and not at boot', async () => {
    const e = env();
    const scan = vi.spyOn(Ledger.prototype, 'scan');
    try {
      const server = await boot(e);
      const asked = () => scan.mock.calls.map(([options]) => options?.event).filter((event) => event === 'kb.surfaced' || event === 'kb.confirmed');
      expect(asked()).toEqual([]);
      expect((await fetch(`${server.url}/api/kb/scorecard`)).status).toBe(200);
      await fetch(`${server.url}/api/kb/scorecard`);
      expect(asked()).toEqual(['kb.surfaced', 'kb.confirmed']);
    } finally {
      scan.mockRestore();
    }
  });

  it('listens on config.port', async () => {
    const free = await freePort();
    const e = env({ port: free });

    const server = await boot(e);

    expect(server.url).toBe(`http://127.0.0.1:${String(free)}`);
    expect((await fetch(`http://127.0.0.1:${String(free)}/api/sessions`)).status).toBe(200);
  });

  it('creates <dataDir>/ledger, <dataDir>/sessions and <dataDir>/statusline when they are missing', async () => {
    const e = env();
    expect(existsSync(e.dataDir)).toBe(false);

    await boot(e);

    expect(existsSync(join(e.dataDir, 'ledger'))).toBe(true);
    expect(existsSync(join(e.dataDir, 'sessions'))).toBe(true);
    expect(existsSync(join(e.dataDir, 'statusline'))).toBe(true);
  });

  it('creates the glossary and kb directories, serves their routes and reloads them when a file appears', async () => {
    const e = env();

    const server = await boot(e);

    expect(existsSync(join(e.dataDir, 'glossary', 'proposals'))).toBe(true);
    expect(existsSync(join(e.dataDir, 'kb', 'index.json'))).toBe(true);
    expect(await (await fetch(`${server.url}/api/glossary`)).json()).toEqual({ entries: [], invalid: [] });
    expect(await (await fetch(`${server.url}/api/kb`)).json()).toMatchObject({ notes: [] });
    expect((await fetch(`${server.url}/api/memory`)).status).toBe(200);

    const entry = { slug: 'zip-root', kind: 'term', term: 'zip root', aliases: [], names: [], meaning: 'm', not: null, examples: [], detail: null, scope: ['*'], priority: 0, related: [], sources: [], status: 'active', createdAt: 1, updatedAt: 1, updatedBy: 'x' };
    writeFileSync(join(e.dataDir, 'glossary', 'zip-root.json'), JSON.stringify(entry));
    await vi.waitFor(() => expect(server.glossary.get('zip-root')).not.toBeNull(), { timeout: 3000, interval: 25 });
  });

  it('puts the activity of rows the stores write on the bus, once, and not the rows the hook route announces itself', async () => {
    const server = await boot(env());
    const seen: string[] = [];
    server.bus.on('activity', (event) => seen.push(`${event.kind}: ${event.summary}`));
    const input = { title: 'Zip it', kind: 'fact' as const, when: { repos: ['*'], moment: null }, body: 'b', why: null, verify: null, tags: [], createdBy: { sessionId: null, repo: null, agentType: null, model: null } };

    server.kb.add(input);
    server.glossary.propose({ slug: 'zip', kind: 'term', term: 'zip', aliases: [], names: [], meaning: 'm', not: null, examples: [], detail: null, scope: ['*'], priority: 0, related: [], sources: [], createdAt: 0, updatedAt: 0, updatedBy: '', proposedBy: input.createdBy, evidence: null });
    await fetch(`${server.url}/api/hook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event: 'glossary.injected', payload: { mode: 'SessionStart', slugs: ['a'], bytes: 5 } }) });

    expect(seen).toEqual(['kb: Note: Zip it', 'glossary: Proposed term: zip', 'notify: Notified: zip proposed by an agent in the workspace', 'glossary: Injected 1 entries (5 chars)']);
  });

  it('knows the default config: the repo root config file, wherever the process runs', () => {
    expect(defaultConfigPath()).toBe(resolveConfigPath(REPO_ROOT));
    const cwd = process.cwd();
    process.chdir(tmpdir());
    try {
      expect(defaultConfigPath()).toBe(resolveConfigPath(REPO_ROOT));
    } finally {
      process.chdir(cwd);
    }
  });

  it('puts no handler on SIGINT or SIGTERM: that is for whoever runs it', async () => {
    const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];

    await boot(env());

    expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(before);
  });
});

describe('startServer: the window from the statusline (ruling R54)', () => {
  /** <dataDir>/statusline/<SID>.json, as hooks/taskmaster_statusline.py writes it. */
  function writeStatusline(e: Env, windowSize: number): void {
    mkdirSync(join(e.dataDir, 'statusline'), { recursive: true });
    writeFileSync(join(e.dataDir, 'statusline', `${SID}.json`), JSON.stringify({ session_id: SID, model: { id: 'claude-opus-5-5' }, context_window: { context_window_size: windowSize } }));
  }

  it('measures a session against the window of its statusline file, from the boot on, and against the next one the file reports', async () => {
    const e = env();
    writeStatusline(e, 400_000);
    const server = await boot(e);

    expect((await getJson<SessionSummary>(server, `/api/sessions/${SID}`)).tokens).toMatchObject({ windowSize: 400_000, windowSource: 'statusline' });

    writeStatusline(e, 1_000_000);

    await vi.waitFor(async () => expect((await getJson<SessionSummary>(server, `/api/sessions/${SID}`)).tokens).toMatchObject({ windowSize: 1_000_000, windowSource: 'statusline' }), { timeout: 3_000, interval: 50 });
  });

  it('reads the statusline files again once the watchers are watching: a file written while the boot read the sources is not lost', async () => {
    const e = env();
    let calls = 0;
    // The store has read the directory by the time it asks for the agents list, and the watchers start after: this file is no news to them.
    const listAgents = async (): Promise<AgentsEntry[]> => {
      calls += 1;
      if (calls === 1) writeStatusline(e, 400_000);
      return e.agents;
    };

    const server = await boot(e, { listAgents });

    expect((await getJson<SessionSummary>(server, `/api/sessions/${SID}`)).tokens).toMatchObject({ windowSize: 400_000, windowSource: 'statusline' });
  });
});

describe('startServer: the routes', () => {
  it('serves the sessions with what the history backfill read from the transcripts', async () => {
    const server = await boot(env());

    const sessions = await getJson<SessionSummary[]>(server, '/api/sessions');
    const one = await getJson<SessionSummary>(server, `/api/sessions/${SID}`);
    const transcript = await getJson<TranscriptPage>(server, `/api/sessions/${SID}/transcript`);

    expect(sessions.map((s) => s.sessionId)).toEqual([SID]);
    expect(one).toMatchObject({ sessionId: SID, repo: 'Backend/storefront-server', title: 'Plan the orchestrator retry fix', model: 'claude-opus-5-5', state: 'waiting' });
    expect(one.subagents).toHaveLength(1);
    expect(transcript.rows).toHaveLength(8);
    expect((await fetch(`${server.url}/api/sessions/nope`)).status).toBe(404);
  });

  it('serves the ledger and the activity feed from the ledger it writes', async () => {
    const server = await boot(env());

    const ledger = await getJson<LedgerRow[]>(server, '/api/ledger');
    const prompts = await getJson<LedgerRow[]>(server, '/api/ledger?event=prompt');
    const activity = await getJson<ActivityEvent[]>(server, '/api/activity');

    expect(ledger.map((row) => row.event).toSorted()).toEqual(['prompt', 'spawn']);
    expect(prompts).toHaveLength(1);
    expect(activity.map((event) => event.kind).toSorted()).toEqual(['prompt', 'subagent.start']);
    expect(activity.map((event) => event.ledgerId).toSorted()).toEqual(ledger.map((row) => row.id).toSorted());
  });

  it('takes hook events at POST /api/hook: 204, a ledger row with the cliVersion, the session updated, the activity announced', async () => {
    const e = env();
    const server = await boot(e);
    const stream = await openStream(server.url);

    const response = await fetch(`${server.url}/api/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        event: 'PreToolUse',
        payload: { session_id: SID, cwd: REPO_DIR, transcript_path: e.transcript, tool_name: 'Bash', tool_input: { description: 'List files' } },
      }),
    });

    expect(response.status).toBe(204);
    const rows = e.ledger.query({ event: 'hook.PreToolUse' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: SID, repo: 'Backend/storefront-server', cliVersion: '2.1.308' });
    expect(server.store.get(SID)?.activity).toBe('Running Bash: List files');
    const frame = await stream.until((f) => f.startsWith('event: activity'));
    expect(dataOf(frame ?? '')).toMatchObject({ kind: 'tool', summary: 'Running Bash: List files', sessionId: SID, ledgerId: rows[0].id });
  });

  it('streams session updates at GET /api/events', async () => {
    const e = env();
    const server = await boot(e);
    const stream = await openStream(server.url);

    await fetch(`${server.url}/api/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'PreToolUse', payload: { session_id: SID, cwd: REPO_DIR, tool_name: 'Read', tool_input: { file_path: '/x/y.ts' } } }),
    });

    const frame = await stream.until((f) => f.startsWith('event: session'));
    expect(stream.response.headers.get('content-type')).toBe('text/event-stream');
    expect(dataOf(frame ?? '')).toMatchObject({ sessionId: SID, activity: 'Running Read: /x/y.ts' });
  });

  it('lets a dozen browsers listen at once without Node warning about listeners', async () => {
    const emitWarning = vi.spyOn(process, 'emitWarning');
    const server = await boot(env());

    const streams = await Promise.all(Array.from({ length: 12 }, () => openStream(server.url)));
    await vi.waitFor(() => expect(server.store.listenerCount('session')).toBeGreaterThanOrEqual(12));

    expect(streams).toHaveLength(12);
    expect(emitWarning).not.toHaveBeenCalled();
  });
});

describe('startServer: the ledger rows of the history backfill', () => {
  it('appends one spawn row and one prompt row for the fixture, with the fields the brief names', async () => {
    const e = env();

    await boot(e);

    const spawns = e.ledger.query({ event: 'spawn' });
    const prompts = e.ledger.query({ event: 'prompt' });
    expect(e.ledger.query()).toHaveLength(2);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({
      v: 1,
      event: 'spawn',
      sessionId: SID,
      repo: 'Backend/storefront-server',
      agentId: 'a5c2e91f7b3d40a68',
      agentType: 'researcher',
      cliVersion: '2.1.281',   // the Claude Code that wrote the row of the Agent call, not the one the server read at boot
    });
    expect(spawns[0].at).toBe(Date.parse('2026-09-24T08:03:52.640Z'));   // the time of the Agent call, not the time of the boot (ruling R28)
    expect(spawns[0].payload).toEqual({
      toolUseId: FIXTURE_AGENT_CALL,
      type: 'researcher',
      description: 'Survey hydrate retry behaviour',
      prompt: FIXTURE_AGENT_PROMPT,
      model: 'claude-sonnet-5-5',
      status: 'done',
      startedAt: Date.parse('2026-09-24T08:03:52.640Z'),
      finishedAt: Date.parse('2026-09-24T08:03:53.281Z'),
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ event: 'prompt', sessionId: SID, repo: 'Backend/storefront-server', agentId: null, agentType: null, cliVersion: '2.1.281' });
    expect(prompts[0].at).toBe(Date.parse('2026-09-24T08:03:41.120Z'));   // the time of the prompt
    expect(prompts[0].payload).toEqual({ text: FIXTURE_PROMPT, at: Date.parse('2026-09-24T08:03:41.120Z') });
  });

  it('leaves the cliVersion null when it could not be read and the rows carry none', async () => {
    const e = env({ transcript: false });
    writeFileSync(e.transcript, humanPrompt('no version on this row', Date.parse('2026-09-24T08:10:00.000Z')) + agentCall('toolu_a', Date.parse('2026-09-24T08:11:00.000Z')));

    const server = await boot(e, { readCliVersion: async () => null });

    expect(server.cliVersion).toBeNull();
    expect(e.ledger.query().map((row) => row.cliVersion)).toEqual([null, null]);
  });

  it('keeps the version of the rows of the transcript when the one the server reads at boot is not known', async () => {
    const e = env();

    const server = await boot(e, { readCliVersion: async () => null });

    expect(server.cliVersion).toBeNull();
    expect(e.ledger.query().map((row) => row.cliVersion)).toEqual(['2.1.281', '2.1.281']);
  });

  // Ruling R47: a row says which Claude Code it comes from. A prompt or an Agent call found in a transcript was written by the Claude Code
  // that stamped the row, then by the one the session runs under now (its registry file), then by the one the server found at boot.
  describe('the cliVersion of a spawn or a prompt row', () => {
    const at = (time: string): number => Date.parse(`2026-09-24T${time}Z`);
    const registryFile = (e: Env, version: string): void =>
      writeFileSync(
        join(e.claudeHome, 'sessions', `${String(process.pid)}.json`),
        JSON.stringify({ pid: process.pid, sessionId: SID, cwd: REPO_DIR, startedAt: at('08:00:00'), updatedAt: at('08:00:00'), kind: 'interactive', name: 'n', status: 'idle', version }),
      );
    const versions = (e: Env, event: string): (string | null)[] => e.ledger.query({ event }).toReversed().map((row) => row.cliVersion);

    it('is the version of the transcript row it was found in', async () => {
      const e = env({ transcript: false });
      registryFile(e, '2.1.299');
      writeFileSync(e.transcript, humanPrompt('one', at('08:10:00'), '2.1.270') + humanPrompt('two', at('08:11:00'), '2.1.271') + agentCall('toolu_a', at('08:12:00'), '2.1.272'));

      await boot(e);   // the boot reads the version of `claude` as 2.1.308

      expect(versions(e, 'prompt')).toEqual(['2.1.270', '2.1.271']);
      expect(versions(e, 'spawn')).toEqual(['2.1.272']);
    });

    it('is the version in the registry file of its session when its row has none, and the one read at boot when the session has none either', async () => {
      const withRegistry = env({ transcript: false });
      registryFile(withRegistry, '2.1.299');
      writeFileSync(withRegistry.transcript, humanPrompt('one', at('08:10:00')) + agentCall('toolu_a', at('08:12:00')) + humanPrompt('two', at('08:13:00'), '2.1.270'));
      const withoutRegistry = env({ transcript: false });
      writeFileSync(withoutRegistry.transcript, humanPrompt('one', at('08:10:00')) + agentCall('toolu_a', at('08:12:00')));

      await boot(withRegistry);
      await boot(withoutRegistry);

      expect(versions(withRegistry, 'prompt')).toEqual(['2.1.299', '2.1.270']);
      expect(versions(withRegistry, 'spawn')).toEqual(['2.1.299']);
      expect(versions(withoutRegistry, 'prompt')).toEqual(['2.1.308']);
      expect(versions(withoutRegistry, 'spawn')).toEqual(['2.1.308']);
    });

    it('is the version of the row for a prompt added to a transcript while the server runs', async () => {
      const e = env({ transcript: false });
      registryFile(e, '2.1.299');
      writeFileSync(e.transcript, humanPrompt('first', at('08:10:00'), '2.1.270'));
      await boot(e);

      appendFileSync(e.transcript, humanPrompt('later one', Date.now(), '2.1.300') + humanPrompt('later two', Date.now() + 1000));
      await sleep(900);

      expect(versions(e, 'prompt')).toEqual(['2.1.270', '2.1.300', '2.1.299']);
    });
  });

  it('stamps a hook row with the version in the registry file of its session, not the one read at boot', async () => {
    const e = env();
    writeFileSync(
      join(e.claudeHome, 'sessions', `${String(process.pid)}.json`),
      JSON.stringify({ pid: process.pid, sessionId: SID, cwd: REPO_DIR, startedAt: Date.now() - 60_000, updatedAt: Date.now(), kind: 'interactive', name: 'n', status: 'idle', version: '2.1.299' }),
    );
    const server = await boot(e);

    await fetch(`${server.url}/api/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'PreToolUse', payload: { session_id: SID, cwd: REPO_DIR, tool_name: 'Read', tool_input: { file_path: '/x/y.ts' } } }),
    });

    expect(e.ledger.query({ event: 'hook.PreToolUse' }).map((row) => row.cliVersion)).toEqual(['2.1.299']);
    expect(server.cliVersion).toBe('2.1.308');
  });

  it('appends the rows of a session outside the workspace as well, with its cwd as the repo', async () => {
    const e = env();
    e.agents = [agent(SID, { cwd: '/Users/meet/personal/notes' })];

    await boot(e);

    expect(e.ledger.query().map((row) => row.repo)).toEqual(['/Users/meet/personal/notes', '/Users/meet/personal/notes']);
  });

  it('stop shuts the terminal hub down', async () => {
    const server = await boot(env());
    const closeAll = vi.spyOn(server.hub, 'closeAll');
    await server.stop();
    expect(closeAll).toHaveBeenCalledTimes(1);
  });

  it('writes a row for every prompt, including one the human typed before with the same words: the time tells them apart', async () => {
    const e = env();
    appendFileSync(e.transcript, humanPrompt('continue', Date.parse('2026-09-24T09:00:00.000Z')));
    appendFileSync(e.transcript, humanPrompt('continue', Date.parse('2026-09-24T09:05:00.000Z')));

    await (await boot(e)).stop();
    await boot(e);

    const prompts = e.ledger.query({ event: 'prompt' });
    expect(prompts.map((row) => row.payload.text).toSorted()).toEqual(['continue', 'continue', FIXTURE_PROMPT].toSorted());
    expect(new Set(prompts.map((row) => row.payload.at)).size).toBe(3);
  });

  it('writes a null repo for a session whose working directory is not known', async () => {
    const e = env();
    e.agents = [agent(SID, { cwd: '' })];

    await boot(e);

    expect(e.ledger.query().map((row) => row.repo)).toEqual([null, null]);
  });

  it('does nothing for a session that has no transcript', async () => {
    const e = env({ transcript: false });

    const server = await boot(e);

    expect(e.ledger.query()).toEqual([]);
    expect(server.store.get(SID)).toBeDefined();
  });

  it('keeps the row of a prompt longer than 32 KB small: the text is cut to its size and hash, with its first 120 characters beside them', async () => {
    const e = env();
    appendFileSync(e.transcript, humanPrompt(`Please review this: ${'x'.repeat(40_000)}`, Date.parse('2026-09-24T08:10:00.000Z')));

    await boot(e);

    const prompts = e.ledger.query({ event: 'prompt' });
    expect(prompts).toHaveLength(2);
    expect(prompts[0].payload.text).toEqual({ truncated: true, bytes: 40_020, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(prompts[0].payload.preview).toBe(`Please review this: ${'x'.repeat(99)}…`);
  });

  it('gives a prompt longer than 32 KB its line in the feed: its size, and what it began with', async () => {
    const e = env();
    appendFileSync(e.transcript, humanPrompt(`Please review this: ${'x'.repeat(40_000)}`, Date.parse('2026-09-24T08:10:00.000Z')));
    const server = await boot(e);

    const feed = await getJson<ActivityEvent[]>(server, '/api/activity');

    expect(feed.filter((event) => event.kind === 'prompt').map((event) => event.summary)).toEqual([
      `Prompt (39 KB): Please review this: ${'x'.repeat(99)}…`,
      FIXTURE_PROMPT,
    ]);
  });
});

const BOUNDED_BOOT_SCANS = new Set(['notify.sent', 'hook.Stop', 'hook.PreToolUse', 'glossary.injected', 'glossary.selected', 'glossary.missed']);

describe('startServer: booting again over the same ledger (R26)', () => {
  it('appends no new spawn or prompt row on the second boot: the history is in the ledger already', async () => {
    const e = env();
    const first = await boot(e);
    const spawns = e.ledger.query({ event: 'spawn' });
    const prompts = e.ledger.query({ event: 'prompt' });
    await first.stop();
    expect(spawns).toHaveLength(1);
    expect(prompts).toHaveLength(1);

    const second = await boot(e);

    expect(e.ledger.query({ event: 'spawn' })).toEqual(spawns);
    expect(e.ledger.query({ event: 'prompt' })).toEqual(prompts);
    expect(e.ledger.query()).toHaveLength(2);
    expect(second.store.get(SID)?.subagents).toHaveLength(1);   // the second boot did read the transcript
  });

  it('does not repeat a prompt that was too long to keep: its row holds the hash of the text, and so does its key', async () => {
    const e = env();
    appendFileSync(e.transcript, humanPrompt('y'.repeat(50_000), Date.parse('2026-09-24T08:10:00.000Z')));
    const first = await boot(e);
    const rows = e.ledger.query();
    await first.stop();

    await (await boot(e)).stop();
    await (await boot(e)).stop();

    expect(rows).toHaveLength(3);
    expect(e.ledger.query()).toEqual(rows);
  });

  it('appends only what is new: a prompt and an Agent call that came in while the server was down', async () => {
    const e = env();
    await (await boot(e)).stop();
    const before = e.ledger.query();
    appendFileSync(e.transcript, humanPrompt('one more thing', Date.parse('2026-09-24T09:00:00.000Z')));
    appendFileSync(e.transcript, agentCall('toolu_new_one', Date.parse('2026-09-24T09:00:05.000Z')));

    await boot(e);

    const added = e.ledger.query().filter((row) => !before.some((old) => old.id === row.id));
    expect(added.map((row) => row.event).toSorted()).toEqual(['prompt', 'spawn']);
    expect(added.find((row) => row.event === 'prompt')?.payload).toMatchObject({ text: 'one more thing' });
    expect(added.find((row) => row.event === 'spawn')?.payload).toMatchObject({ toolUseId: 'toolu_new_one', type: 'reviewer' });
  });

  // Ruling R49: a forked session starts with a copy of the history of the session it was forked from. Those are the same prompts and the
  // same Agent calls, and the ledger has them once, whichever session is read first: the oldest, which is the one they came from.
  describe('a forked session (ruling R49)', () => {
    const FORK = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';
    const forkOf = (e: Env): void => {
      copyFileSync(e.transcript, join(e.claudeHome, 'projects', '-x', `${FORK}.jsonl`));
      appendFileSync(join(e.claudeHome, 'projects', '-x', `${FORK}.jsonl`), humanPrompt('only in the fork', Date.parse('2026-09-24T09:30:00.000Z')));
    };

    it('does not write its copied history again: the same prompts and Agent calls under another session id are in the ledger already', async () => {
      const e = env();
      await (await boot(e)).stop();
      expect(e.ledger.query({ event: 'spawn' })).toHaveLength(1);
      forkOf(e);
      e.agents = [agent(SID), agent(FORK)];

      await boot(e);

      expect(e.ledger.query({ event: 'spawn' }).map((row) => row.sessionId)).toEqual([SID]);
      // the prompt of the fixture is in the ledger once, as the first session's; the fork's own prompt is new
      expect(e.ledger.query({ event: 'prompt' }).map((row) => [row.sessionId, (row.payload as { text: string }).text])).toEqual([
        [FORK, 'only in the fork'],
        [SID, FIXTURE_PROMPT],
      ]);
    });

    it('gives the rows of the history it shares to the session that started first, in one boot, whichever session was updated last', async () => {
      const e = env();
      forkOf(e);
      e.agents = [agent(SID, { startedAt: Date.now() - 3 * 3_600_000 }), agent(FORK, { startedAt: Date.now() - 3_600_000 })];

      await boot(e);

      expect(e.ledger.query({ event: 'spawn' }).map((row) => row.sessionId)).toEqual([SID]);
      expect(e.ledger.query({ event: 'prompt' }).filter((row) => (row.payload as { text: string }).text === FIXTURE_PROMPT).map((row) => row.sessionId)).toEqual([SID]);
    });

    it('gives them to the fork when the fork is the session that started first (the first one read has them)', async () => {
      const e = env();
      forkOf(e);
      e.agents = [agent(SID, { startedAt: Date.now() - 3_600_000 }), agent(FORK, { startedAt: Date.now() - 3 * 3_600_000 })];

      await boot(e);

      expect(e.ledger.query({ event: 'spawn' }).map((row) => row.sessionId)).toEqual([FORK]);
      expect(e.ledger.query({ event: 'prompt' }).filter((row) => (row.payload as { text: string }).text === FIXTURE_PROMPT).map((row) => row.sessionId)).toEqual([FORK]);
    });

    it('does not write the history of a fork that starts while the server runs, though the fork is read from its first line', async () => {
      const e = env();
      const server = await boot(e);
      expect(e.ledger.query()).toHaveLength(2);

      forkOf(e);
      e.agents = [agent(SID), agent(FORK)];
      await server.store.refreshSessions();
      server.store.refreshTranscript(FORK);

      expect(e.ledger.query({ event: 'spawn' })).toHaveLength(1);
      expect(e.ledger.query({ event: 'prompt' }).map((row) => (row.payload as { text: string }).text)).toEqual(['only in the fork', FIXTURE_PROMPT]);
    });
  });

  // The scan of the ledger that finds what is there reads the days from the oldest session on (ruling R46); the history of a session that
  // was resumed, whose transcript goes back before it started, is found all the same.
  describe('what the boot reads of the ledger (rulings R26 and R46)', () => {
    const HOUR = 3_600_000;
    const expectBootBoundedNotifyScan = (asked: ({ event?: string; since?: number } | undefined)[], before: number, after: number): void => {
      const sent = asked.filter((options) => options?.event === 'notify.sent');
      expect(sent).toHaveLength(1);
      expect(sent[0]?.since).toBeGreaterThanOrEqual(before - 24 * HOUR);
      expect(sent[0]?.since).toBeLessThanOrEqual(after - 24 * HOUR);
      const stops = asked.filter((options) => options?.event === 'hook.Stop');
      expect(stops).toHaveLength(1);
      expect(stops[0]?.since).toBeGreaterThanOrEqual(before - 7 * 24 * HOUR);
      expect(stops[0]?.since).toBeLessThanOrEqual(after - 7 * 24 * HOUR);
      const selector = asked.filter((options) => options?.event?.startsWith('glossary.') === true || options?.event === 'hook.PreToolUse');
      expect(selector.length).toBeGreaterThan(0);
      for (const options of selector) expect(options?.since).toBeGreaterThanOrEqual(before - 3 * 24 * HOUR);
    };

    it('reads the rows of the days from the day before the oldest session started, and no older ones', async () => {
      const e = env({ transcript: false });
      const startedAt = Date.now() - 2 * HOUR;
      writeFileSync(e.transcript, humanPrompt('recent', Date.now() - HOUR) + agentCall('toolu_recent', Date.now() - HOUR / 2));
      e.agents = [agent(SID, { startedAt })];
      const scan = vi.spyOn(Ledger.prototype, 'scan');

      const before = Date.now();
      await boot(e);
      const after = Date.now();

      const asked = scan.mock.calls.map(([options]) => options);
      expect(asked.filter((options) => !BOUNDED_BOOT_SCANS.has(options?.event ?? ''))).toEqual([
        { event: 'spawn', since: startedAt },
        { event: 'prompt', since: startedAt },
      ]);
      expectBootBoundedNotifyScan(asked, before, after);
    });

    it('reads the days from the oldest of the sessions that are there, whichever it is', async () => {
      const e = env({ transcript: false });
      const other = 'c1a2b3c4-0000-4000-8000-0000000000aa';
      const oldest = Date.now() - 5 * 24 * HOUR;
      writeFileSync(e.transcript, humanPrompt('recent', Date.now() - HOUR));
      writeFileSync(join(e.claudeHome, 'projects', '-x', `${other}.jsonl`), humanPrompt('older', oldest + HOUR));
      e.agents = [agent(SID, { startedAt: Date.now() - HOUR }), agent(other, { startedAt: oldest }), agent('d1a2b3c4-0000-4000-8000-0000000000bb', { startedAt: 0 })];
      const scan = vi.spyOn(Ledger.prototype, 'scan');

      const before = Date.now();
      await boot(e);
      const after = Date.now();

      const asked = scan.mock.calls.map(([options]) => options);
      expect(asked.filter((options) => !BOUNDED_BOOT_SCANS.has(options?.event ?? '')).map((options) => options?.since)).toEqual([oldest, oldest]);   // a session whose start is not known does not count
      expectBootBoundedNotifyScan(asked, before, after);
    });

    it('does not write again the history of a session that was resumed: its transcript goes back before the day it started this time', async () => {
      const e = env({ transcript: false });
      const tenDaysAgo = daysAgoAt(10, 9);
      writeFileSync(e.transcript, humanPrompt('from ten days ago', tenDaysAgo) + agentCall('toolu_old', tenDaysAgo + 60_000) + humanPrompt('from today', Date.now() - HOUR));
      e.agents = [agent(SID, { startedAt: tenDaysAgo - HOUR })];
      await (await boot(e)).stop();
      const before = e.ledger.query();
      expect(before).toHaveLength(3);

      e.agents = [agent(SID, { startedAt: Date.now() - 2 * HOUR })];   // resumed today: the process started two hours ago
      await (await boot(e)).stop();
      await (await boot(e)).stop();

      expect(e.ledger.query()).toEqual(before);
    });
  });
});

// Ruling R28: a ledger row's time is the time of the event, so that the history the boot writes is dated by when it happened and not by
// when the server was started, and the day file of a row is the day of its event.
describe('startServer: the time of the rows it writes (ruling R28)', () => {
  /** Two sessions with prompts two days old that interleave, so that no order of reading the sessions gives the order of the times. */
  function oldHistory(): { e: Env; times: Record<'nine' | 'ten' | 'tenThirty' | 'eleven' | 'twelve', number>; other: string } {
    const e = env({ transcript: false });
    const other = 'c1a2b3c4-0000-4000-8000-0000000000aa';
    const times = { nine: daysAgoAt(2, 9), ten: daysAgoAt(2, 10), tenThirty: daysAgoAt(2, 10, 30), eleven: daysAgoAt(2, 11), twelve: daysAgoAt(2, 12) };
    writeFileSync(e.transcript, humanPrompt('A at ten', times.ten) + agentCall('toolu_a1', times.tenThirty) + humanPrompt('A at noon', times.twelve));
    writeFileSync(join(e.claudeHome, 'projects', '-x', `${other}.jsonl`), humanPrompt('B at nine', times.nine) + humanPrompt('B at eleven', times.eleven));
    e.agents = [agent(SID), agent(other)];
    return { e, times, other };
  }

  it('writes the history into the day file of the day it happened, in the order of the times, whichever session is read first', async () => {
    const { e, times } = oldHistory();

    await boot(e);

    const day = localDay(times.ten);
    expect(day).not.toBe(localDay(Date.now()));
    expect(readdirSync(join(e.dataDir, 'ledger'))).toEqual([`${day}.jsonl`]);   // nothing is filed under the day of the boot
    const rows = ledgerLines(e, day);
    expect(rows.map((row) => [row.event, row.at])).toEqual([
      ['prompt', times.nine],
      ['prompt', times.ten],
      ['spawn', times.tenThirty],
      ['prompt', times.eleven],
      ['prompt', times.twelve],
    ]);
    expect(rows.map((row) => row.payload.text ?? row.payload.toolUseId)).toEqual(['B at nine', 'A at ten', 'toolu_a1', 'B at eleven', 'A at noon']);
    for (const row of rows) expect(row.payload.at ?? row.payload.startedAt, row.event).toBe(row.at);   // the row says what its payload says
  });

  it('reads back from the ledger by the time of the event: query by since and until finds the history where it happened', async () => {
    const { e, times } = oldHistory();
    await boot(e);

    expect(e.ledger.query({ since: times.ten, until: times.eleven }).map((row) => row.at)).toEqual([times.eleven, times.tenThirty, times.ten]);
    expect(e.ledger.query({ since: daysAgoAt(1, 0) })).toEqual([]);   // nothing was written for yesterday or today
  });

  it('shows the real times in the activity feed, newest event first', async () => {
    const { e, times } = oldHistory();
    const server = await boot(e);

    const activity = await getJson<ActivityEvent[]>(server, '/api/activity');

    expect(activity.map((event) => event.at)).toEqual([times.twelve, times.eleven, times.tenThirty, times.ten, times.nine]);
    expect(activity.map((event) => event.summary)).toEqual(['A at noon', 'B at eleven', 'Spawned reviewer: Review the retry fix', 'A at ten', 'B at nine']);
  });

  it('appends nothing on the second boot, and leaves the day file as it was', async () => {
    const { e, times } = oldHistory();
    await (await boot(e)).stop();
    const file = join(e.dataDir, 'ledger', `${localDay(times.ten)}.jsonl`);
    const before = readFileSync(file, 'utf8');

    await boot(e);

    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(readdirSync(join(e.dataDir, 'ledger'))).toEqual([`${localDay(times.ten)}.jsonl`]);
  });

  it('writes a row whose event has no time of its own at the time of writing, in the file of today', async () => {
    const e = env({ transcript: false });
    writeFileSync(e.transcript, `${JSON.stringify({ type: 'user', uuid: 'u-1', isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: 'a prompt with no timestamp' } })}\n`);
    const before = Date.now();

    await boot(e);

    const [row] = e.ledger.query({ event: 'prompt' });
    expect(row.payload).toEqual({ text: 'a prompt with no timestamp', at: 0 });
    expect(row.at).toBeGreaterThanOrEqual(before);
    expect(row.at).toBeLessThanOrEqual(Date.now());
    expect(readdirSync(join(e.dataDir, 'ledger'))).toEqual([`${localDay(row.at)}.jsonl`]);
  });

  it('dates an event that has no time by the moment it is found, so it comes after the rows of today that have one', async () => {
    const e = env({ transcript: false });
    const justBefore = Date.now() - 2_000;
    const withoutTime = `${JSON.stringify({ type: 'user', uuid: 'u-0', isSidechain: false, origin: { kind: 'human' }, message: { role: 'user', content: 'a prompt with no timestamp' } })}\n`;
    writeFileSync(e.transcript, withoutTime + humanPrompt('two seconds before the boot', justBefore));   // the one without a time is first in the transcript

    await boot(e);

    const rows = ledgerLines(e, localDay(justBefore));
    expect(rows.map((row) => row.payload.text)).toEqual(['two seconds before the boot', 'a prompt with no timestamp']);
    expect(rows[0].at).toBe(justBefore);
    expect(rows[1].at).toBeGreaterThan(justBefore);
  });

  it('gives a row that is written later the time of its event too: a prompt added to a transcript after the boot', async () => {
    const e = env();
    const server = await boot(e);
    const stream = await openStream(server.url);
    const yesterday = daysAgoAt(1, 15);

    appendFileSync(e.transcript, humanPrompt('said yesterday, written now', yesterday));

    const frame = await stream.until((f) => f.startsWith('event: activity'), 4000);
    const [row] = e.ledger.query({ event: 'prompt', since: yesterday, until: yesterday });
    expect(row).toMatchObject({ at: yesterday, payload: { text: 'said yesterday, written now', at: yesterday } });
    expect(readdirSync(join(e.dataDir, 'ledger')).toSorted()).toEqual([`${localDay(Date.parse('2026-09-24T08:03:41.120Z'))}.jsonl`, `${localDay(yesterday)}.jsonl`].toSorted());
    expect(dataOf(frame ?? '')).toMatchObject({ kind: 'prompt', at: yesterday, ledgerId: row.id });
  });
});

// Ruling R29: the server listens on loopback, but a web page can reach it there under another name (DNS rebinding), and a page that
// does can read the transcripts. A request is for this server only when its Host is localhost, 127.0.0.1 or ::1.
describe('startServer: the Host header (ruling R29)', () => {
  const FORBIDDEN_BODY = { error: 'forbidden host' };
  const ALLOWED = ['localhost:4242', '127.0.0.1:4242', '[::1]:4242', 'localhost', '127.0.0.1', '[::1]', 'LOCALHOST:5173', 'LocalHost', '127.0.0.1:80'];
  const FORBIDDEN = [
    'evil.example:4242',
    'evil.example',
    '127.0.0.1.evil.example',
    '127.0.0.1.evil.example:4242',
    'localhost.evil.example:4242',
    'xlocalhost:4242',
    '127.0.0.2:4242',
    '0.0.0.0:4242',
    '192.168.1.20:4242',
    '[::2]:4242',
    '[::1]x:4242',
    '[localhost]:4242',   // only an IPv6 literal goes in brackets
    '[127.0.0.1]:4242',
    '[LocalHost]',
    '[0:0:0:0:0:0:0:1]:4242',   // loopback too, but the list is exact: ::1
    'localhost:abc',
    'localhost:',
    'localhost:4242:80',
    'localhost@evil.example',
    'evil.example:4242@localhost',
    'localhost.',
  ];

  /** Sends the text to the port as it is and gives back what the server wrote until it closed the connection. */
  function raw(port: number, request: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect({ port, host: '127.0.0.1' }, () => socket.write(request));
      let received = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => (received += chunk));
      socket.on('close', () => resolve(received));
      socket.on('error', reject);
      setTimeout(() => socket.destroy(), 3000).unref();
    });
  }

  const statusOf = (response: string): string => /^HTTP\/1\.[01] (\d{3})/.exec(response)?.[1] ?? 'no status';
  const bodyOf = (response: string): string => response.slice(response.indexOf('\r\n\r\n') + 4);

  it('lets a request through whose Host is localhost, 127.0.0.1 or [::1], with or without a port, in any case: to a GET route and to the hook route', async () => {
    const e = env();
    const server = await boot(e);

    for (const host of ALLOWED) {
      const sessions = await server.app.inject({ method: 'GET', url: '/api/sessions', headers: { host } });
      const hook = await server.app.inject({ method: 'POST', url: '/api/hook', headers: { host }, payload: { event: 'Stop', payload: { session_id: SID, cwd: REPO_DIR } } });

      expect([host, sessions.statusCode, hook.statusCode]).toEqual([host, 200, 204]);
    }
    expect(e.ledger.query({ event: 'hook.Stop' })).toHaveLength(ALLOWED.length);
  });

  it('answers 403 { error: "forbidden host" } to any other Host, on a GET route, on the hook route and on the stream, and runs none of them', async () => {
    const e = env();
    const server = await boot(e);
    const rowsBefore = e.ledger.query().length;
    const streamsBefore = server.store.listenerCount('session');

    for (const host of FORBIDDEN) {
      const sessions = await server.app.inject({ method: 'GET', url: '/api/sessions', headers: { host } });
      const transcript = await server.app.inject({ method: 'GET', url: `/api/sessions/${SID}/transcript`, headers: { host } });
      const hook = await server.app.inject({ method: 'POST', url: '/api/hook', headers: { host }, payload: { event: 'Stop', payload: { session_id: SID, cwd: REPO_DIR } } });
      const events = await server.app.inject({ method: 'GET', url: '/api/events', headers: { host } });
      const ledger = await server.app.inject({ method: 'GET', url: '/api/ledger', headers: { host } });

      for (const response of [sessions, transcript, hook, events, ledger]) {
        expect([host, response.statusCode, response.json()]).toEqual([host, 403, FORBIDDEN_BODY]);
      }
    }
    expect(e.ledger.query()).toHaveLength(rowsBefore);   // no hook was written
    expect(server.store.listenerCount('session')).toBe(streamsBefore);   // no stream was opened
  });

  it('is in front of every route, the ones that do not exist included', async () => {
    const server = await boot(env());

    const missing = await server.app.inject({ method: 'GET', url: '/api/nothing-here', headers: { host: 'evil.example' } });
    const missingLocal = await server.app.inject({ method: 'GET', url: '/api/nothing-here', headers: { host: 'localhost:4242' } });

    expect(missing.statusCode).toBe(403);
    expect(missingLocal.statusCode).toBe(404);
  });

  it('refuses a request that has no Host header at all (HTTP/1.0 or 1.1) or an empty one, whatever the route', async () => {
    const e = env();
    const server = await boot(e);
    const port = Number(new URL(server.url).port);
    const rowsBefore = e.ledger.query().length;
    const body = JSON.stringify({ event: 'Stop', payload: { session_id: SID, cwd: REPO_DIR } });

    const responses = [
      await raw(port, 'GET /api/sessions HTTP/1.0\r\n\r\n'),
      await raw(port, 'GET /api/sessions HTTP/1.1\r\nConnection: close\r\n\r\n'),
      await raw(port, 'GET /api/sessions HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n'),
      await raw(port, 'GET /api/events HTTP/1.0\r\n\r\n'),
      await raw(port, `POST /api/hook HTTP/1.1\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`),
    ];

    for (const response of responses) {
      expect(statusOf(response), response).toBe('403');
      expect(JSON.parse(bodyOf(response))).toEqual(FORBIDDEN_BODY);
    }
    expect(e.ledger.query()).toHaveLength(rowsBefore);
  });

  it('lets the relay hook through: the real script posts to 127.0.0.1, and its event is written', async () => {
    const e = env();
    const server = await boot(e);
    const { TASKMASTER_DISABLE: _disabled, TASKMASTER_PORT: _port, ...environment } = process.env;
    const payload = JSON.stringify({ session_id: SID, cwd: REPO_DIR, tool_name: 'Bash', tool_input: { description: 'List files' } });

    await new Promise<void>((resolve, reject) => {
      const child = execFile('python3', [join(REPO_ROOT, 'hooks', 'taskmaster_hook.py'), 'PreToolUse'], { env: { ...environment, TASKMASTER_PORT: new URL(server.url).port }, timeout: 15_000 }, (error) =>
        error === null ? resolve() : reject(error),
      );
      child.stdin?.end(payload);
    });

    // the script swallows every error and always exits 0, so what shows that the request got through is the row
    expect(e.ledger.query({ event: 'hook.PreToolUse' })).toHaveLength(1);
    expect(server.store.get(SID)?.activity).toBe('Running Bash: List files');
  });

  it('lets a real connection through, whatever name it uses for loopback: the stream included', async () => {
    const server = await boot(env());
    const port = Number(new URL(server.url).port);

    for (const host of ['localhost:5173', '[::1]:4242', '127.0.0.1']) {
      const response = await new Promise<{ status: number | undefined; type: string | undefined }>((resolve, reject) => {
        const request = httpGet({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: host } }, (res) => {
          resolve({ status: res.statusCode, type: res.headers['content-type'] });
          request.destroy();
        });
        request.on('error', reject);
      });

      expect(response, host).toEqual({ status: 200, type: 'text/event-stream' });
    }
    expect((await fetch(`${server.url}/api/sessions`)).status).toBe(200);   // the Host fetch sends is 127.0.0.1:<port>
  });
});

// A browser sends `Origin` on a request that a page of another site makes (a form that posts to http://127.0.0.1:4242/api/hook, a fetch),
// and the page of the board sends its own, which is the loopback address it was loaded from. The relay hook, curl and the CLI send none.
describe('startServer: the Origin header', () => {
  const FORBIDDEN_BODY = { error: 'forbidden origin' };
  const ALLOWED = ['http://localhost:5173', 'http://localhost', 'http://127.0.0.1:4242', 'http://127.0.0.1', 'http://[::1]:5173', 'https://localhost:8443', 'HTTP://LOCALHOST:5173'];
  const FORBIDDEN = [
    'https://evil.example',
    'http://evil.example:5173',
    'http://localhost.evil.example:5173',
    'http://127.0.0.1.evil.example',
    'http://127.0.0.2:4242',
    'http://0.0.0.0:4242',
    'null',   // what a sandboxed frame, a local file or some redirects send
    'file://',
    '',
    'ftp://localhost',
    'localhost:5173',
    'http://localhost@evil.example',
    'http://evil.example@localhost',
    'http://localhost/',
    'http://localhost:5173/path',
    'http://localhost:abc',
    'http://[::2]:5173',
    'chrome-extension://abcdefghijklmnop',
  ];

  it('lets a request through that has no Origin, as the relay hook and curl send them, and one whose Origin is a loopback address', async () => {
    const e = env();
    const server = await boot(e);

    for (const origin of [undefined, ...ALLOWED]) {
      const headers = origin === undefined ? {} : { origin };
      const sessions = await server.app.inject({ method: 'GET', url: '/api/sessions', headers });
      const hook = await server.app.inject({ method: 'POST', url: '/api/hook', headers, payload: { event: 'Stop', payload: { session_id: SID, cwd: REPO_DIR } } });

      expect([origin, sessions.statusCode, hook.statusCode]).toEqual([origin, 200, 204]);
    }
    expect(e.ledger.query({ event: 'hook.Stop' })).toHaveLength(ALLOWED.length + 1);
  });

  it('answers 403 { error: "forbidden origin" } to any other Origin, on a GET route, on the hook route and on the stream, and runs none of them', async () => {
    const e = env();
    const server = await boot(e);
    const rowsBefore = e.ledger.query().length;
    const streamsBefore = server.store.listenerCount('session');

    for (const origin of FORBIDDEN) {
      const headers = { origin };
      const sessions = await server.app.inject({ method: 'GET', url: '/api/sessions', headers });
      const transcript = await server.app.inject({ method: 'GET', url: `/api/sessions/${SID}/transcript`, headers });
      const hook = await server.app.inject({ method: 'POST', url: '/api/hook', headers, payload: { event: 'Stop', payload: { session_id: SID, cwd: REPO_DIR } } });
      const events = await server.app.inject({ method: 'GET', url: '/api/events', headers });
      const ledger = await server.app.inject({ method: 'GET', url: '/api/ledger', headers });

      for (const response of [sessions, transcript, hook, events, ledger]) {
        expect([origin, response.statusCode, response.json()]).toEqual([origin, 403, FORBIDDEN_BODY]);
      }
    }
    expect(e.ledger.query()).toHaveLength(rowsBefore);   // no hook was written
    expect(server.store.listenerCount('session')).toBe(streamsBefore);   // no stream was opened
  });

  it('is in front of every route, the ones that do not exist included, and refuses a form post from another site as it would any request', async () => {
    const e = env();
    const server = await boot(e);
    const rowsBefore = e.ledger.query().length;

    const missing = await server.app.inject({ method: 'GET', url: '/api/nothing-here', headers: { origin: 'https://evil.example' } });
    const form = await server.app.inject({
      method: 'POST',
      url: '/api/hook',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      payload: `event=SessionEnd&session_id=${SID}`,
    });

    expect(missing.statusCode).toBe(403);
    expect(form.statusCode).toBe(403);
    expect(e.ledger.query()).toHaveLength(rowsBefore);
  });

  it('is told apart from the Host check: a wrong Host and a good Origin, and the reverse, are both refused, each for its own reason', async () => {
    const server = await boot(env());

    const wrongHost = await server.app.inject({ method: 'GET', url: '/api/sessions', headers: { host: 'evil.example', origin: 'http://localhost:5173' } });
    const wrongOrigin = await server.app.inject({ method: 'GET', url: '/api/sessions', headers: { host: 'localhost:4242', origin: 'https://evil.example' } });

    expect(wrongHost.json()).toEqual({ error: 'forbidden host' });
    expect(wrongOrigin.json()).toEqual({ error: 'forbidden origin' });
  });

  it('lets a real request through that comes with the Origin of the board, as the Vite proxy passes it on: the stream included', async () => {
    const server = await boot(env());
    const port = Number(new URL(server.url).port);

    const response = await new Promise<{ status: number | undefined; type: string | undefined }>((resolve, reject) => {
      const request = httpGet({ host: '127.0.0.1', port, path: '/api/events', headers: { Origin: 'http://localhost:5173', Host: 'localhost:5173' } }, (res) => {
        resolve({ status: res.statusCode, type: res.headers['content-type'] });
        request.destroy();
      });
      request.on('error', reject);
    });

    expect(response).toEqual({ status: 200, type: 'text/event-stream' });
  });
});

describe('isLoopbackOrigin', () => {
  it.each([
    ['http://localhost:5173', true],
    ['http://localhost', true],
    ['https://localhost:8443', true],
    ['http://127.0.0.1:4242', true],
    ['http://[::1]:5173', true],
    ['HTTP://LocalHost:5173', true],
    ['  http://localhost:5173 ', true],
    [undefined, false],
    [null, false],
    [42, false],
    ['', false],
    ['null', false],
    ['http://evil.example', false],
    ['http://localhost.evil.example', false],
    ['http://127.0.0.1.evil.example:80', false],
    ['http://localhost@evil.example', false],
    ['http://localhost/', false],
    ['http://localhost:5173/x', false],
    ['http://localhost:', false],
    ['http://localhost:99999999999999999999x', false],
    ['localhost:5173', false],
    ['//localhost:5173', false],
    ['ws://localhost:5173', false],
    ['http://[::1]', true],
    ['http://::1:5173', false],
    ['http://[0:0:0:0:0:0:0:1]:5173', false],
  ])('%j is %s', (header, expected) => {
    expect(isLoopbackOrigin(header)).toBe(expected);
  });
});

describe('isLoopbackHost', () => {
  it.each([
    ['localhost', true],
    ['localhost:4242', true],
    ['LOCALHOST:4242', true],
    ['127.0.0.1', true],
    ['127.0.0.1:4242', true],
    ['[::1]', true],
    ['[::1]:4242', true],
    ['[::1]:65535', true],
    ['::1', true],   // not a valid Host (an IPv6 literal has brackets), and still no other machine
    ['  localhost:4242 ', true],
    [undefined, false],
    ['', false],
    ['   ', false],
    [':4242', false],
    ['[]:4242', false],
    ['[::1', false],
    ['::1:4242', false],
    ['localhost:4242:4242', false],
    ['localhost:-1', false],
    ['localhost:4 242', false],
    ['localhost/evil', false],
    ['localhost\\@evil.example', false],
    ['127.0.0.1.', false],
    ['0177.0.0.1', false],
    ['2130706433', false],
    ['[::ffff:127.0.0.1]:4242', false],
    ['[localhost]:4242', false],
    ['[localhost]', false],
    ['[127.0.0.1]', false],
    ['[127.0.0.1]:4242', false],
    ['[LOCALHOST]:80', false],
    ['[0:0:0:0:0:0:0:1]', false],
    ['[ ::1 ]', false],
    ['evil.example:4242', false],
  ] as const)('%j is %s', (host, expected) => {
    expect(isLoopbackHost(host)).toBe(expected);
  });

  it('does not take a header that is not text for a host', () => {
    for (const value of [5, null, {}, ['localhost'], true]) expect(isLoopbackHost(value as unknown as string)).toBe(false);
  });
});

describe('startServer: while it runs', () => {
  it('writes a ledger row once for a prompt that is added to a transcript, and announces it on the stream', async () => {
    const e = env();
    const server = await boot(e);
    const stream = await openStream(server.url);
    expect(e.ledger.query({ event: 'prompt' })).toHaveLength(1);

    appendFileSync(e.transcript, humanPrompt('now fix the retry', Date.now()));

    const frame = await stream.until((f) => f.startsWith('event: activity'), 4000);
    expect(dataOf(frame ?? '')).toMatchObject({ kind: 'prompt', summary: 'now fix the retry', sessionId: SID });
    await sleep(500);
    const prompts = e.ledger.query({ event: 'prompt' });
    expect(prompts).toHaveLength(2);
    expect(prompts[0].payload).toMatchObject({ text: 'now fix the retry' });
    expect(server.store.get(SID)?.repo).toBe('Backend/storefront-server');
  });

  it('writes a spawn row for an Agent call that is added to a transcript', async () => {
    const e = env();
    await boot(e);

    appendFileSync(e.transcript, agentCall('toolu_live_1', Date.now()));

    await vi.waitFor(() => expect(e.ledger.query({ event: 'spawn' })).toHaveLength(2), { timeout: 4000, interval: 20 });
    const live = e.ledger.query({ event: 'spawn' })[0];
    expect(live.payload).toMatchObject({ toolUseId: 'toolu_live_1', type: 'reviewer', description: 'Review the retry fix', prompt: 'Review it.', status: 'running', finishedAt: null });
    expect(live).toMatchObject({ agentId: null, agentType: 'reviewer' });
  });

  it('picks up a session that starts after the boot, by its registry file and its transcript', async () => {
    const e = env({ transcript: false });
    const server = await boot(e);
    expect(server.store.get(SID)).toBeDefined();
    const later = 'c1a2b3c4-0000-4000-8000-00000000000c';
    e.agents = [agent(SID), agent(later)];
    copyFileSync(fixturePath, join(e.claudeHome, 'projects', '-x', `${later}.jsonl`));

    writeFileSync(join(e.claudeHome, 'sessions', `${String(process.pid)}.json`), JSON.stringify({ pid: process.pid, sessionId: later, cwd: REPO_DIR, startedAt: Date.now(), updatedAt: Date.now(), kind: 'interactive', name: 'later', status: 'idle' }));

    await vi.waitFor(() => expect(server.store.get(later)?.title).toBe('Plan the orchestrator retry fix'), { timeout: 4000, interval: 20 });
    expect(e.ledger.query({ event: 'spawn' }).map((row) => row.sessionId)).toEqual([later]);
  });
});

describe('startServer: the order of the boot', () => {
  it('has read the agents list and the transcripts, and written the history to the ledger, before it accepts a connection', async () => {
    const port = await freePort();
    const e = env({ port });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const booting = startServer(e.configPath, {
      listAgents: async () => {
        await gate;
        return e.agents;
      },
      readCliVersion: async () => '2.1.308',
      runNotification: async () => undefined,
      judge: null,
    });

    await sleep(150);
    const whileWaiting = await connects(port);
    release();
    const server = await booting;
    running.push(server);

    expect(whileWaiting).toBe(false);
    expect(e.ledger.query()).toHaveLength(2);
    expect((await fetch(`${server.url}/api/sessions`)).status).toBe(200);
  });

  it('takes the transcripts of sessions that are done as well: the backfill covers every session the store has', async () => {
    const e = env();
    e.agents = [agent(SID, { kind: 'background', state: 'done', id: 'ee725238', startedAt: Date.now() - 3_600_000 })];

    const server = await boot(e);

    expect(server.store.get(SID)?.state).toBe('done');
    expect(e.ledger.query({ event: 'spawn' })).toHaveLength(1);
  });

  it('goes on when a transcript cannot be read: it says so once, and serves what it has', async () => {
    const e = env();
    const refresh = vi.spyOn(SessionStore.prototype, 'refreshTranscript').mockImplementation(() => {
      throw new Error('the transcript is unreadable');
    });

    const server = await boot(e);
    refresh.mockRestore();

    expect(server.store.get(SID)).toBeDefined();
    expect((await fetch(`${server.url}/api/sessions`)).status).toBe(200);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain(`session ${SID}`);
    expect(String(errors.mock.calls[0][0])).toContain('the transcript is unreadable');
  });

  it('survives a transcript that is not usable', async () => {
    const e = env();
    writeFileSync(e.transcript, '\u0000\u0001 not json\n{"type":"user"\n[1,2]\n"x"\n');

    const server = await boot(e);

    expect(server.store.get(SID)).toBeDefined();
    expect(e.ledger.query()).toEqual([]);
    // the rows that could not be read are said once, with the session and the file, and that is all: the boot goes on
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain(SID);
    expect(String(errors.mock.calls[0]?.[0])).toContain('were skipped');
  });
});

describe('startServer: when the agents list or the version cannot be read', () => {
  it('boots without the agents list, logs why once, and shows what the hooks and files can tell', async () => {
    const e = env();

    const server = await boot(e, {
      listAgents: async () => {
        throw new Error('claude is not installed');
      },
    });
    await server.store.refreshSessions();

    expect(await getJson<unknown[]>(server, '/api/sessions')).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('claude is not installed');
  });

  it('wires the real thing by default: `claude --version` for the version, `claude agents --json --all` for the list', async () => {
    const e = env({ transcript: false });
    writeFileSync(e.transcript, humanPrompt('a row that names no version', Date.parse('2026-09-24T08:10:00.000Z')));   // so the rows have the one of `claude --version`
    useFakeClaude({ agents: [agent(SID)] });

    const server = await startServer(e.configPath, { runNotification: async () => undefined, judge: null });
    running.push(server);

    expect(server.cliVersion).toBe('2.1.308');
    expect((await getJson<SessionSummary[]>(server, '/api/sessions')).map((s) => s.sessionId)).toEqual([SID]);
    expect(e.ledger.query().map((row) => row.cliVersion)).toEqual(['2.1.308']);
    expect(errors).not.toHaveBeenCalled();
  }, SPAWN_TIMEOUT_MS);

  it('does not take a failed `claude agents` for "no sessions": the failure is logged once and the version is null', async () => {
    const e = env();
    process.env.PATH = join(tempDir(), 'no-claude-here');   // there is no claude on this path: both calls fail

    const server = await startServer(e.configPath, { runNotification: async () => undefined, judge: null });
    running.push(server);
    await server.store.refreshSessions();

    expect(server.cliVersion).toBeNull();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('claude agents --json');
  }, SPAWN_TIMEOUT_MS);
});

describe('startServer: stopping and failing', () => {
  it('stop() closes the port, ends the streams, flushes the sessions and watches nothing any more, and may be called twice', async () => {
    const e = env();
    const server = await boot(e);
    const stream = await openStream(server.url);
    const port = Number(new URL(server.url).port);

    await server.stop();
    await server.stop();

    expect(await connects(port)).toBe(false);
    expect(await stream.frame(500)).toBeNull();
    expect(stream.ended).toBe(true);
    expect(readdirSync(join(e.dataDir, 'sessions'))).toEqual([`${SID}.json`]);
    appendFileSync(e.transcript, humanPrompt('after the stop', Date.now()));
    await sleep(500);
    expect(e.ledger.query({ event: 'prompt' })).toHaveLength(1);
  });

  // Final minor 5: a second `taskmaster serve` finds the port taken. It must find out before it touches anything: the first instance owns
  // data/sessions and the ledger, and the second one's boot would rewrite the summaries and append what its backfill found.
  describe('when the port is taken', () => {
    async function blockedPort(): Promise<{ port: number; release: () => Promise<void> }> {
      const blocker = createServer();
      await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
      return { port: (blocker.address() as AddressInfo).port, release: () => new Promise<void>((resolve) => blocker.close(() => resolve())) };
    }

    it('fails with the error of the port, before it has read an agents list or the version of claude, made a directory or written a thing', async () => {
      const { port, release } = await blockedPort();
      const e = env({ port });
      const listAgents = vi.fn(async () => e.agents);
      const readCliVersion = vi.fn(async () => '2.1.308');

      try {
        await expect(startServer(e.configPath, { listAgents, readCliVersion, judge: null })).rejects.toThrow(/EADDRINUSE/);

        expect(listAgents).not.toHaveBeenCalled();
        expect(readCliVersion).not.toHaveBeenCalled();
        expect(existsSync(e.dataDir)).toBe(false);   // not even the directories of the data
        appendFileSync(e.transcript, humanPrompt('nobody is watching', Date.now()));
        await sleep(500);
        expect(existsSync(e.dataDir)).toBe(false);
      } finally {
        await release();
      }
    });

    it('leaves what a first instance wrote as it was: its session files, byte for byte, and its ledger', async () => {
      const e = env();
      const first = await boot(e);
      first.store.flush();
      // what the files say, and when they were last written: a file that is written again with the same bytes is written all the same
      const snapshot = (): Record<string, [string, number]> =>
        Object.fromEntries(
          ['sessions', 'ledger'].flatMap((directory) =>
            readdirSync(join(e.dataDir, directory)).map((name) => {
              const file = join(e.dataDir, directory, name);
              return [`${directory}/${name}`, [readFileSync(file, 'utf8'), statSync(file).mtimeMs]] as const;
            }),
          ),
        );
      const before = snapshot();
      expect(Object.keys(before).length).toBeGreaterThan(1);
      const takenPort = Number(new URL(first.url).port);
      writeFileSync(e.configPath, JSON.stringify({ workspaceRoot: WORKSPACE, port: takenPort, claudeHome: e.claudeHome, dataDir: e.dataDir }));

      await expect(startServer(e.configPath, { listAgents: async () => e.agents, readCliVersion: async () => '2.1.308', judge: null })).rejects.toThrow(/EADDRINUSE/);
      await sleep(300);

      expect(snapshot()).toEqual(before);
    });

    it('is what `taskmaster serve` says: the reason on stderr and 1, with the first instance still serving', async () => {
      const first = await boot(env());
      const second = env({ port: Number(new URL(first.url).port) });
      let err = '';

      const code = await runServer(second.configPath, { io: { out: () => undefined, err: (text) => void (err += text) }, overrides: { listAgents: async () => second.agents, readCliVersion: async () => null, judge: null } });

      expect(code).toBe(1);
      expect(err).toMatch(/^taskmaster: .*EADDRINUSE/);
      expect(existsSync(second.dataDir)).toBe(false);
      expect((await fetch(`${first.url}/api/sessions`)).status).toBe(200);
    });

    it('lets the first free port 0 be used as it always was: a probe of port 0 takes nothing', async () => {
      const server = await boot(env({ port: 0 }));

      expect(Number(new URL(server.url).port)).toBeGreaterThan(0);
      expect((await fetch(`${server.url}/api/sessions`)).status).toBe(200);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// captureCliVersion
// ---------------------------------------------------------------------------------------------------------------------

describe('captureCliVersion', () => {
  const exec = (stdout: string) => vi.fn(async () => ({ stdout }));

  it('keeps the leading version token of `claude --version`', async () => {
    const run = exec('2.1.308 (Claude Code)\n');

    expect(await captureCliVersion(run)).toBe('2.1.308');
    expect(run).toHaveBeenCalledWith('claude', ['--version'], expect.objectContaining({ timeout: 5_000, encoding: 'utf8' }));
  });

  it.each([
    ['2.1.308\n', '2.1.308'],
    ['  2.1.308   (Claude Code)  \r\n', '2.1.308'],
    ['3.0.0-beta.1 (Claude Code)', '3.0.0-beta.1'],
    ['\n\n2.1.308 (Claude Code)\nsecond line', '2.1.308'],
  ])('reads %j as %j', async (stdout, version) => {
    expect(await captureCliVersion(exec(stdout))).toBe(version);
  });

  it.each([[''], ['   \n'], ['\n']])('gives null for output with no token (%j)', async (stdout) => {
    expect(await captureCliVersion(exec(stdout))).toBeNull();
  });

  it('gives null when the command fails, times out or is not there, and never throws', async () => {
    for (const failure of [new Error('spawn claude ENOENT'), Object.assign(new Error('timed out'), { killed: true, signal: 'SIGKILL' }), 'a string']) {
      const run = vi.fn(async () => {
        throw failure;
      });

      await expect(captureCliVersion(run)).resolves.toBeNull();
    }
    await expect(captureCliVersion(async () => ({ stdout: undefined as unknown as string }))).resolves.toBeNull();
  });

  it('runs the real command when it is given none', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'claude'), '#!/bin/sh\necho "9.8.7 (Claude Code)"\n');
    chmodSync(join(dir, 'claude'), 0o755);
    process.env.PATH = `${dir}${delimiter}${originalPath ?? ''}`;

    expect(await captureCliVersion()).toBe('9.8.7');
  }, SPAWN_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------------------------------------------------
// runServer
// ---------------------------------------------------------------------------------------------------------------------

describe('runServer', () => {
  function runIn(e: Env, over: BootOverrides = {}): { out: string[]; err: string[]; signals: EventEmitter; done: Promise<number> } {
    const out: string[] = [];
    const err: string[] = [];
    const signals = new EventEmitter();
    const done = runServer(e.configPath, { io: { out: (t) => out.push(t), err: (t) => err.push(t) }, signals, overrides: { listAgents: async () => e.agents, readCliVersion: async () => '2.1.308', judge: null, ...over } });
    return { out, err, signals, done };
  }

  it('prints the listening URL, serves, and on SIGTERM stops everything and gives 0', async () => {
    const e = env();
    const run = runIn(e);
    await vi.waitFor(() => expect(run.out.join('')).toMatch(/^taskmaster listening on http:\/\/127\.0\.0\.1:\d+\n$/), { timeout: 4000, interval: 10 });
    const url = /http:\/\/127\.0\.0\.1:\d+/.exec(run.out.join(''))?.[0] ?? '';
    expect((await fetch(`${url}/api/sessions`)).status).toBe(200);
    expect([run.signals.listenerCount('SIGINT'), run.signals.listenerCount('SIGTERM')]).toEqual([1, 1]);

    run.signals.emit('SIGTERM');

    expect(await run.done).toBe(0);
    await expect(fetch(`${url}/api/sessions`)).rejects.toThrow();
    expect([run.signals.listenerCount('SIGINT'), run.signals.listenerCount('SIGTERM')]).toEqual([0, 0]);
    expect(readdirSync(join(e.dataDir, 'sessions'))).toEqual([`${SID}.json`]);
    expect(run.err).toEqual([]);
  });

  it('stops on SIGINT too, and a second signal while it stops does no harm', async () => {
    const run = runIn(env());
    await vi.waitFor(() => expect(run.out.join('')).toContain('listening'), { timeout: 4000, interval: 10 });

    run.signals.emit('SIGINT');
    run.signals.emit('SIGINT');
    run.signals.emit('SIGTERM');

    expect(await run.done).toBe(0);
  });

  it('says why and gives 1 when it cannot start, leaving no handler on the signals', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const e = env({ port: (blocker.address() as AddressInfo).port });
    try {
      const run = runIn(e);

      expect(await run.done).toBe(1);
      expect(run.out).toEqual([]);
      expect(run.err.join('')).toMatch(/^taskmaster: .*EADDRINUSE.*\n$/);
      expect([run.signals.listenerCount('SIGINT'), run.signals.listenerCount('SIGTERM')]).toEqual([0, 0]);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------------------------------

/** A port nothing is listening on right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** Whether something accepts a connection on the port. */
function connects(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/** A `claude` on the PATH that answers `--version` and `agents --json --all` the way the real one does. */
function useFakeClaude(options: { agents: AgentsEntry[] }): void {
  const bin = tempDir();
  const agentsFile = join(bin, 'agents.json');
  writeFileSync(agentsFile, JSON.stringify(options.agents));
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.308 (Claude Code)" ;;\n  agents) cat "$TASKMASTER_FAKE_AGENTS" ;;\n  *) exit 1 ;;\nesac\n');
  chmodSync(join(bin, 'claude'), 0o755);
  process.env.TASKMASTER_FAKE_AGENTS = agentsFile;
  process.env.PATH = `${bin}${delimiter}${originalPath ?? ''}`;
}
