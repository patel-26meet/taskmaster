import { copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';

import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NOTIFICATION_DEFAULTS, type SessionSummary, type SubagentSummary, type TranscriptPage } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerSessionRoutes } from '../../src/api/sessions';
import type { focusSession } from '../../src/focus';
import type { Config } from '../../src/config';
import type { AgentsEntry } from '../../src/sources/agents';
import { SessionStore } from '../../src/store/sessions';
import { agentsEntry } from '../helpers/agents';
import { useTempDirs } from '../helpers/temp';

// ---------------------------------------------------------------------------------------------------------------------
// Every test runs the routes over a real SessionStore on temp directories (never the real ~/.claude, never the repo's data/),
// with the agents list injected, and talks to them through app.inject.
// ---------------------------------------------------------------------------------------------------------------------

const WORKSPACE = '/Users/meet/workspace';
const REPO_DIR = `${WORKSPACE}/Backend/storefront-server`;
const SID = '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44';   // the session id inside the Task 4 fixture (the store finds the file by its name)
const OUTSIDE = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';
const T0 = Date.UTC(2026, 9, 22, 9, 0, 0);
const NOT_FOUND = { error: 'not found' };

const fixturePath = fileURLToPath(new URL('../fixtures/transcript-small.jsonl', import.meta.url));
const FIXTURE_AGENT_CALL = 'toolu_01Hn7VcZq3XsWm9DaRt5JyUe';
const FIXTURE_AGENT_ID = 'a5c2e91f7b3d40a68';

const apps: FastifyInstance[] = [];
const stores: SessionStore[] = [];

const tempDir = useTempDirs('taskmaster-sessions-');

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
});

const agent = (sessionId: string, over: Partial<AgentsEntry> = {}): AgentsEntry =>
  agentsEntry(sessionId, { name: 'storefront-work', cwd: REPO_DIR, pid: 41001, startedAt: T0 - 3_600_000, ...over });

interface Rig {
  app: FastifyInstance;
  store: SessionStore;
  claudeHome: string;
  dataDir: string;
  get: (url: string) => Promise<{ status: number; body: unknown; headers: Record<string, unknown> }>;
  transcript: (query?: string, sessionId?: string) => Promise<{ status: number; body: TranscriptPage }>;
}

/** `dirs`: the directories of an earlier rig, so that this one starts over what that one saved. */
async function rig(agents: AgentsEntry[] = [agent(SID)], dirs?: { claudeHome: string; dataDir: string }, focus?: typeof focusSession): Promise<Rig> {
  const claudeHome = dirs?.claudeHome ?? tempDir();
  const dataDir = dirs?.dataDir ?? tempDir();
  const config: Config = {
    workspaceRoot: WORKSPACE,
    port: 4242,
    staleAfterDays: 7,
    staleSkipsWeekends: false,
    retainEndedHours: 24,
    includeOutsideWorkspace: false,
    contextWindow: { default: 200_000, 'claude-opus-5-5': 1_000_000 },
    claudeHome,
    dataDir,
    glossaryDir: join(dataDir, 'glossary'),
    kbDir: join(dataDir, 'kb'), repoGroupsDir: join(dataDir, 'repo-groups'), repoBasesFile: join(dataDir, 'repo-bases.json'),
    notifications: NOTIFICATION_DEFAULTS,
    boardUrl: 'http://localhost:5173', decisions: { holdHours: 8 }, autopilot: { holdBeforePush: false }, finishedMinMinutes: 2,
    glossarySelect: { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 },
    dispatch: { settleMs: 5000, turnProofTimeoutMs: 120_000, permissionMode: 'acceptEdits', useWorktree: true },
    router: { cursorBin: 'cursor-agent', cursorModel: null, earlyFailureSeconds: 120 },
    learn: { enabled: true, hour: 6, model: 'claude-sonnet-5-5', maxOpenProposals: 3, batchSize: 40 },
  };
  const store = new SessionStore({ config, isPidAlive: () => true, now: () => T0, listAgents: async () => agents });
  stores.push(store);
  await store.refreshSessions();
  const app = Fastify({ logger: false });
  apps.push(app);
  registerSessionRoutes(app, { store, focus, projectsDir: join(claudeHome, 'projects') });
  await app.ready();
  const get = async (url: string) => {
    const response = await app.inject({ method: 'GET', url });
    return { status: response.statusCode, body: response.json<unknown>(), headers: response.headers };
  };
  return {
    app,
    store,
    claudeHome,
    dataDir,
    get,
    transcript: async (query = '', sessionId = SID) => {
      const { status, body } = await get(`/api/sessions/${sessionId}/transcript${query}`);
      return { status, body: body as TranscriptPage };
    },
  };
}

