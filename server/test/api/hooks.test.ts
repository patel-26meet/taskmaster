import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

import { dirname, join } from 'node:path';
import { NOTIFICATION_DEFAULTS, type ActivityEvent, type LedgerRow } from '@taskmaster/shared';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import Fastify from 'fastify';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerHookRoutes } from '../../src/api/hooks';
import { Bus } from '../../src/bus';
import type { Config } from '../../src/config';
import { GlossarySelector } from '../../src/glossary/select';
import { DecisionStore } from '../../src/store/decisions';
import type { GlossaryStore } from '../../src/store/glossary';
import { Ledger } from '../../src/store/ledger';
import { SessionStore } from '../../src/store/sessions';
import { useTempDirs } from '../helpers/temp';

// ---------------------------------------------------------------------------------------------------------------------
// Every test runs the route over a real SessionStore and a real Ledger, both on temp directories (never the real
// ~/.claude, never the repo's data/), with the clock, the pid check and the agents list injected as in sessions.test.ts.
// ---------------------------------------------------------------------------------------------------------------------

const WORKSPACE = '/Users/meet/workspace';
const REPO_DIR = `${WORKSPACE}/Backend/x`;
const T0 = Date.UTC(2026, 9, 22, 9, 0, 0);
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const MB = 1024 * 1024;

const apps: FastifyInstance[] = [];
const stores: SessionStore[] = [];
let errors: MockInstance<typeof console.error>;

const tempDir = useTempDirs('taskmaster-hooks-');

beforeEach(() => {
  // The route logs a failure to stderr once; the tests that cause one look at this spy, every other test checks it stayed quiet.
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
});

interface Rig {
  app: FastifyInstance;
  store: SessionStore;
  ledger: Ledger;
  bus: Bus;
  claudeHome: string;
  ledgerDir: string;
  activity: ActivityEvent[];
  /** POSTs `{ event, payload }` as the relay does. */
  post: (event: string, payload: Record<string, unknown>) => Promise<LightMyRequestResponse>;
  /** POSTs any text with the given content type. */
  postRaw: (body: string, contentType?: string) => Promise<LightMyRequestResponse>;
}

interface RigOptions {
  cliVersion?: string | null;
  routes?: (app: FastifyInstance) => void;
  decisions?: (deps: { ledger: Ledger; bus: Bus; store: SessionStore; dataDir: string }) => DecisionStore;
  selector?: (ledger: Ledger) => GlossarySelector;
  /** Sessions with a registry file (~/.claude/sessions/<pid>.json) whose process is alive, as Claude Code writes them: the version is the Claude Code that runs it. */
  registry?: { sessionId: string; version: string }[];
}