/** The transcript of a session as the store looks for it: <claudeHome>/projects/-x/<sessionId>.jsonl. The store is told to read it. */
function placeTranscript(r: Rig, content: string | null, sessionId = SID): string {
  const path = join(r.claudeHome, 'projects', '-x', `${sessionId}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  if (content === null) copyFileSync(fixturePath, path);
  else writeFileSync(path, content);
  r.store.refreshTranscript(sessionId);
  return path;
}

const jsonl = (...rows: unknown[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const iso = (ms: number): string => new Date(ms).toISOString();
const promptLine = (n: number): object => ({
  type: 'user',
  uuid: `u-${String(n)}`,
  timestamp: iso(T0 + n * 1000),
  isSidechain: false,
  message: { role: 'user', content: `prompt ${String(n).padStart(4, '0')}` },
});
const promptTexts = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => `prompt ${String(from + i).padStart(4, '0')}`);

// ---------------------------------------------------------------------------------------------------------------------
// GET /api/sessions and GET /api/sessions/:id
// ---------------------------------------------------------------------------------------------------------------------

describe('GET /api/sessions', () => {
  it('lists the session of the agents list with its repo named relative to the workspace', async () => {
    const r = await rig();

    const { status, body, headers } = await r.get('/api/sessions');

    expect(status).toBe(200);
    expect(String(headers['content-type'])).toContain('application/json');
    const sessions = body as SessionSummary[];
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ sessionId: SID, repo: 'Backend/storefront-server', cwd: REPO_DIR, name: 'storefront-work', kind: 'interactive' });
  });

  it('is exactly what the store lists', async () => {
    const r = await rig([agent(SID), agent('aaaa1111-0000-4000-8000-000000000001', { cwd: `${WORKSPACE}/Frontend/storefront-web`, pid: 41002 })]);

    const { body } = await r.get('/api/sessions');

    expect(body).toEqual(JSON.parse(JSON.stringify(r.store.list())));
    expect((body as SessionSummary[]).map((s) => s.repo).toSorted()).toEqual(['Backend/storefront-server', 'Frontend/storefront-web']);
  });

  it('leaves out a session outside the workspace unless all=true', async () => {
    const r = await rig([agent(SID), agent(OUTSIDE, { cwd: '/Users/meet/personal/notes', pid: 41002 })]);

    const defaults = (await r.get('/api/sessions')).body as SessionSummary[];
    const explicitlyNot = (await r.get('/api/sessions?all=false')).body as SessionSummary[];
    const everything = (await r.get('/api/sessions?all=true')).body as SessionSummary[];

    expect(defaults.map((s) => s.sessionId)).toEqual([SID]);
    expect(explicitlyNot.map((s) => s.sessionId)).toEqual([SID]);
    expect(everything.map((s) => s.sessionId).toSorted()).toEqual([OUTSIDE, SID].toSorted());
    expect(everything.find((s) => s.sessionId === OUTSIDE)?.repo).toBe('/Users/meet/personal/notes');
  });

  it('reads all as true only for the word true', async () => {
    const r = await rig([agent(OUTSIDE, { cwd: '/Users/meet/personal/notes' })]);

    for (const value of ['false', '', '1', 'yes', 'TRUE', 'tru']) {
      expect(((await r.get(`/api/sessions?all=${value}`)).body as unknown[]).length, value).toBe(0);
    }
    expect(((await r.get('/api/sessions?all=true')).body as unknown[]).length).toBe(1);
    expect(((await r.get('/api/sessions?all=false&all=true')).body as unknown[]).length).toBe(0);   // the first value counts
  });

  it('is an empty list when there are no sessions', async () => {
    const r = await rig([]);

    expect(await r.get('/api/sessions')).toMatchObject({ status: 200, body: [] });
  });
});

describe('GET /api/sessions/:id', () => {
  it('returns the summary of the session', async () => {
    const r = await rig();

    const { status, body } = await r.get(`/api/sessions/${SID}`);

    expect(status).toBe(200);
    expect(body).toEqual(JSON.parse(JSON.stringify(r.store.get(SID))));
    expect(body).toMatchObject({ sessionId: SID, repo: 'Backend/storefront-server' });
  });

  it('returns a session outside the workspace too: the id asks for it by name', async () => {
    const r = await rig([agent(OUTSIDE, { cwd: '/Users/meet/personal/notes' })]);

    expect((await r.get(`/api/sessions/${OUTSIDE}`)).status).toBe(200);
  });

  it('answers 404 with { error: "not found" } for a session it does not know', async () => {
    const r = await rig();

    const unknown = await r.get('/api/sessions/unknown');
    const other = await r.get('/api/sessions/00000000-0000-4000-8000-000000000000');

    expect(unknown).toMatchObject({ status: 404, body: NOT_FOUND });
    expect(other).toMatchObject({ status: 404, body: NOT_FOUND });
  });

  it('is not fooled by an id that looks like another route or a path', async () => {
    const r = await rig();

    for (const id of ['..', '%2e%2e', 'transcript', '%2F', 'a%2Fb']) {
      const { status } = await r.get(`/api/sessions/${id}`);
      expect([404, 400], id).toContain(status);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// GET /api/sessions/:id/transcript
// ---------------------------------------------------------------------------------------------------------------------

describe('GET /api/sessions/:id/transcript', () => {
  it('answers 404 for a session it does not know', async () => {
    const r = await rig();

    expect(await r.get('/api/sessions/unknown/transcript')).toMatchObject({ status: 404, body: NOT_FOUND });
  });

  it('answers 404 for a session that has no transcript path (none found, none reported)', async () => {
    const r = await rig();

    expect(r.store.get(SID)?.transcriptPath).toBeNull();
    expect(await r.get(`/api/sessions/${SID}/transcript`)).toMatchObject({ status: 404, body: NOT_FOUND });
  });

  it('serves the fixture as the rows a reader would see: no attachments, titles or permission rows, the half-written line left out', async () => {
    const r = await rig();
    placeTranscript(r, null);

    const { status, body } = await r.transcript();

    expect(status).toBe(200);
    expect(body.nextBefore).toBeNull();
    expect(body.rows.map((row) => row.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'tool', 'tool', 'meta', 'tool']);
    expect(body.rows[0]).toMatchObject({
      role: 'user',
      text: 'Why do hydrate tasks keep failing? Look at the orchestrator and tell me what to build.',
      at: Date.parse('2026-09-24T08:03:41.120Z'),
      uuid: '3ca9b21a-99d6-4418-90df-5ee0d715eee3',
    });
    expect(body.rows[2]).toMatchObject({ tool: { name: 'Bash', summary: 'List orchestrator sources', id: 'toolu_01Bk4TnQw8LzRx2YpVd6MfCe' } });
    expect(body.rows[3]).toMatchObject({
      text: 'hydrate.ts\nretry.ts\nstatus.ts',
      result: { forToolUseId: 'toolu_01Bk4TnQw8LzRx2YpVd6MfCe', summary: 'hydrate.ts\nretry.ts\nstatus.ts', isError: false },
    });
    expect(body.rows[4]).toMatchObject({ tool: { name: 'Agent', summary: 'Survey hydrate retry behaviour', id: FIXTURE_AGENT_CALL } });
    expect(body.rows[6]).toMatchObject({ role: 'meta', text: 'Agent researcher is running in the background' });
    expect(body.rows[7]).toMatchObject({ tool: { name: 'AskUserQuestion', summary: 'Orch fix' } });
  });

  it('serves at most 200 rows and a numeric nextBefore when the file has more lines, and paging with it gives the earlier lines', async () => {
    const r = await rig();
    placeTranscript(r, jsonl(...Array.from({ length: 450 }, (_, i) => promptLine(i + 1))));

    const first = await r.transcript();
    const second = await r.transcript(`?before=${String(first.body.nextBefore)}`);
    const third = await r.transcript(`?before=${String(second.body.nextBefore)}`);

    expect(first.status).toBe(200);
    expect(first.body.rows.length).toBeLessThanOrEqual(200);
    expect(first.body.rows.map((row) => row.text)).toEqual(promptTexts(251, 450));
    expect(typeof first.body.nextBefore).toBe('number');
    expect(second.body.rows.map((row) => row.text)).toEqual(promptTexts(51, 250));
    expect(third.body.rows.map((row) => row.text)).toEqual(promptTexts(1, 50));
    expect(third.body.nextBefore).toBeNull();
  });

  it('puts the cursor where the earliest line of the page begins, in bytes', async () => {
    const r = await rig();
    const lines = Array.from({ length: 30 }, (_, i) => promptLine(i + 1));
    placeTranscript(r, jsonl(...lines));
    const startOfLine11 = Buffer.byteLength(jsonl(...lines.slice(0, 10)));

    const page = await r.transcript('?limit=20');

    expect(page.body.nextBefore).toBe(startOfLine11);
    expect(page.body.rows.map((row) => row.text)).toEqual(promptTexts(11, 30));
  });

  it('takes limit from the query, capped at 200, and a limit that is not a positive whole number as the default', async () => {
    const r = await rig();
    placeTranscript(r, jsonl(...Array.from({ length: 300 }, (_, i) => promptLine(i + 1))));

    const counts = async (query: string): Promise<number> => (await r.transcript(query)).body.rows.length;

    expect(await counts('?limit=50')).toBe(50);
    expect(await counts('?limit=1')).toBe(1);
    expect(await counts('?limit=200')).toBe(200);
    expect(await counts('?limit=201')).toBe(200);
    expect(await counts('?limit=100000')).toBe(200);
    for (const bad of ['?limit=0', '?limit=-5', '?limit=abc', '?limit=', '?limit=2.5', '?limit=1e3', '?limit=%20']) {
      expect(await counts(bad), bad).toBe(200);
    }
  });

  it('starts at the end of the file when before is missing, is not a whole number, or is past the end', async () => {
    const r = await rig();
    placeTranscript(r, jsonl(...Array.from({ length: 5 }, (_, i) => promptLine(i + 1))));

    for (const query of ['', '?before=', '?before=abc', '?before=-1', '?before=1.5', '?before=99999999']) {
      expect((await r.transcript(query)).body.rows.map((row) => row.text), query).toEqual(promptTexts(1, 5));
    }
    expect((await r.transcript('?before=0')).body).toEqual({ rows: [], nextBefore: null });
  });

  it('reports what the file holds now, so the rows grow as the transcript does', async () => {
    const r = await rig();
    const path = placeTranscript(r, jsonl(promptLine(1), promptLine(2)));
    const before = await r.transcript();
    writeFileSync(path, jsonl(promptLine(1), promptLine(2), promptLine(3)));

    const after = await r.transcript();

    expect(before.body.rows).toHaveLength(2);
    expect(after.body.rows.map((row) => row.text)).toEqual(promptTexts(1, 3));
  });

  it('leaves out the lines that belong to subagents', async () => {
    const r = await rig();
    placeTranscript(r, jsonl(promptLine(1), { ...promptLine(2), isSidechain: true }, promptLine(3)));

    expect((await r.transcript()).body.rows.map((row) => row.text)).toEqual(promptTexts(1, 1).concat(promptTexts(3, 3)));
  });

  it('answers 200 with no rows when the file cannot be read: it is gone, or it is a directory', async () => {
    const r = await rig();
    const path = placeTranscript(r, jsonl(promptLine(1)));
    rmSync(path);

    expect(await r.get(`/api/sessions/${SID}/transcript`)).toMatchObject({ status: 200, body: { rows: [], nextBefore: null } });

    mkdirSync(path);
    expect(await r.get(`/api/sessions/${SID}/transcript`)).toMatchObject({ status: 200, body: { rows: [], nextBefore: null } });
  });

  it('reads the path the hooks reported when the session has one, wherever under the projects directory the file is', async () => {
    const r = await rig();
    const moved = join(r.claudeHome, 'projects', '-y', 'moved', 'transcript.jsonl');
    mkdirSync(dirname(moved), { recursive: true });
    writeFileSync(moved, jsonl(promptLine(1)));
    r.store.applyHook({ event: 'SessionStart', receivedAt: T0, payload: { session_id: SID, cwd: REPO_DIR, transcript_path: moved } });

    expect((await r.transcript()).body.rows.map((row) => row.text)).toEqual(promptTexts(1, 1));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Final minor 5: the transcript routes serve what is under <claudeHome>/projects/ and nothing else. The store does not take a path from a
// hook that is not, so a session holds such a path only when a summary saved by an older server (or edited by hand) says so: that is what
// these start from.
// ---------------------------------------------------------------------------------------------------------------------

/** A rig whose store starts over a saved summary of the session, with `over(claudeHome)` laid on it. */
async function rigSaved(over: (claudeHome: string) => Partial<SessionSummary>): Promise<Rig> {
  const first = await rig();
  first.store.flush();
  const file = join(first.dataDir, 'sessions', `${SID}.json`);
  const saved = JSON.parse(readFileSync(file, 'utf8')) as SessionSummary;
  writeFileSync(file, JSON.stringify({ ...saved, ...over(first.claudeHome) }));
  return rig([agent(SID)], { claudeHome: first.claudeHome, dataDir: first.dataDir });
}

/** A file with a prompt in it at `path`, when the path is one a file can be at. */
function writeTranscript(path: string): void {
  if (!isAbsolute(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, jsonl(promptLine(1)));
}

const subagentAt = (agentId: string, transcriptPath: string): SubagentSummary => ({
  toolUseId: `toolu_${agentId}`,
  agentId,
  type: 'Explore',
  description: agentId,
  model: null,
  effort: null,
  tokens: null,
  status: 'done',
  activity: null,
  startedAt: T0,
  finishedAt: T0 + 1000,
  transcriptPath,
  transcriptBytes: null,
});

describe('the transcript routes and the projects directory', () => {
  /** What is not a path under the projects directory, each as a function of the claudeHome of the rig. */
  const NOT_UNDER_PROJECTS: [string, (claudeHome: string) => string][] = [
    ['an absolute path in another directory', () => join(tempDir(), 'secret.jsonl')],
    ['a path beside the projects directory', (claudeHome) => join(claudeHome, 'secret.jsonl')],
    ['a path that gets out of the projects directory by ..', (claudeHome) => `${join(claudeHome, 'projects')}/-x/../../secret.jsonl`],
    ['a path in a directory whose name only begins like projects', (claudeHome) => `${join(claudeHome, 'projects')}-old/-x/secret.jsonl`],
    ['a relative path', () => 'projects/-x/secret.jsonl'],
  ];

  it.each(NOT_UNDER_PROJECTS)('does not serve the transcript of a session that holds %s', async (_, pathFor) => {
    const r = await rigSaved((claudeHome) => ({ transcriptPath: pathFor(claudeHome) }));
    const path = r.store.get(SID)?.transcriptPath ?? '';
    expect(path).not.toBe('');   // the store holds it: it is what the file said
    writeTranscript(path);

    expect(await r.get(`/api/sessions/${SID}/transcript`)).toMatchObject({ status: 404, body: NOT_FOUND });
  });

  it('does not serve the transcript of a subagent whose path is outside it, and serves one that is under it', async () => {
    const outside = join(tempDir(), 'agent-a1.jsonl');
    writeTranscript(outside);
    const r = await rigSaved((claudeHome) => ({
      subagents: [subagentAt('a1', outside), subagentAt('a2', join(claudeHome, 'projects', '-x', SID, 'subagents', 'agent-a2.jsonl'))],
    }));
    const inside = r.store.get(SID)?.subagents[1]?.transcriptPath ?? '';
    mkdirSync(dirname(inside), { recursive: true });
    writeFileSync(inside, jsonl(sideLine('user', 1, 'from inside')));

    expect(await r.get(`/api/sessions/${SID}/subagents/a1/transcript`)).toMatchObject({ status: 404, body: NOT_FOUND });
    const served = await r.get(`/api/sessions/${SID}/subagents/a2/transcript`);
    expect(served.status).toBe(200);
    expect((served.body as TranscriptPage).rows.map((row) => row.text)).toEqual(['from inside']);
  });

  it('opens the path it checked, not the one it was given: a .. after a link to somewhere else is a .. on the page', async () => {
    // <projects>/link/ is <elsewhere>/inner/, so <projects>/link/../secret.jsonl is <elsewhere>/secret.jsonl for the file system,
    // and <projects>/secret.jsonl, which is not there, for a reader of the name
    const elsewhere = tempDir();
    mkdirSync(join(elsewhere, 'inner'));
    writeFileSync(join(elsewhere, 'secret.jsonl'), jsonl(promptLine(1)));
    const r = await rigSaved((claudeHome) => ({ transcriptPath: `${join(claudeHome, 'projects')}/link/../secret.jsonl` }));
    mkdirSync(join(r.claudeHome, 'projects'), { recursive: true });
    symlinkSync(join(elsewhere, 'inner'), join(r.claudeHome, 'projects', 'link'));

    expect(await r.get(`/api/sessions/${SID}/transcript`)).toMatchObject({ status: 200, body: { rows: [], nextBefore: null } });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// GET /api/sessions/:id/subagents/:agentId/transcript
// ---------------------------------------------------------------------------------------------------------------------

/** A subagent transcript line: every row of a subagent's own file is marked isSidechain. */
const sideLine = (type: 'user' | 'assistant', n: number, content: unknown): object => ({
  type,
  uuid: `s-${String(n)}`,
  agentId: FIXTURE_AGENT_ID,
  timestamp: iso(T0 + n * 1000),
  isSidechain: true,
  message: { role: type, content },
});

/** The fixture as the parent transcript, with the subagent of its Agent call given a meta file and, optionally, its transcript. */
function placeSubagent(r: Rig, subagentLines: unknown[] | null): string {
  const base = join(r.claudeHome, 'projects', '-x', SID, 'subagents');
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, `agent-${FIXTURE_AGENT_ID}.meta.json`), JSON.stringify({ agentType: 'researcher', description: 'Survey hydrate retry behaviour', toolUseId: FIXTURE_AGENT_CALL }));
  const path = join(base, `agent-${FIXTURE_AGENT_ID}.jsonl`);
  if (subagentLines !== null) writeFileSync(path, jsonl(...subagentLines));
  placeTranscript(r, null);
  return path;
}

describe('GET /api/sessions/:id/subagents/:agentId/transcript', () => {
  const subagentLines = [
    sideLine('user', 1, 'Read the background-job-runner hydrate_task code and report.'),
    { type: 'attachment', agentId: FIXTURE_AGENT_ID, isSidechain: true, attachment: { type: 'date' } },
    sideLine('assistant', 2, [{ type: 'text', text: 'Looking at the retry code.' }, { type: 'tool_use', id: 'toolu_s1', name: 'Read', input: { file_path: '/repo/retry.ts' } }]),
    sideLine('user', 3, [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: 'export function retry() {}' }]),
    sideLine('assistant', 4, [{ type: 'text', text: 'Done: retries are in retry.ts.' }]),
  ];

  it('serves every row of the subagent file, the sidechain rows included, in the same row shape, with no cursor', async () => {
    const r = await rig();
    placeSubagent(r, subagentLines);
    expect(r.store.get(SID)?.subagents[0]).toMatchObject({ agentId: FIXTURE_AGENT_ID, transcriptPath: expect.stringContaining(`agent-${FIXTURE_AGENT_ID}.jsonl`) });

    const { status, body } = await r.get(`/api/sessions/${SID}/subagents/${FIXTURE_AGENT_ID}/transcript`);

    expect(status).toBe(200);
    const page = body as TranscriptPage;
    expect(page.nextBefore).toBeNull();
    expect(page.rows.map((row) => [row.role, row.tool?.name ?? row.text])).toEqual([
      ['user', 'Read the background-job-runner hydrate_task code and report.'],
      ['assistant', 'Looking at the retry code.'],
      ['tool', 'Read'],
      ['tool', 'export function retry() {}'],
      ['assistant', 'Done: retries are in retry.ts.'],
    ]);
    expect(page.rows[2].tool).toEqual({ name: 'Read', summary: '/repo/retry.ts', id: 'toolu_s1' });
    expect(page.rows[3].result).toEqual({ forToolUseId: 'toolu_s1', summary: 'export function retry() {}', isError: false });
    expect(page.rows[0].at).toBe(T0 + 1000);
  });

  it('serves the whole file, not a page of it', async () => {
    const r = await rig();
    placeSubagent(r, Array.from({ length: 450 }, (_, i) => sideLine('user', i + 1, `step ${String(i + 1).padStart(4, '0')}`)));

    const { body } = await r.get(`/api/sessions/${SID}/subagents/${FIXTURE_AGENT_ID}/transcript?limit=5&before=100`);

    const page = body as TranscriptPage;
    expect(page.rows).toHaveLength(450);
    expect(page.rows[0].text).toBe('step 0001');
    expect(page.rows[449].text).toBe('step 0450');
    expect(page.nextBefore).toBeNull();
  });

  it('answers 404 for a session or a subagent it does not know', async () => {
    const r = await rig();
    placeSubagent(r, subagentLines);

    for (const url of [
      `/api/sessions/unknown/subagents/${FIXTURE_AGENT_ID}/transcript`,
      `/api/sessions/${SID}/subagents/nope/transcript`,
      `/api/sessions/${SID}/subagents/${FIXTURE_AGENT_CALL}/transcript`,   // a tool_use id is not an agent id
    ]) {
      expect(await r.get(url), url).toMatchObject({ status: 404, body: NOT_FOUND });
    }
  });

  it('answers 404 for a subagent that has no transcript path', async () => {
    const r = await rig();
    placeTranscript(r, null);   // the parent transcript names the agent id, but there is no meta file and so no path
    const subagent = r.store.get(SID)?.subagents[0];

    expect(subagent).toMatchObject({ agentId: FIXTURE_AGENT_ID, transcriptPath: null });
    expect(await r.get(`/api/sessions/${SID}/subagents/${FIXTURE_AGENT_ID}/transcript`)).toMatchObject({ status: 404, body: NOT_FOUND });
  });

  it('answers 200 with no rows when the subagent file is not there yet', async () => {
    const r = await rig();
    placeSubagent(r, null);

    expect(await r.get(`/api/sessions/${SID}/subagents/${FIXTURE_AGENT_ID}/transcript`)).toMatchObject({ status: 200, body: { rows: [], nextBefore: null } });
  });

  it('leaves a half-written last line out', async () => {
    const r = await rig();
    const path = placeSubagent(r, subagentLines.slice(0, 1));
    writeFileSync(path, `${jsonl(...subagentLines.slice(0, 1))}{"type":"assistant","isSidechain":true,"message":{"content":[{"type":"text","text":"cut of`);

    const { body } = await r.get(`/api/sessions/${SID}/subagents/${FIXTURE_AGENT_ID}/transcript`);

    expect((body as TranscriptPage).rows).toHaveLength(1);
  });
});

describe('POST /api/sessions/:id/focus', () => {
  it('answers with what focusing the session returned', async () => {
    const asked: string[] = [];
    const r = await rig([agent(SID)], undefined, (summary) => { asked.push(summary.sessionId); return Promise.resolve({ focused: true, fallback: null }); });
    const response = await r.app.inject({ method: 'POST', url: `/api/sessions/${SID}/focus` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ focused: true, fallback: null });
    expect(asked).toEqual([SID]);
  });

  it('is a 404 for an unknown session', async () => {
    const r = await rig([agent(SID)], undefined, () => Promise.reject(new Error('not called')));
    const response = await r.app.inject({ method: 'POST', url: '/api/sessions/nope/focus' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual(NOT_FOUND);
  });
});

describe('ticket on the summaries', () => {
  it('GET /api/sessions and /api/sessions/:id carry the ticket the rule gives', async () => {
    const r = await rig();
    const app = Fastify({ logger: false });
    apps.push(app);
    registerSessionRoutes(app, { store: r.store, projectsDir: join(r.claudeHome, 'projects'), ticketOf: (s) => (s.sessionId === SID ? 'AS-657' : null) });
    await app.ready();
    expect((await app.inject({ method: 'GET', url: '/api/sessions' })).json<SessionSummary[]>()[0]!.ticket).toBe('AS-657');
    expect((await app.inject({ method: 'GET', url: `/api/sessions/${SID}` })).json<SessionSummary>().ticket).toBe('AS-657');
  });

  it('is null without a rule', async () => {
    const r = await rig();
    expect(((await r.get('/api/sessions')).body as SessionSummary[])[0]!.ticket).toBeNull();
  });
});