async function rig(options: RigOptions = {}): Promise<Rig> {
  const claudeHome = tempDir();
  const dataDir = tempDir();
  const registry = options.registry ?? [];
  const firstPid = 41_001;
  mkdirSync(join(claudeHome, 'sessions'), { recursive: true });
  registry.forEach(({ sessionId, version }, index) => {
    const pid = firstPid + index;
    writeFileSync(join(claudeHome, 'sessions', `${String(pid)}.json`), JSON.stringify({ pid, sessionId, cwd: REPO_DIR, startedAt: T0, updatedAt: T0, kind: 'interactive', name: 'n', status: 'idle', version }));
  });
  const config: Config = {
    workspaceRoot: WORKSPACE,
    port: 4242,
    staleAfterDays: 7,
    staleSkipsWeekends: false,
    retainEndedHours: 24,
    includeOutsideWorkspace: false,
    contextWindow: { default: 200_000 },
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
  const store = new SessionStore({ config, isPidAlive: (pid) => pid >= firstPid && pid < firstPid + registry.length, now: () => T0, listAgents: async () => [] });
  stores.push(store);
  await store.refreshSessions();   // reads the registry
  const ledgerDir = join(dataDir, 'ledger');
  const ledger = new Ledger(ledgerDir);
  const bus = new Bus();
  const activity: ActivityEvent[] = [];
  bus.on('activity', (event) => activity.push(event));
  const app = Fastify({ logger: false });
  apps.push(app);
  registerHookRoutes(app, {
    store,
    ledger,
    bus,
    cliVersion: options.cliVersion === undefined ? '2.1.308' : options.cliVersion,
    workspaceRoot: WORKSPACE,
    decisions: options.decisions?.({ ledger, bus, store, dataDir }),
    selector: options.selector?.(ledger),
  });
  options.routes?.(app);
  await app.ready();
  return {
    app,
    store,
    ledger,
    bus,
    claudeHome,
    ledgerDir,
    activity,
    post: (event, payload) => app.inject({ method: 'POST', url: '/api/hook', payload: { event, payload } }),
    postRaw: (body, contentType = 'application/json') =>
      app.inject({ method: 'POST', url: '/api/hook', headers: { 'content-type': contentType }, payload: body }),
  };
}

const PRE_TOOL_USE = {
  session_id: 's1',
  cwd: REPO_DIR,
  tool_name: 'Bash',
  tool_input: { description: 'List files' },
};

/** Where Claude Code keeps a transcript of the session s1: <claudeHome>/projects/-x/s1.jsonl. */
const transcriptOf = (r: Rig): string => join(r.claudeHome, 'projects', '-x', 's1.jsonl');

/** Every line of every day file in the ledger directory, raw. */
function ledgerLines(dir: string): string[] {
  return readdirSync(dir)
    .toSorted()
    .flatMap((name) => readFileSync(join(dir, name), 'utf8').split('\n').filter((line) => line !== ''));
}

// ---------------------------------------------------------------------------------------------------------------------
// The state mapping, through the route (the mapping itself is unit-tested with the store)
// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/hook: state', () => {
  it('answers a PreToolUse with 204 and no body; the session gets its line and its transcript path', async () => {
    const r = await rig();

    const res = await r.post('PreToolUse', { ...PRE_TOOL_USE, transcript_path: transcriptOf(r) });

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    const session = r.store.get('s1');
    expect(session?.activity).toBe('Running Bash: List files');
    expect(session?.transcriptPath).toBe(transcriptOf(r));
    expect(session?.repo).toBe('Backend/x');
    expect(errors).not.toHaveBeenCalled();
  });

  it('a PermissionRequest sets pendingDecision and a PermissionDenied clears it', async () => {
    const r = await rig();

    const call = { ...PRE_TOOL_USE, tool_input: { description: 'Push the branch' } };
    await r.post('PermissionRequest', call);
    expect(r.store.get('s1')?.pendingDecision).toBe(true);
    expect(r.store.get('s1')?.state).toBe('waiting');
    expect(r.store.get('s1')?.activity).toBe('Needs permission: Bash Push the branch');

    const res = await r.post('PermissionDenied', call);   // a denial answers the request for that call

    expect(res.statusCode).toBe(204);
    expect(r.store.get('s1')?.pendingDecision).toBe(false);
    expect(r.store.get('s1')?.state).not.toBe('waiting');
  });

  it('a subagent\'s PostToolUse does not clear the main agent\'s PermissionRequest, the main agent\'s own does', async () => {
    const r = await rig();
    const call = { ...PRE_TOOL_USE, tool_input: { description: 'Push the branch' } };
    await r.post('PermissionRequest', call);

    await r.post('PostToolUse', { ...call, agent_id: 'a1', agent_type: 'Explore' });
    expect(r.store.get('s1')).toMatchObject({ pendingDecision: true, state: 'waiting', activity: 'Needs permission: Bash Push the branch' });

    await r.post('PostToolUse', call);
    expect(r.store.get('s1')).toMatchObject({ pendingDecision: false, activity: '' });
  });

  it('the same PreToolUse with an agent_id puts the line on that subagent, not on the session', async () => {
    const r = await rig();

    await r.post('PreToolUse', { ...PRE_TOOL_USE, transcript_path: transcriptOf(r), agent_id: 'a1', agent_type: 'Explore' });

    const session = r.store.get('s1');
    expect(session?.activity).toBe('');
    const subagent = session?.subagents.find((candidate) => candidate.agentId === 'a1');
    expect(subagent?.activity).toBe('Running Bash: List files');
    expect(subagent?.type).toBe('Explore');
    // The tool event's transcript_path is the parent's: it belongs to the session and is never stored on the subagent.
    expect(session?.transcriptPath).toBe(transcriptOf(r));
    expect(subagent?.transcriptPath).toBeNull();
  });

  it('a SubagentStop with agent_transcript_path stores it on the subagent, the file being on disk', async () => {
    const r = await rig();
    const own = join(r.claudeHome, 'projects', '-x', 's1', 'subagents', 'agent-a1.jsonl');
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, '');
    await r.post('SubagentStart', { session_id: 's1', cwd: REPO_DIR, agent_id: 'a1', agent_type: 'Explore' });

    const res = await r.post('SubagentStop', {
      session_id: 's1',
      cwd: REPO_DIR,
      agent_id: 'a1',
      agent_type: 'Explore',
      agent_transcript_path: own,
    });

    expect(res.statusCode).toBe(204);
    const subagent = r.store.get('s1')?.subagents.find((candidate) => candidate.agentId === 'a1');
    expect(subagent?.transcriptPath).toBe(own);
    expect(subagent?.status).toBe('done');
  });

  // Ruling R57: Claude Code ends short agents of its own that no SubagentStart, Agent call or transcript ever showed; each one was a row on the board.
  it('a SubagentStop for an agent that nothing else shows makes no subagent, and its row is in the ledger in full', async () => {
    const r = await rig();
    const payload = {
      session_id: 's1',
      cwd: REPO_DIR,
      agent_id: 'a9',
      agent_type: '',
      agent_transcript_path: join(r.claudeHome, 'projects', '-x', 's1', 'subagents', 'agent-a9.jsonl'),
      last_assistant_message: 'Reading the retry code',
      background_tasks: [{ id: 'a1', type: 'subagent', status: 'running', description: 'Re-review the fix', agent_type: 'general-purpose' }],
    };

    const res = await r.post('SubagentStop', payload);

    expect(res.statusCode).toBe(204);
    expect(r.store.get('s1')?.subagents).toEqual([]);
    const rows = r.ledger.query({ event: 'hook.SubagentStop' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: 'hook.SubagentStop', sessionId: 's1', agentId: 'a9', agentType: null });
    expect(rows[0]?.payload).toEqual(payload);
    expect(r.activity).toEqual([]);   // and no line on the feed: there is no subagent to say it of
    expect(errors).not.toHaveBeenCalled();
  });

  // Final minor 5: a path that is not under <claudeHome>/projects/ is not a transcript. The store leaves it out (and says so); the ledger
  // keeps the event as it was received.
  it('takes a transcript_path that is not under the projects directory for no path at all, and ledgers the event as it came', async () => {
    const r = await rig();
    const payload = { ...PRE_TOOL_USE, transcript_path: '/etc/passwd' };

    const res = await r.post('PreToolUse', payload);

    expect(res.statusCode).toBe(204);
    expect(r.store.get('s1')).toMatchObject({ activity: 'Running Bash: List files', transcriptPath: null });
    expect(r.ledger.query({ event: 'hook.PreToolUse' })[0]?.payload).toEqual(payload);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('/etc/passwd');
  });

  it('ends the session on a SessionEnd, with the reason from the payload', async () => {
    const r = await rig();
    await r.post('SessionStart', { session_id: 's1', cwd: REPO_DIR, source: 'startup' });

    await r.post('SessionEnd', { session_id: 's1', cwd: REPO_DIR, reason: 'logout' });

    expect(r.store.get('s1')?.state).toBe('done');
    expect(r.store.get('s1')?.endReason).toBe('logout');
  });

  it('does not create a session for a ledger-only event, whatever session id it carries', async () => {
    const r = await rig();

    const res = await r.post('ConfigChange', { session_id: 's1', cwd: REPO_DIR, source: 'user_settings' });

    expect(res.statusCode).toBe(204);
    expect(r.store.get('s1')).toBeUndefined();
    expect(r.ledger.query({})).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The ledger row
// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/hook: the ledger row', () => {
  it('writes one row per event: hook.<Name>, session, repo from the cwd, the cli version, and the payload in full', async () => {
    const r = await rig({ cliVersion: '2.1.308' });
    const payload = { ...PRE_TOOL_USE, hook_event_name: 'PreToolUse', permission_mode: 'default', tool_input: { description: 'List files', command: 'ls -la' } };

    await r.post('PreToolUse', payload);

    const rows = r.ledger.query({});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      v: 1,
      id: expect.stringMatching(ULID),
      at: expect.any(Number),
      event: 'hook.PreToolUse',
      sessionId: 's1',
      repo: 'Backend/x',
      agentId: null,
      agentType: null,
      cliVersion: '2.1.308',
      payload,
    });
    expect(Math.abs((rows[0]?.at ?? 0) - Date.now())).toBeLessThan(10_000);
  });

  it('takes the agent id and type from the payload of a subagent event', async () => {
    const r = await rig();

    await r.post('PreToolUse', { ...PRE_TOOL_USE, agent_id: 'a1', agent_type: 'Explore' });

    const [row] = r.ledger.query({});
    expect(row?.agentId).toBe('a1');
    expect(row?.agentType).toBe('Explore');
    expect(row?.payload.agent_id).toBe('a1');
  });

  it('writes a repo outside the workspace as the absolute cwd, and null for no cwd; no session id gives a null session', async () => {
    const r = await rig({ cliVersion: null });

    await r.post('Stop', { session_id: 's1', cwd: '/Users/meet/personal/x' });
    await r.post('Stop', { session_id: 's2' });
    await r.post('Stop', { cwd: WORKSPACE });
    await r.post('Stop', { session_id: 7, cwd: 12, agent_id: '', agent_type: false });

    const rows = r.ledger.query({}).toReversed();
    expect(rows.map((row) => [row.sessionId, row.repo, row.cliVersion])).toEqual([
      ['s1', '/Users/meet/personal/x', null],
      ['s2', null, null],
      [null, '.', null],
      [null, null, null],
    ]);
    expect(rows[3]?.agentId).toBeNull();
    expect(rows[3]?.agentType).toBeNull();
  });

  it('answers an event nobody has heard of with 204 and still logs it', async () => {
    const r = await rig();

    const res = await r.post('SomethingNew', { session_id: 's1', cwd: REPO_DIR, detail: 'x' });

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    const rows = r.ledger.query({ event: 'hook.SomethingNew' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toEqual({ session_id: 's1', cwd: REPO_DIR, detail: 'x' });
    expect(r.store.get('s1')).toBeUndefined();
    expect(r.activity).toEqual([]);
  });

  it('logs every installed ledger-only event too', async () => {
    const r = await rig();
    const names = ['PreCompact', 'PostCompact', 'PreModelSwitch', 'PostModelSwitch', 'UserPromptExpansion', 'TaskCreated', 'TaskCompleted', 'StopFailure', 'Elicitation', 'ElicitationResult', 'InstructionsLoaded', 'ConfigChange', 'CwdChanged'];

    for (const name of names) expect((await r.post(name, { session_id: 's1', cwd: REPO_DIR })).statusCode).toBe(204);

    expect(r.ledger.query({}).map((row) => row.event).toReversed()).toEqual(names.map((name) => `hook.${name}`));
    expect(r.activity).toEqual([]);   // none of them is shown on the activity feed
    expect(r.store.get('s1')).toBeUndefined();
  });

  it('writes the row to the ledger before the store sees the event, and tells the bus last', async () => {
    const r = await rig();
    const append = vi.spyOn(r.ledger, 'append');
    const heard = vi.fn();
    r.bus.on('activity', heard);
    let rowsWhenTheStoreWasCalled: LedgerRow[] = [];
    const applyHook = vi.spyOn(r.store, 'applyHook').mockImplementation(() => {
      rowsWhenTheStoreWasCalled = r.ledger.query({});
    });

    const res = await r.post('PreToolUse', PRE_TOOL_USE);

    expect(res.statusCode).toBe(204);
    expect(rowsWhenTheStoreWasCalled.map((row) => row.event)).toEqual(['hook.PreToolUse']);
    expect(append).toHaveBeenCalledTimes(1);
    expect(applyHook).toHaveBeenCalledTimes(1);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(append.mock.invocationCallOrder[0]).toBeLessThan(applyHook.mock.invocationCallOrder[0] ?? 0);
    expect(applyHook.mock.invocationCallOrder[0]).toBeLessThan(heard.mock.invocationCallOrder[0] ?? 0);
  });

  it('hands the store the envelope: the event name without the hook. prefix, the receipt time, and the untruncated payload', async () => {
    const r = await rig();
    const applyHook = vi.spyOn(r.store, 'applyHook');
    const before = Date.now();

    await r.post('PreToolUse', PRE_TOOL_USE);

    expect(applyHook).toHaveBeenCalledTimes(1);
    const env = applyHook.mock.calls[0]?.[0];
    expect(env?.event).toBe('PreToolUse');
    expect(env?.payload).toEqual(PRE_TOOL_USE);
    expect(env?.receivedAt).toBeGreaterThanOrEqual(before);
    expect(env?.receivedAt).toBeLessThanOrEqual(Date.now());
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The version on the row (ruling R47)
// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/hook: the events of the context hook', () => {
  it('ledgers glossary.injected and kb.surfaced under their own names, with the repo the hook reports', async () => {
    const r = await rig();

    await r.post('glossary.injected', { session_id: 's1', cwd: REPO_DIR, mode: 'SessionStart', slugs: ['a', 'b'], bytes: 900 });
    await r.post('glossary.injected', { session_id: 's1', cwd: REPO_DIR, mode: 'SubagentStart', slugs: ['a'], bytes: 100, agent_id: 'a1' });
    await r.post('kb.surfaced', { session_id: 's1', repo: 'Backend/x', note_ids: ['n1'] });

    expect(r.ledger.query({}).toReversed().map((row) => [row.event, row.repo, row.agentId])).toEqual([
      ['glossary.injected', 'Backend/x', null],
      ['glossary.injected', 'Backend/x', 'a1'],
      ['kb.surfaced', 'Backend/x', null],
    ]);
    expect(r.activity.map((event) => event.summary)).toEqual(['Injected 2 entries (900 chars)']);
    expect(errors).not.toHaveBeenCalled();
  });

  it('ledgers a fallback glossary.selected under its own name and tells the selector', async () => {
    const selector = new GlossarySelector({ glossary: {} as GlossaryStore, judge: null, ledger: null as unknown as Ledger, config: { enabled: true, model: 'm', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 }, workspaceRoot: WORKSPACE });
    const r = await rig({ selector: () => selector });

    await r.post('glossary.selected', { session_id: 's1', cwd: REPO_DIR, agent_id: null, promptSha256: 'abc', source: 'fallback', picked: ['replica'], scores: {}, ms: 3, inputTokens: null, mode: 'prompt' });

    expect(r.ledger.query({}).map((row) => [row.event, row.repo])).toEqual([['glossary.selected', 'Backend/x']]);
    expect(selector.selections(5)).toMatchObject([{ sessionId: 's1', source: 'fallback', picked: ['replica'], promptSha256: 'abc' }]);
    expect(errors).not.toHaveBeenCalled();
  });

  it('keeps the hook. prefix for every other name', async () => {
    const r = await rig();
    await r.post('glossary.other', { session_id: 's1' });
    expect(r.ledger.query({}).map((row) => row.event)).toEqual(['hook.glossary.other']);
  });
});

describe('POST /api/hook: the cliVersion of the row', () => {
  const rowsBySession = (r: Rig): [string | null, string | null][] => r.ledger.query({}).toReversed().map((row) => [row.sessionId, row.cliVersion]);

  it('is the version in the registry file of the session, which is the Claude Code that runs it, and not the one the server read at boot', async () => {
    const r = await rig({ cliVersion: '2.1.308', registry: [{ sessionId: 's1', version: '2.1.299' }, { sessionId: 's2', version: '2.1.305' }] });

    await r.post('PreToolUse', PRE_TOOL_USE);
    await r.post('PreToolUse', { ...PRE_TOOL_USE, session_id: 's2' });
    await r.post('Stop', { session_id: 's1', cwd: REPO_DIR });

    expect(rowsBySession(r)).toEqual([
      ['s1', '2.1.299'],
      ['s2', '2.1.305'],
      ['s1', '2.1.299'],
    ]);
  });

  it('is the version the server read at boot for a session the registry does not know, or whose file names no version', async () => {
    const r = await rig({ cliVersion: '2.1.308', registry: [{ sessionId: 's1', version: '' }] });

    await r.post('PreToolUse', PRE_TOOL_USE);
    await r.post('PreToolUse', { ...PRE_TOOL_USE, session_id: 'not-in-the-registry' });
    await r.post('Notification', { cwd: REPO_DIR, message: 'a payload without a session id' });

    expect(rowsBySession(r)).toEqual([
      ['s1', '2.1.308'],
      ['not-in-the-registry', '2.1.308'],
      [null, '2.1.308'],
    ]);
  });

  it('is null when neither is known', async () => {
    const r = await rig({ cliVersion: null, registry: [{ sessionId: 's1', version: '' }] });

    await r.post('PreToolUse', PRE_TOOL_USE);
    await r.post('PreToolUse', { ...PRE_TOOL_USE, session_id: 's2' });

    expect(rowsBySession(r)).toEqual([
      ['s1', null],
      ['s2', null],
    ]);
  });

  it('is the version of the registry for the events of a subagent as well, and for events that are only logged', async () => {
    const r = await rig({ cliVersion: '2.1.308', registry: [{ sessionId: 's1', version: '2.1.299' }] });

    await r.post('PreToolUse', { ...PRE_TOOL_USE, agent_id: 'a1', agent_type: 'Explore' });
    await r.post('ConfigChange', { session_id: 's1', cwd: REPO_DIR });

    expect(rowsBySession(r)).toEqual([
      ['s1', '2.1.299'],
      ['s1', '2.1.299'],
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The activity feed
// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/hook: the activity bus', () => {
  it('emits an activity event for a PreToolUse, projected from the ledger row', async () => {
    const r = await rig();

    await r.post('PreToolUse', PRE_TOOL_USE);

    const [row] = r.ledger.query({});
    expect(r.activity).toEqual([
      {
        id: row?.id,
        ledgerId: row?.id,
        at: row?.at,
        sessionId: 's1',
        repo: 'Backend/x',
        kind: 'tool',
        summary: 'Running Bash: List files',
      },
    ]);
  });

  it('emits for a permission request and the end of a turn, and for nothing that projects to null', async () => {
    const r = await rig();

    // a prompt, and the start of a subagent, have their feed lines from the transcript (the prompt and spawn rows): these rows have none
    await r.post('UserPromptSubmit', { session_id: 's1', cwd: REPO_DIR, prompt: 'fix the tests' });
    await r.post('SubagentStart', { session_id: 's1', cwd: REPO_DIR, agent_id: 'a1', agent_type: 'Explore' });
    await r.post('PostToolUse', { ...PRE_TOOL_USE, tool_response: { stdout: 'ok' } });
    await r.post('ConfigChange', { session_id: 's1', cwd: REPO_DIR });
    await r.post('PermissionRequest', PRE_TOOL_USE);
    await r.post('UserPromptSubmit', { session_id: 's1', cwd: REPO_DIR, agent_id: 'a1', agent_type: 'Explore', prompt: 'Found three retry sites.' });
    await r.post('Stop', { session_id: 's1', cwd: REPO_DIR });

    expect(r.activity.map((event) => [event.kind, event.summary])).toEqual([
      ['permission', 'Needs permission: Bash List files'],
      ['stop', 'Turn ended'],
    ]);
    // the rows that have no line are in the ledger all the same
    expect(r.ledger.query({}).map((row) => row.event).toSorted()).toEqual([
      'hook.ConfigChange',
      'hook.PermissionRequest',
      'hook.PostToolUse',
      'hook.Stop',
      'hook.SubagentStart',
      'hook.UserPromptSubmit',
      'hook.UserPromptSubmit',
    ]);
  });

  it('writes a UserPromptSubmit that the harness wrote in full, emits nothing for it, and leaves the session waiting (ruling R59)', async () => {
    const r = await rig();
    const handBack = `<agent-message from="ab588ba00187d6359">\n[Subagent hand-back] The report follows:\n${'  Status: DONE\n'.repeat(400)}</agent-message>`;
    const notification = '<task-notification>\n<task-id>a0882ca673569764f</task-id>\n<status>completed</status>\n</task-notification>';
    await r.post('PermissionRequest', PRE_TOOL_USE);
    r.activity.length = 0;

    await r.post('UserPromptSubmit', { session_id: 's1', cwd: REPO_DIR, prompt: handBack });
    await r.post('UserPromptSubmit', { session_id: 's1', cwd: REPO_DIR, prompt: notification });

    expect(r.activity).toEqual([]);
    expect(r.ledger.query({ event: 'hook.UserPromptSubmit' }).map((row) => row.payload)).toEqual([
      { session_id: 's1', cwd: REPO_DIR, prompt: notification },
      { session_id: 's1', cwd: REPO_DIR, prompt: handBack },
    ]);
    expect(r.store.get('s1')).toMatchObject({ state: 'waiting', pendingDecision: true, activity: 'Needs permission: Bash List files' });
  });

  it('emits the end of a subagent that names its type, and nothing for the end of one that names none (ruling R57)', async () => {
    const r = await rig();

    await r.post('SubagentStart', { session_id: 's1', cwd: REPO_DIR, agent_id: 'a1', agent_type: 'Explore' });
    await r.post('SubagentStop', { session_id: 's1', cwd: REPO_DIR, agent_id: 'a1', agent_type: 'Explore' });
    await r.post('SubagentStop', { session_id: 's1', cwd: REPO_DIR, agent_id: 'a9', agent_type: '', last_assistant_message: 'Reading the retry code' });

    expect(r.activity.map((event) => [event.kind, event.summary])).toEqual([['subagent.stop', 'Subagent finished: Explore']]);
    expect(r.ledger.query({ event: 'hook.SubagentStop' }).map((row) => [row.agentId, row.agentType])).toEqual([['a9', null], ['a1', 'Explore']]);   // both rows are in the ledger
  });

  it('gives the bus the row that was written: the id matches the ledger, and the large member that was cut stays cut', async () => {
    const r = await rig();
    const content = 'c'.repeat(50 * 1024);

    await r.post('PreToolUse', { ...PRE_TOOL_USE, tool_name: 'Write', tool_input: { file_path: '/a/b.ts', content } });

    const [row] = r.ledger.query({});
    expect(row?.payload.tool_input).toEqual({ file_path: '/a/b.ts', content: { truncated: true, bytes: 50 * 1024, sha256: createHash('sha256').update(content).digest('hex') } });
    expect(r.activity).toHaveLength(1);
    expect(r.activity[0]?.ledgerId).toBe(row?.id);
    // The activity line comes from the ledger row, and the row keeps the small members of the field that was cut: it still names the file.
    expect(r.activity[0]?.summary).toBe('Running Write: /a/b.ts');
    expect(r.store.get('s1')?.activity).toBe('Running Write: /a/b.ts');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Large payloads (Review Focus 7)
// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/hook: large payloads', () => {
  it('lands a PostToolUse with a 2 MB tool_response in the ledger as one row, the field replaced by its size and hash', async () => {
    const r = await rig();
    const big = 'x'.repeat(2 * MB);
    const applyHook = vi.spyOn(r.store, 'applyHook');

    const res = await r.post('PostToolUse', { ...PRE_TOOL_USE, tool_name: 'Read', tool_input: { file_path: '/a/b.txt' }, tool_response: big });

    expect(res.statusCode).toBe(204);
    const rows = r.ledger.query({});
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.tool_response).toEqual({ truncated: true, bytes: 2_097_152, sha256: createHash('sha256').update(big).digest('hex') });
    expect(rows[0]?.payload.tool_input).toEqual({ file_path: '/a/b.txt' });
    expect(rows[0]?.payload.session_id).toBe('s1');
    const lines = ledgerLines(r.ledgerDir);
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(lines[0] ?? '', 'utf8')).toBeLessThan(40 * 1024);
    // The store is not working from the ledger copy: it was handed the whole payload.
    expect((applyHook.mock.calls[0]?.[0].payload.tool_response as string).length).toBe(2 * MB);
  });

  it('cuts the 2 MB member out of a tool_response that is an object, and keeps the rest of it', async () => {
    const r = await rig();
    const stdout = 'o'.repeat(2 * MB);

    await r.post('PostToolUse', { ...PRE_TOOL_USE, tool_response: { stdout, stderr: '', interrupted: false } });

    expect(r.ledger.query({})[0]?.payload.tool_response).toEqual({
      stdout: { truncated: true, bytes: 2_097_152, sha256: createHash('sha256').update(stdout).digest('hex') },
      stderr: '',
      interrupted: false,
    });
    expect(Buffer.byteLength(ledgerLines(r.ledgerDir)[0] ?? '', 'utf8')).toBeLessThan(40 * 1024);
  });

  it('keeps the path of a Write of 2 MB: tool_input keeps its file_path and only the content is replaced', async () => {
    const r = await rig();
    const content = 'w'.repeat(2 * MB);
    const marker = { truncated: true, bytes: 2_097_152, sha256: createHash('sha256').update(content).digest('hex') };
    const applyHook = vi.spyOn(r.store, 'applyHook');

    const res = await r.post('PostToolUse', {
      ...PRE_TOOL_USE,
      tool_name: 'Write',
      tool_input: { file_path: '/x/y.ts', content },
      tool_response: { type: 'create', filePath: '/x/y.ts', content, structuredPatch: [] },
    });

    expect(res.statusCode).toBe(204);
    const rows = r.ledger.query({});
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.tool_input).toEqual({ file_path: '/x/y.ts', content: marker });
    expect(rows[0]?.payload.tool_response).toEqual({ type: 'create', filePath: '/x/y.ts', content: marker, structuredPatch: [] });
    const lines = ledgerLines(r.ledgerDir);
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(lines[0] ?? '', 'utf8')).toBeLessThan(40 * 1024);
    // The store was handed the whole payload.
    expect((applyHook.mock.calls[0]?.[0].payload.tool_input as { content: string }).content.length).toBe(2 * MB);
  });

  it('still shows "Running Write: /x/y.ts" on the activity feed and on the card for a Write of 2 MB, and the same path when it asks permission', async () => {
    const r = await rig();
    const content = 'w'.repeat(2 * MB);

    const res = await r.post('PreToolUse', { ...PRE_TOOL_USE, tool_name: 'Write', tool_input: { file_path: '/x/y.ts', content } });

    expect(res.statusCode).toBe(204);
    expect(r.activity).toHaveLength(1);
    expect(r.activity[0]?.kind).toBe('tool');
    expect(r.activity[0]?.summary).toBe('Running Write: /x/y.ts');
    expect(r.store.get('s1')?.activity).toBe('Running Write: /x/y.ts');
    expect(r.ledger.query({})[0]?.payload.tool_input).toMatchObject({ file_path: '/x/y.ts', content: { truncated: true, bytes: 2_097_152 } });

    await r.post('PermissionRequest', { ...PRE_TOOL_USE, tool_name: 'Write', tool_input: { file_path: '/x/y.ts', content } });

    expect(r.activity.map((event) => event.summary)).toEqual(['Running Write: /x/y.ts', 'Needs permission: Write /x/y.ts']);
  });

  it('replaces a tool_input of 2,000 members of 100 bytes whole: none of them is large, and together they are', async () => {
    const r = await rig();
    const input = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`k${String(i)}`, 'v'.repeat(100)]));
    const json = JSON.stringify(input);

    const res = await r.post('PostToolUse', { ...PRE_TOOL_USE, tool_input: input });

    expect(res.statusCode).toBe(204);
    expect(r.ledger.query({})[0]?.payload.tool_input).toEqual({ truncated: true, bytes: Buffer.byteLength(json, 'utf8'), sha256: createHash('sha256').update(json).digest('hex') });
    expect(Buffer.byteLength(ledgerLines(r.ledgerDir)[0] ?? '', 'utf8')).toBeLessThan(40 * 1024);
  });

  it('keeps answering while payloads of 2 MB come in, and answers a small one straight after', async () => {
    const r = await rig();
    const big = 'x'.repeat(2 * MB);

    const started = performance.now();
    const results = await Promise.all([
      r.post('PostToolUse', { ...PRE_TOOL_USE, tool_response: big }),
      r.post('PostToolUse', { ...PRE_TOOL_USE, tool_response: big }),
      r.post('PostToolUse', { ...PRE_TOOL_USE, tool_response: big }),
    ]);
    const afterBig = performance.now();
    const small = await r.post('Stop', { session_id: 's1', cwd: REPO_DIR });
    const smallTook = performance.now() - afterBig;

    expect(results.map((res) => res.statusCode)).toEqual([204, 204, 204]);
    expect(small.statusCode).toBe(204);
    expect(afterBig - started).toBeLessThan(5_000);
    expect(smallTook).toBeLessThan(1_000);
    expect(r.ledger.query({})).toHaveLength(4);
  });

  it('takes a 2 MB body over a real socket (the default 1 MB body limit does not apply to this route)', async () => {
    const r = await rig();
    await r.app.listen({ port: 0, host: '127.0.0.1' });
    const address = r.app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const res = await fetch(`http://127.0.0.1:${String(port)}/api/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'PostToolUse', payload: { ...PRE_TOOL_USE, tool_response: 'x'.repeat(2 * MB) } }),
    });
    const small = await fetch(`http://127.0.0.1:${String(port)}/api/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'Stop', payload: { session_id: 's1' } }),
    });

    expect(res.status).toBe(204);
    expect(small.status).toBe(204);
    expect(r.ledger.query({ event: 'hook.PostToolUse' })).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A body that is not the expected shape is still logged, and still answered with 204
// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/hook: bodies of any shape', () => {
  const cases: { name: string; body: string; contentType?: string; event: string; payload: unknown }[] = [
    { name: 'an array', body: '[1,2]', event: 'hook.Unknown', payload: { _raw: [1, 2] } },
    { name: 'a string', body: '"text"', event: 'hook.Unknown', payload: { _raw: 'text' } },
    { name: 'a number', body: '42', event: 'hook.Unknown', payload: { _raw: 42 } },
    { name: 'null', body: 'null', event: 'hook.Unknown', payload: { _raw: null } },
    { name: 'an empty object', body: '{}', event: 'hook.Unknown', payload: {} },
    { name: 'an object with neither event nor payload', body: '{"foo":1}', event: 'hook.Unknown', payload: { foo: 1 } },
    { name: 'a payload with no event', body: '{"payload":{"session_id":"s9"}}', event: 'hook.Unknown', payload: { session_id: 's9' } },
    { name: 'an event with no payload', body: '{"event":"Stop"}', event: 'hook.Stop', payload: { event: 'Stop' } },
    { name: 'a payload that is a string', body: '{"event":"Stop","payload":"text"}', event: 'hook.Stop', payload: { _raw: 'text' } },
    { name: 'a payload that is null', body: '{"event":"Stop","payload":null}', event: 'hook.Stop', payload: { _raw: null } },
    { name: 'a payload that is an array', body: '{"event":"Stop","payload":[1]}', event: 'hook.Stop', payload: { _raw: [1] } },
    { name: 'an event that is not a string', body: '{"event":7,"payload":{"a":1}}', event: 'hook.Unknown', payload: { a: 1 } },
    { name: 'an empty event name', body: '{"event":"","payload":{"a":1}}', event: 'hook.Unknown', payload: { a: 1 } },
    { name: 'text that is not JSON', body: '{bad json', event: 'hook.Unknown', payload: { _unparsed: '{bad json' } },
    { name: 'JSON with a charset', body: '{"event":"Stop","payload":{"a":1}}', contentType: 'application/json; charset=utf-8', event: 'hook.Stop', payload: { a: 1 } },
    { name: 'text sent as text/plain', body: 'hello', contentType: 'text/plain', event: 'hook.Unknown', payload: { _unparsed: 'hello' } },
    { name: 'JSON sent as text/plain, kept as text', body: '{"event":"Stop","payload":{"a":1}}', contentType: 'text/plain', event: 'hook.Unknown', payload: { _unparsed: '{"event":"Stop","payload":{"a":1}}' } },
    { name: 'JSON sent as a form, kept as text', body: '{"event":"Stop","payload":{"a":1}}', contentType: 'application/x-www-form-urlencoded', event: 'hook.Unknown', payload: { _unparsed: '{"event":"Stop","payload":{"a":1}}' } },
    { name: 'an empty text/plain body', body: '  ', contentType: 'text/plain', event: 'hook.Unknown', payload: { _raw: null } },
    { name: 'an empty body', body: '', event: 'hook.Unknown', payload: { _raw: null } },
    {
      name: 'a payload with keys called __proto__ and constructor',
      body: '{"event":"Stop","payload":{"__proto__":{"x":1},"constructor":{"y":2},"z":3}}',
      event: 'hook.Stop',
      payload: JSON.parse('{"__proto__":{"x":1},"constructor":{"y":2},"z":3}') as unknown,
    },
  ];

  it.each(cases)('logs $name as $event and answers 204', async ({ body, contentType, event, payload }) => {
    const r = await rig();

    const res = await r.postRaw(body, contentType);

    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    const rows = r.ledger.query({});
    expect(rows).toHaveLength(1);
    expect(rows[0]?.event).toBe(event);
    expect(rows[0]?.payload).toEqual(payload);
    expect(errors).not.toHaveBeenCalled();
  });

  it('logs a request with no content type at all, as text', async () => {
    const r = await rig();

    const res = await r.app.inject({ method: 'POST', url: '/api/hook', payload: '{"event":"Stop","payload":{"a":1}}' });

    expect(res.statusCode).toBe(204);
    expect(r.ledger.query({})[0]?.payload).toEqual({ _unparsed: '{"event":"Stop","payload":{"a":1}}' });
  });

  it('does not let a form or plain-text POST (which a web page can send) pose as a hook event', async () => {
    const r = await rig();
    await r.post('SessionStart', { session_id: 's1', cwd: REPO_DIR });
    const forged = JSON.stringify({ event: 'SessionEnd', payload: { session_id: 's1', cwd: REPO_DIR, reason: 'forged' } });

    for (const contentType of ['text/plain', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/octet-stream']) {
      const res = await r.postRaw(forged, contentType);
      expect(res.statusCode, contentType).toBe(204);
    }

    expect(r.store.get('s1')?.state).not.toBe('done');
    expect(r.store.get('s1')?.endReason).toBeNull();
    expect(r.ledger.query({ event: 'hook.SessionEnd' })).toEqual([]);
    expect(r.ledger.query({ event: 'hook.Unknown' })).toHaveLength(5);   // each was kept, as text
  });

  it('keeps an unparsed body over 32 KB as its size and hash', async () => {
    const r = await rig();
    const text = `{not json ${'z'.repeat(50 * 1024)}`;

    const res = await r.postRaw(text);

    expect(res.statusCode).toBe(204);
    expect(r.ledger.query({})[0]?.payload._unparsed).toEqual({ truncated: true, bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });
  });

  it('is lenient on this route only: another route of the same app keeps Fastify\'s own parsing', async () => {
    const r = await rig({
      routes: (app) => {
        app.post('/other', (request) => ({ got: request.body }));
      },
    });

    const bad = await r.app.inject({ method: 'POST', url: '/other', headers: { 'content-type': 'application/json' }, payload: '{bad' });
    const good = await r.app.inject({ method: 'POST', url: '/other', headers: { 'content-type': 'application/json' }, payload: '{"a":1}' });
    const big = await r.app.inject({ method: 'POST', url: '/other', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ x: 'x'.repeat(2 * MB) }) });

    expect(bad.statusCode).toBe(400);
    expect(good.json()).toEqual({ got: { a: 1 } });
    expect(big.statusCode).toBe(413);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Nothing the relay sends may turn into a 500, and nothing that fails may stop the other steps
// ---------------------------------------------------------------------------------------------------------------------

describe('POST /api/hook: failures', () => {
  it('still answers 204 when applyHook throws, keeps the ledger row, and logs the first failure once', async () => {
    const r = await rig();
    vi.spyOn(r.store, 'applyHook').mockImplementation(() => {
      throw new Error('boom in the store');
    });

    const first = await r.post('PreToolUse', PRE_TOOL_USE);
    const second = await r.post('PostToolUse', PRE_TOOL_USE);

    expect(first.statusCode).toBe(204);
    expect(second.statusCode).toBe(204);
    expect(r.ledger.query({}).map((row) => row.event)).toEqual(['hook.PostToolUse', 'hook.PreToolUse']);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('boom in the store');
    expect(r.activity.map((event) => event.kind)).toEqual(['tool']);   // the bus step still ran for the Pre row
  });

  it('still updates the store and answers 204 when the ledger cannot be written, and logs it once', async () => {
    const r = await rig();
    vi.spyOn(r.ledger, 'append').mockImplementation(() => {
      throw new Error('disk full');
    });

    const first = await r.post('PreToolUse', { ...PRE_TOOL_USE, transcript_path: transcriptOf(r) });
    const second = await r.post('Stop', { session_id: 's1', cwd: REPO_DIR });

    expect(first.statusCode).toBe(204);
    expect(second.statusCode).toBe(204);
    expect(r.store.get('s1')?.transcriptPath).toBe(transcriptOf(r));
    expect(r.activity).toEqual([]);   // the activity feed is a projection of the ledger: no row, no activity
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('disk full');
  });

  it('answers 204 when a listener of the bus throws, and logs it once', async () => {
    const r = await rig();
    r.bus.on('activity', () => {
      throw new Error('listener broke');
    });

    const first = await r.post('PreToolUse', PRE_TOOL_USE);
    const second = await r.post('Stop', { session_id: 's1', cwd: REPO_DIR });

    expect(first.statusCode).toBe(204);
    expect(second.statusCode).toBe(204);
    expect(r.ledger.query({})).toHaveLength(2);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0]?.[0])).toContain('listener broke');
  });

  it('logs each kind of failure once on its own', async () => {
    const r = await rig();
    vi.spyOn(r.store, 'applyHook').mockImplementation(() => {
      throw new Error('store broke');
    });
    vi.spyOn(r.ledger, 'append').mockImplementation(() => {
      throw new Error('ledger broke');
    });

    await r.post('PreToolUse', PRE_TOOL_USE);
    await r.post('PreToolUse', PRE_TOOL_USE);

    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors.mock.calls.map((call) => String(call[0])).join('\n')).toMatch(/store broke[\s\S]*ledger broke|ledger broke[\s\S]*store broke/);
  });
});

describe('decision store feed', () => {
  const make = (box: { decisions?: DecisionStore }) => ({
    decisions: (deps: { ledger: Ledger; bus: Bus; store: SessionStore; dataDir: string }) =>
      (box.decisions = new DecisionStore({ ledger: deps.ledger, bus: deps.bus, sessions: deps.store, routesFile: join(deps.dataDir, 'inbox', 'routes.json'), holdSeconds: 120 })),
  });

  it('a PostToolUse after the ledger row settles the decision, and a 204 stays', async () => {
    const box: { decisions?: DecisionStore } = {};
    const r = await rig(make(box));
    const { id } = box.decisions!.ask({ kind: 'permission', payload: { session_id: 's1', tool_name: 'Bash' } });
    const res = await r.post('PostToolUse', { session_id: 's1', cwd: REPO_DIR, tool_name: 'Bash', tool_use_id: 'x' });
    expect(res.statusCode).toBe(204);
    expect(box.decisions!.pending()).toEqual([]);
    expect(r.ledger.query({ event: 'decision.answered' })[0]?.payload).toMatchObject({ id, by: 'terminal' });
  });

  it('a store that throws never changes the 204', async () => {
    const box: { decisions?: DecisionStore } = {};
    const r = await rig(make(box));
    vi.spyOn(box.decisions!, 'observe').mockImplementation(() => { throw new Error('boom'); });
    const res = await r.post('Stop', { session_id: 's1', cwd: REPO_DIR });
    expect(res.statusCode).toBe(204);
  });
});
