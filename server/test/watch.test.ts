import { NOTIFICATION_DEFAULTS } from '@taskmaster/shared';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, copyFileSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import type { AgentsEntry } from '../src/sources/agents';
import { SessionStore } from '../src/store/sessions';
import type { StopWatchers, WatchOptions } from '../src/watch';
import { startWatchers } from '../src/watch';
import { agentsEntry } from './helpers/agents';
import { useTempDirs } from './helpers/temp';

// ---------------------------------------------------------------------------------------------------------------------
// Every test watches a temp claudeHome (never the real ~/.claude) and a temp dataDir with a real SessionStore whose refresh methods are spied
// on. The store's agents list is injected. The watchers are real chokidar watchers, so these tests touch real files and wait
// for real events. Most wait for the watchers' `ready` first; a few do not, to show that a file written right after startWatchers
// returns is reported all the same, and a file written right before it is started is not.
// ---------------------------------------------------------------------------------------------------------------------

const WORKSPACE = '/Users/meet/workspace';
const REPO_DIR = `${WORKSPACE}/Backend/storefront-server`;
const SID = '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44';   // the session id inside the Task 4 fixture
const OTHER = 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1';
const fixturePath = fileURLToPath(new URL('./fixtures/transcript-small.jsonl', import.meta.url));
const STATUSLINE_SCRIPT = fileURLToPath(new URL('../../hooks/taskmaster_statusline.py', import.meta.url));

const stops: StopWatchers[] = [];
const stores: SessionStore[] = [];
let errors: MockInstance<typeof console.error>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// How long after the last write of a burst the tests of the debounce wait for its call. What they show is the lower bound: the call comes 250 ms after the LAST
// write, not after the first (the five writes of a burst span 160 ms, so a debounce counted from the first would call 90 ms after the last), and it comes once.
// The upper bound only has to tell the debounce from the poll, which `begin` sets a minute apart: 600 ms, as it was, failed on a machine under load, where
// the operating system can deliver a file event late and the timer can fire late. chokidar runs timers of its own, so fake timers are not a way out.
const BURST_LIMIT_MS = 2_000;

const tempDir = useTempDirs('taskmaster-watch-');

beforeEach(() => {
  // A step that fails is logged to stderr once; the tests that cause one look at this spy, every other test checks it stayed quiet.
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

const agent = (sessionId: string, over: Partial<AgentsEntry> = {}): AgentsEntry =>
  agentsEntry(sessionId, { cwd: REPO_DIR, pid: 41001, startedAt: Date.now() - 60_000, ...over });

interface Rig {
  store: SessionStore;
  config: Config;
  claudeHome: string;
  sessionsDir: string;
  projectsDir: string;
  jobsDir: string;
  statuslineDir: string;   // <dataDir>/statusline
  agents: { current: AgentsEntry[] };
  /** The ids refreshTranscript was called with, and when (performance.now()). */
  transcripts: { id: string; at: number }[];
  /** The same for refreshStatusline. */
  statuslines: { id: string; at: number }[];
  refreshTranscript: MockInstance<SessionStore['refreshTranscript']>;
  refreshSessions: MockInstance<SessionStore['refreshSessions']>;
  refreshJobs: MockInstance<SessionStore['refreshJobs']>;
  refreshStatusline: MockInstance<SessionStore['refreshStatusline']>;
  refreshStatuslines: MockInstance<SessionStore['refreshStatuslines']>;
}

interface RigOptions {
  /** Directories to create up front, all of them by default: statusline is <dataDir>/statusline, the others are in claudeHome. */
  dirs?: ('sessions' | 'projects' | 'jobs' | 'statusline')[];
  /** Leave the store's own refresh methods alone (they are spied on either way, but only replaced when this is false). */
  real?: boolean;
  agents?: AgentsEntry[];
}

function rig(options: RigOptions = {}): Rig {
  const claudeHome = tempDir();
  const dataDir = tempDir();
  const sessionsDir = join(claudeHome, 'sessions');
  const projectsDir = join(claudeHome, 'projects');
  const jobsDir = join(claudeHome, 'jobs');
  const statuslineDir = join(dataDir, 'statusline');
  const dirs = options.dirs ?? ['sessions', 'projects', 'jobs', 'statusline'];
  for (const name of dirs) mkdirSync(name === 'statusline' ? statuslineDir : join(claudeHome, name), { recursive: true });
  if (dirs.includes('projects')) mkdirSync(join(projectsDir, '-x'), { recursive: true });   // the project directory most tests write into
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
  const agents = { current: options.agents ?? [] };
  const store = new SessionStore({ config, isPidAlive: () => true, now: () => Date.now(), listAgents: async () => agents.current });
  stores.push(store);
  const transcripts: Rig['transcripts'] = [];
  const real = store.refreshTranscript.bind(store);
  const refreshTranscript = vi.spyOn(store, 'refreshTranscript').mockImplementation((id: string) => {
    transcripts.push({ id, at: performance.now() });
    if (options.real === true) real(id);
  });
  const refreshSessions = vi.spyOn(store, 'refreshSessions');
  const refreshJobs = vi.spyOn(store, 'refreshJobs');
  const statuslines: Rig['statuslines'] = [];
  const realStatusline = store.refreshStatusline.bind(store);
  const refreshStatusline = vi.spyOn(store, 'refreshStatusline').mockImplementation((id: string) => {
    statuslines.push({ id, at: performance.now() });
    if (options.real === true) realStatusline(id);
  });
  const refreshStatuslines = vi.spyOn(store, 'refreshStatuslines');
  if (options.real !== true) {
    refreshSessions.mockResolvedValue(undefined);
    refreshJobs.mockImplementation(() => undefined);
    refreshStatuslines.mockImplementation(() => undefined);
  }
  return {
    store,
    config,
    claudeHome,
    sessionsDir,
    projectsDir,
    jobsDir,
    statuslineDir,
    agents,
    transcripts,
    statuslines,
    refreshTranscript,
    refreshSessions,
    refreshJobs,
    refreshStatusline,
    refreshStatuslines,
  };
}

/** Starts the watchers (a slow poll unless asked for another) and waits until they are looking. */
async function begin(r: Rig, options: WatchOptions = {}): Promise<StopWatchers> {
  const stop = startWatchers(r.store, r.config, { pollMs: 60_000, ...options });
  stops.push(stop);
  await stop.ready;
  return stop;
}

/**
 * A file is old news when it was last modified before the watchers started; its time and the start are compared in whole milliseconds,
 * so a file written within the same millisecond as the start still counts as news. The tests that set files up and then say nothing is
 * reported for them wait a moment first.
 */
const settle = (): Promise<void> => sleep(5);

/**
 * Runs `action` and waits until `spy` has been called again. A file that is created is reported as added and, a moment later, as
 * changed (the write that fills it), and if the two arrive more than the debounce apart they are two calls, so the tests that follow
 * one step with another do not count calls: they wait for a call that comes after the step.
 */
async function calledAfter(spy: MockInstance, action: () => void, timeout = 3000): Promise<void> {
  const before = spy.mock.calls.length;
  action();
  await vi.waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(before), { timeout, interval: 5 });
}

/** Waits until `spy` has not been called for `ms`: the late second event of the last step is over. */
async function quiet(spy: MockInstance, ms = 150): Promise<void> {
  let seen: number;
  do {
    seen = spy.mock.calls.length;
    await sleep(ms);
  } while (spy.mock.calls.length !== seen);
}

const transcriptOf = (r: Rig, sessionId = SID, slug = '-x'): string => join(r.projectsDir, slug, `${sessionId}.jsonl`);
const row = (n: number): string => `${JSON.stringify({ type: 'user', uuid: `u-${String(n)}`, message: { role: 'user', content: `prompt ${String(n)}` } })}\n`;

function write(path: string, content = row(1)): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

// ---------------------------------------------------------------------------------------------------------------------
// transcripts
// ---------------------------------------------------------------------------------------------------------------------

describe('startWatchers: transcripts', () => {
  it('calls refreshTranscript with the session id of a new transcript file, once, within 500 ms', async () => {
    const r = rig();
    await begin(r, { pollMs: undefined });
    const wroteAt = performance.now();

    write(transcriptOf(r));
    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith(SID), { timeout: 500, interval: 5 });
    const delay = r.transcripts[0].at - wroteAt;
    await sleep(500);   // a second call for the same write would show here

    expect(r.refreshTranscript).toHaveBeenCalledTimes(1);
    expect(r.refreshTranscript).toHaveBeenCalledWith(SID);
    expect(delay).toBeGreaterThanOrEqual(240);   // the 250 ms debounce is waited out
    expect(delay).toBeLessThan(500);
    expect(errors).not.toHaveBeenCalled();
  });

  it('calls it once when a fixture transcript that is already there is touched', async () => {
    const r = rig();
    const path = transcriptOf(r);
    copyFileSync(fixturePath, path);
    await begin(r, { pollMs: undefined });

    appendFileSync(path, row(2));
    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith(SID), { timeout: 500, interval: 5 });
    await sleep(400);

    expect(r.refreshTranscript.mock.calls).toEqual([[SID]]);
  });

  it('reports a transcript that is written right after startWatchers returns, before chokidar has looked at anything', async () => {
    const r = rig();
    const stop = startWatchers(r.store, r.config, { pollMs: 60_000, debounceMs: 30 });
    stops.push(stop);

    write(transcriptOf(r));   // a new file, with no wait for ready

    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith(SID), { timeout: 1500, interval: 5 });
  });

  it('reports a transcript that is appended to right after startWatchers returns', async () => {
    const r = rig();
    const path = transcriptOf(r);
    copyFileSync(fixturePath, path);
    await sleep(60);   // the fixture is old news by now
    const stop = startWatchers(r.store, r.config, { pollMs: 60_000, debounceMs: 30 });
    stops.push(stop);

    appendFileSync(path, row(2));   // with no wait for ready

    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith(SID), { timeout: 1500, interval: 5 });
  });

  it('does not call for a transcript that was there before the watchers started, even one written a moment before', async () => {
    const r = rig();
    copyFileSync(fixturePath, transcriptOf(r));
    write(transcriptOf(r, OTHER), row(1));

    await settle();
    await begin(r, { debounceMs: 20 });
    await sleep(200);

    expect(r.refreshTranscript).not.toHaveBeenCalled();
  });

  it('waits 250 ms after the last of a burst of appends, and calls once for the burst', async () => {
    const r = rig();
    const path = transcriptOf(r);
    copyFileSync(fixturePath, path);
    await begin(r);

    let lastWrite = 0;
    for (let n = 2; n <= 6; n += 1) {
      appendFileSync(path, row(n));
      lastWrite = performance.now();
      await sleep(40);
    }
    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalled(), { timeout: BURST_LIMIT_MS, interval: 5 });
    await sleep(500);

    expect(r.transcripts).toHaveLength(1);
    expect(r.transcripts[0].at - lastWrite).toBeGreaterThanOrEqual(240);
    expect(r.transcripts[0].at - lastWrite).toBeLessThan(BURST_LIMIT_MS);
  });

  it('keeps the debounce of each path apart: two transcripts written together are one call each', async () => {
    const r = rig();
    await begin(r, { debounceMs: 60 });

    write(transcriptOf(r, SID), row(1));
    write(transcriptOf(r, OTHER), row(1));
    await vi.waitFor(() => expect(new Set(r.transcripts.map((call) => call.id))).toEqual(new Set([SID, OTHER])), { timeout: 1500, interval: 5 });
  });

  it('notices a transcript in a project directory that did not exist when it started', async () => {
    const r = rig();
    await begin(r, { debounceMs: 30 });

    write(transcriptOf(r, SID, '-Users-meet-workspace-new-project'));

    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith(SID), { timeout: 1500, interval: 5 });
  });

  it('has nothing to read in a transcript that is removed', async () => {
    const r = rig();
    const path = transcriptOf(r);
    copyFileSync(fixturePath, path);
    await begin(r, { debounceMs: 30 });
    await calledAfter(r.refreshTranscript, () => appendFileSync(path, row(2)));
    await quiet(r.refreshTranscript);
    const calls = r.refreshTranscript.mock.calls.length;

    unlinkSync(path);
    await sleep(300);

    expect(r.refreshTranscript.mock.calls.length).toBe(calls);
  });

  it('refreshes the parent session when a subagent writes its transcript or its meta file', async () => {
    const r = rig();
    const subagents = join(r.projectsDir, '-x', SID, 'subagents');
    mkdirSync(subagents, { recursive: true });
    await begin(r, { debounceMs: 30 });

    await calledAfter(r.refreshTranscript, () => write(join(subagents, 'agent-a5c2e91f7b3d40a68.jsonl'), row(1)));   // a subagent transcript
    await quiet(r.refreshTranscript);
    await calledAfter(r.refreshTranscript, () => write(join(subagents, 'agent-a5c2e91f7b3d40a68.meta.json'), '{"toolUseId":"toolu_1"}'));   // its meta file
    await quiet(r.refreshTranscript);
    await calledAfter(r.refreshTranscript, () => appendFileSync(join(subagents, 'agent-a5c2e91f7b3d40a68.jsonl'), row(2)));   // it is written to

    expect(new Set(r.transcripts.map((call) => call.id))).toEqual(new Set([SID]));
  });

  it('knows the parent of a subagent file from its directory, however the session is named', async () => {
    const r = rig();
    const subagents = join(r.projectsDir, '-x', 'sess-1', 'subagents');
    mkdirSync(subagents, { recursive: true });
    await begin(r, { debounceMs: 30 });

    write(join(subagents, 'agent-a1.jsonl'), row(1));

    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith('sess-1'), { timeout: 1500, interval: 5 });
  });

  it('ignores files that are not a transcript or a subagent file', async () => {
    const r = rig();
    const session = join(r.projectsDir, '-x', SID);
    mkdirSync(join(session, 'subagents'), { recursive: true });
    await begin(r, { debounceMs: 30 });

    write(join(r.projectsDir, '-x', 'notes.txt'), 'x');
    write(join(r.projectsDir, '-x', 'settings.json'), '{}');
    write(join(session, 'subagents', 'agent-a1.forked-skill.json'), '{}');
    write(join(session, 'subagents', 'agent-a1.forked-skill.marker.json'), '{}');
    write(join(session, 'subagents', 'readme.md'), 'x');
    write(join(session, 'tool-results', 'big.txt'), 'x');
    write(join(r.projectsDir, '-x', 'a', 'b', 'c', 'too-deep.jsonl'), row(1));   // more than three directories down
    write(join(r.projectsDir, 'top-level.jsonl'), row(1));                       // no session has this path
    await sleep(400);

    expect(r.refreshTranscript).not.toHaveBeenCalled();
    expect(r.refreshSessions).not.toHaveBeenCalled();
    expect(r.refreshJobs).not.toHaveBeenCalled();
  });

  it('looks a .jsonl path up among the transcript paths the store knows before it ignores it', async () => {
    const r = rig();
    const odd = join(r.projectsDir, '-x', 'moved', 'odd-name.jsonl');
    const unknown = join(r.projectsDir, '-x', 'moved', 'nobody.jsonl');
    mkdirSync(dirname(odd), { recursive: true });
    r.store.applyHook({ event: 'SessionStart', receivedAt: Date.now(), payload: { session_id: SID, cwd: REPO_DIR, transcript_path: odd } });
    await begin(r, { debounceMs: 30 });

    write(unknown, row(1));
    write(odd, row(1));

    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith(SID), { timeout: 1500, interval: 5 });
    await quiet(r.refreshTranscript);
    expect(new Set(r.transcripts.map((call) => call.id))).toEqual(new Set([SID]));   // nothing for the file that is nobody's
  });

  it('refreshes the session whose subagent has a transcript at a path that is not the usual one', async () => {
    const r = rig();
    const odd = join(r.projectsDir, '-x', 'moved', 'subagent-run.jsonl');
    write(odd, row(1));   // the agent writes its transcript as it runs, before it stops
    r.store.applyHook({ event: 'SubagentStart', receivedAt: Date.now(), payload: { session_id: SID, cwd: REPO_DIR, agent_id: 'a1', agent_type: 'Explore' } });
    r.store.applyHook({ event: 'SubagentStop', receivedAt: Date.now(), payload: { session_id: SID, cwd: REPO_DIR, agent_id: 'a1', agent_type: 'Explore', agent_transcript_path: odd } });
    await settle();
    await begin(r, { debounceMs: 30 });

    appendFileSync(odd, row(2));

    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith(SID), { timeout: 1500, interval: 5 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// the registry, the jobs
// ---------------------------------------------------------------------------------------------------------------------

describe('startWatchers: ~/.claude/sessions', () => {
  it('calls refreshSessions when a registry file is added, changed or removed', async () => {
    const r = rig();
    const file = join(r.sessionsDir, '41001.json');
    await begin(r, { debounceMs: 30 });

    await calledAfter(r.refreshSessions, () => write(file, '{"pid":41001}'));   // added
    await quiet(r.refreshSessions);
    await calledAfter(r.refreshSessions, () => appendFileSync(file, ' '));       // changed
    await quiet(r.refreshSessions);
    await calledAfter(r.refreshSessions, () => unlinkSync(file));                // removed
  });

  it('ignores the key files that sit beside the registry files', async () => {
    const r = rig();
    await begin(r, { debounceMs: 30 });

    write(join(r.sessionsDir, `41001.${'0123456789abcdef'.repeat(4)}.key`), 'secret');
    write(join(r.sessionsDir, 'notes.txt'), 'x');
    await sleep(300);

    expect(r.refreshSessions).not.toHaveBeenCalled();
  });

  it('then tails the sessions the refresh turned up, the first time it sees them', async () => {
    const r = rig({ real: true });
    copyFileSync(fixturePath, transcriptOf(r));
    await settle();
    await begin(r, { debounceMs: 30 });
    expect(r.store.get(SID)).toBeUndefined();

    r.agents.current = [agent(SID)];
    write(join(r.sessionsDir, '41001.json'), '{"pid":41001}');

    await vi.waitFor(() => expect(r.store.get(SID)?.title).toBe('Plan the orchestrator retry fix'), { timeout: 1500, interval: 5 });
    expect(r.transcripts.map((call) => call.id)).toEqual([SID]);
  });
});

describe('startWatchers: ~/.claude/jobs', () => {
  it('calls refreshJobs when a job state file appears or changes, and when it is removed', async () => {
    const r = rig();
    const state = join(r.jobsDir, 'abc123', 'state.json');
    await begin(r, { debounceMs: 30 });

    await calledAfter(r.refreshJobs, () => write(state, '{"sessionId":"x"}'));   // added
    await quiet(r.refreshJobs);
    await calledAfter(r.refreshJobs, () => appendFileSync(state, ' '));       // changed
    await quiet(r.refreshJobs);
    await calledAfter(r.refreshJobs, () => unlinkSync(state));                // removed
  });

  it('ignores the other files of a job and the files beside the job directories', async () => {
    const r = rig();
    await begin(r, { debounceMs: 30 });

    write(join(r.jobsDir, 'abc123', 'timeline.jsonl'), row(1));
    write(join(r.jobsDir, 'abc123', 'notes.txt'), 'x');
    write(join(r.jobsDir, 'pins.json'), '{}');
    write(join(r.jobsDir, 'state.json'), '{}');                          // beside the job directories, not in one
    write(join(r.jobsDir, 'abc123', 'tmp', 'state.json'), '{}');         // one directory too deep
    await sleep(300);

    expect(r.refreshJobs).not.toHaveBeenCalled();
    expect(r.refreshTranscript).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// <dataDir>/statusline, where hooks/taskmaster_statusline.py writes the status JSON of each session
// ---------------------------------------------------------------------------------------------------------------------

/** Runs the real statusline wrapper once, as Claude Code would on a refresh of the status line, writing into `dir`. */
async function refreshByWrapper(dir: string, status: string): Promise<void> {
  const child = spawn('python3', ['-I', '-S', STATUSLINE_SCRIPT, '--data', dir], { stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(status);
  await once(child, 'close');
}

describe('startWatchers: <dataDir>/statusline', () => {
  it('calls refreshStatusline with the session id of a statusline file that is added, changed or removed', async () => {
    const r = rig();
    const file = join(r.statuslineDir, `${SID}.json`);
    await begin(r, { debounceMs: 30 });

    await calledAfter(r.refreshStatusline, () => write(file, '{}'));   // added
    await quiet(r.refreshStatusline);
    await calledAfter(r.refreshStatusline, () => appendFileSync(file, ' '));   // changed
    await quiet(r.refreshStatusline);
    await calledAfter(r.refreshStatusline, () => unlinkSync(file));   // removed: the store finds the file gone

    expect(new Set(r.statuslines.map((call) => call.id))).toEqual(new Set([SID]));
    expect(errors).not.toHaveBeenCalled();
  });

  it('waits 250 ms after the last of a burst of refreshes of one file, and calls once for the burst', async () => {
    const r = rig();
    const file = join(r.statuslineDir, `${SID}.json`);
    write(file, '{}');
    await settle();
    await begin(r);

    let lastWrite = 0;
    for (let n = 0; n < 5; n += 1) {
      writeFileSync(file, `{"n":${String(n)}}`);
      lastWrite = performance.now();
      await sleep(40);
    }
    await vi.waitFor(() => expect(r.refreshStatusline).toHaveBeenCalled(), { timeout: BURST_LIMIT_MS, interval: 5 });
    await sleep(500);

    expect(r.statuslines.map((call) => call.id)).toEqual([SID]);
    expect((r.statuslines[0]?.at ?? 0) - lastWrite).toBeGreaterThanOrEqual(240);
    expect((r.statuslines[0]?.at ?? 0) - lastWrite).toBeLessThan(BURST_LIMIT_MS);
  });

  it('reports a refresh by the real wrapper, which renames a new file over the last one, as the file of that session', async () => {
    const r = rig();
    const status = JSON.stringify({ session_id: SID, model: { id: 'claude-opus-5-5' }, context_window: { context_window_size: 1_000_000 } });
    await begin(r, { debounceMs: 30 });

    await calledAfter(r.refreshStatusline, () => void refreshByWrapper(r.statuslineDir, status));   // the first: the file is new
    await quiet(r.refreshStatusline);
    await calledAfter(r.refreshStatusline, () => void refreshByWrapper(r.statuslineDir, status));   // the next: renamed over it

    expect(new Set(r.statuslines.map((call) => call.id))).toEqual(new Set([SID]));
  });

  it('ignores the wrapper\'s temporary files, files that are not <session id>.json, and directories below', async () => {
    const r = rig();
    await begin(r, { debounceMs: 30 });

    write(join(r.statuslineDir, `.${SID}.4242.tmp`), '{}');
    write(join(r.statuslineDir, 'notes.txt'), 'x');
    write(join(r.statuslineDir, 'a.b.json'), '{}');
    write(join(r.statuslineDir, 'sub', `${SID}.json`), '{}');   // one directory too deep
    await sleep(300);

    expect(r.refreshStatusline).not.toHaveBeenCalled();
    expect(r.refreshTranscript).not.toHaveBeenCalled();
    expect(r.refreshSessions).not.toHaveBeenCalled();
    expect(r.refreshJobs).not.toHaveBeenCalled();
  });

  it('does not call for a statusline file that was there before the watchers started: the store read it when it was made', async () => {
    const r = rig();
    write(join(r.statuslineDir, `${SID}.json`), '{}');

    await settle();
    await begin(r, { debounceMs: 20 });
    await sleep(200);

    expect(r.refreshStatusline).not.toHaveBeenCalled();
  });

  it('watches the statusline directory from the moment it appears, and reads what is in it then', async () => {
    const r = rig({ dirs: ['sessions', 'projects', 'jobs'] });
    await begin(r, { pollMs: 30, debounceMs: 20 });

    write(join(r.statuslineDir, `${SID}.json`), '{}');   // the directory and its first file appear together
    await vi.waitFor(() => expect(r.refreshStatuslines).toHaveBeenCalled(), { timeout: 3000, interval: 10 });   // what was in it is read once
    await sleep(150);
    r.refreshStatusline.mockClear();

    await calledAfter(r.refreshStatusline, () => appendFileSync(join(r.statuslineDir, `${SID}.json`), ' '));
  });

  it('with the real store: the window of the session is the one its statusline reports, soon after the wrapper writes it', async () => {
    const r = rig({ real: true, agents: [agent(SID)] });
    await r.store.refreshSessions();
    expect(r.store.get(SID)?.tokens.windowSource).toBe('default');
    await begin(r, { debounceMs: 30 });

    await refreshByWrapper(r.statuslineDir, JSON.stringify({ session_id: SID, model: { id: 'claude-opus-5-5' }, context_window: { context_window_size: 1_000_000 } }));

    await vi.waitFor(() => expect(r.store.get(SID)?.tokens).toEqual({ context: 0, windowSize: 1_000_000, windowSource: 'statusline' }), { timeout: 2000, interval: 5 });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// the poll
// ---------------------------------------------------------------------------------------------------------------------

describe('startWatchers: the poll', () => {
  it('calls refreshSessions every 3 seconds by default', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const r = rig();

    await begin(r, { pollMs: undefined });

    expect(setIntervalSpy.mock.calls.some(([, delay]) => delay === 3_000)).toBe(true);
    expect(r.refreshSessions).not.toHaveBeenCalled();   // the first poll is a poll away, not at start
  });

  it('calls refreshSessions again and again while it runs', async () => {
    const r = rig();

    await begin(r, { pollMs: 30 });
    await vi.waitFor(() => expect(r.refreshSessions.mock.calls.length).toBeGreaterThanOrEqual(4), { timeout: 2000, interval: 5 });
  });

  it('never has two polls going at once: a slow refresh holds the next poll back', async () => {
    const r = rig();
    let running = 0;
    let most = 0;
    r.refreshSessions.mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await sleep(90);
      running -= 1;
    });

    await begin(r, { pollMs: 20 });
    await vi.waitFor(() => expect(r.refreshSessions.mock.calls.length).toBeGreaterThanOrEqual(3), { timeout: 3000, interval: 10 });

    expect(most).toBe(1);
  });

  it('tails a session that turns up, once, and not again on the polls after', async () => {
    const r = rig({ real: true });
    copyFileSync(fixturePath, transcriptOf(r));
    await settle();
    await begin(r, { pollMs: 30 });
    expect(r.transcripts).toEqual([]);

    r.agents.current = [agent(SID)];
    await vi.waitFor(() => expect(r.store.get(SID)?.model).toBe('claude-opus-5-5'), { timeout: 2000, interval: 5 });
    await sleep(300);   // about ten more polls

    expect(r.transcripts.map((call) => call.id)).toEqual([SID]);
  });

  it('keeps trying a session whose transcript is not on disk yet, and stops once it is found', async () => {
    const r = rig({ real: true, agents: [agent(SID)] });
    await r.store.refreshSessions();
    await begin(r, { pollMs: 30, debounceMs: 20 });

    await vi.waitFor(() => expect(r.transcripts.length).toBeGreaterThanOrEqual(3), { timeout: 2000, interval: 5 });
    expect(r.store.get(SID)?.transcriptPath).toBeNull();
    copyFileSync(fixturePath, transcriptOf(r));
    await vi.waitFor(() => expect(r.store.get(SID)?.transcriptPath).toBe(transcriptOf(r)), { timeout: 2000, interval: 5 });
    await sleep(250);   // a late event for the new file, and the poll that found it, are done by now
    const settled = r.transcripts.length;
    await sleep(300);

    expect(r.transcripts.length).toBe(settled);
    expect(r.store.get(SID)?.title).toBe('Plan the orchestrator retry fix');
  });

  // Final minor 8: a file system event can be lost (the machine was busy, the watcher was starting), and a transcript that nothing else
  // touches would then stay unread. A session that is working is writing its transcript, so the poll looks at its size.
  describe('a transcript that grew without an event', () => {
    /**
     * A working session whose transcript is under the projects directory but too deep for the watchers (they go three directories down), so
     * that no event ever comes for it: a hook can name any path under it, and the file system may lose an event for any of them.
     */
    async function working(over: { status?: string } = {}): Promise<{ r: Rig; path: string }> {
      const r = rig({ real: true, agents: [agent(SID, { status: over.status ?? 'busy' })] });
      const path = join(r.projectsDir, '-x', 'a', 'b', 'c', 'transcript.jsonl');
      write(path, row(1));
      r.store.applyHook({ event: 'SessionStart', receivedAt: Date.now(), payload: { session_id: SID, cwd: REPO_DIR, transcript_path: path } });
      await r.store.refreshSessions();
      return { r, path };
    }

    it('is read again on the poll for a session that is working, and not again once it has been read', async () => {
      const { r, path } = await working();
      await begin(r, { pollMs: 30 });
      await vi.waitFor(() => expect(r.store.get(SID)?.transcriptBytes).toBe(Buffer.byteLength(row(1))), { timeout: 2000, interval: 5 });
      expect(r.store.get(SID)?.state).toBe('working');
      await sleep(150);
      const reads = r.transcripts.length;

      appendFileSync(path, row(2));   // nobody is told

      await vi.waitFor(() => expect(r.store.get(SID)?.transcriptBytes).toBe(Buffer.byteLength(row(1)) + Buffer.byteLength(row(2))), { timeout: 2000, interval: 5 });
      expect(r.transcripts.length).toBeGreaterThan(reads);
      await sleep(200);   // about six more polls
      const after = r.transcripts.length;
      await sleep(200);

      expect(r.transcripts.length).toBe(after);   // the size is what was read: a stat each poll, and nothing more
    });

    it('is not read again for a session that is not working: the poll looks at the sessions that are writing', async () => {
      const { r, path } = await working({ status: 'idle' });
      await begin(r, { pollMs: 30 });
      await vi.waitFor(() => expect(r.store.get(SID)?.transcriptBytes).toBe(Buffer.byteLength(row(1))), { timeout: 2000, interval: 5 });
      expect(r.store.get(SID)?.state).toBe('idle');
      await sleep(120);
      const reads = r.transcripts.length;

      appendFileSync(path, row(2));
      await sleep(400);

      expect(r.transcripts.length).toBe(reads);
      expect(r.store.get(SID)?.transcriptBytes).toBe(Buffer.byteLength(row(1)));
    });

    it('is read again when the transcript is replaced by a shorter one, which is a size that is not the one that was read', async () => {
      const { r, path } = await working();
      appendFileSync(path, row(2));
      await begin(r, { pollMs: 30 });
      await vi.waitFor(() => expect(r.store.get(SID)?.transcriptBytes).toBe(Buffer.byteLength(row(1)) + Buffer.byteLength(row(2))), { timeout: 2000, interval: 5 });

      writeFileSync(path, row(3));

      await vi.waitFor(() => expect(r.store.get(SID)?.transcriptBytes).toBe(Buffer.byteLength(row(3))), { timeout: 2000, interval: 5 });
    });

    it('does nothing for a transcript that is not there, and goes on polling', async () => {
      const { r, path } = await working();
      await begin(r, { pollMs: 30 });
      await vi.waitFor(() => expect(r.store.get(SID)?.transcriptBytes).toBe(Buffer.byteLength(row(1))), { timeout: 2000, interval: 5 });

      unlinkSync(path);
      const before = r.refreshSessions.mock.calls.length;
      await vi.waitFor(() => expect(r.refreshSessions.mock.calls.length).toBeGreaterThan(before + 2), { timeout: 2000, interval: 5 });

      expect(errors).not.toHaveBeenCalled();
    });
  });

  it('does not stop polling when a refresh fails, and says so once', async () => {
    const r = rig();
    r.refreshSessions.mockRejectedValue(new Error('the agents list is unreadable'));

    await begin(r, { pollMs: 25 });
    await vi.waitFor(() => expect(r.refreshSessions.mock.calls.length).toBeGreaterThanOrEqual(4), { timeout: 2000, interval: 5 });

    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('the agents list is unreadable');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// roots that are not there yet, failures, stopping
// ---------------------------------------------------------------------------------------------------------------------

// chokidar 6 measures `depth` from the nearest directory that exists when it is asked to watch one that does not, so a directory
// that appears later is only watched one level deep and the files in it never report. startWatchers therefore waits for a
// missing directory (on its poll) and starts watching it once it is there.
describe('startWatchers: a directory that does not exist yet', () => {
  it('watches ~/.claude/projects, with its subagent directories, from the moment it appears', async () => {
    const r = rig({ dirs: ['sessions', 'jobs'] });
    await begin(r, { pollMs: 30, debounceMs: 20 });

    write(transcriptOf(r));   // the directory and what is in it appear together
    write(join(r.projectsDir, '-x', SID, 'subagents', 'agent-a1.jsonl'), row(1));
    await sleep(400);         // polls come and go: it is found and watched
    r.refreshTranscript.mockClear();
    r.transcripts.length = 0;

    appendFileSync(transcriptOf(r), row(2));
    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith(SID), { timeout: 3000, interval: 10 });
    r.refreshTranscript.mockClear();
    appendFileSync(join(r.projectsDir, '-x', SID, 'subagents', 'agent-a1.jsonl'), row(2));   // three directories down
    await vi.waitFor(() => expect(r.refreshTranscript).toHaveBeenCalledWith(SID), { timeout: 3000, interval: 10 });
  });

  it('watches ~/.claude/jobs from the moment it appears, and a refresh of the jobs follows the appearance', async () => {
    const r = rig({ dirs: ['sessions', 'projects'] });
    await begin(r, { pollMs: 30, debounceMs: 20 });

    write(join(r.jobsDir, 'abc123', 'state.json'), '{"sessionId":"x"}');
    await vi.waitFor(() => expect(r.refreshJobs).toHaveBeenCalled(), { timeout: 3000, interval: 10 });   // what was in it is read once
    await sleep(150);
    r.refreshJobs.mockClear();

    await calledAfter(r.refreshJobs, () => appendFileSync(join(r.jobsDir, 'abc123', 'state.json'), ' '));
  });

  it('watches ~/.claude/sessions from the moment it appears, and a refresh of the sessions follows the appearance', async () => {
    const r = rig({ dirs: ['projects', 'jobs'] });
    await begin(r, { pollMs: 400, debounceMs: 20 });

    write(join(r.sessionsDir, '41001.json'), '{"pid":41001}');
    await vi.waitFor(() => expect(r.refreshSessions.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 4000, interval: 5 });   // two polls: it is found and watched
    const afterPoll = r.refreshSessions.mock.calls.length;
    await vi.waitFor(() => expect(r.refreshSessions.mock.calls.length).toBeGreaterThan(afterPoll), { timeout: 2000, interval: 2 });   // a poll has just run

    appendFileSync(join(r.sessionsDir, '41001.json'), ' ');
    // the next poll is 400 ms away: a call before it can only come from the watcher
    await vi.waitFor(() => expect(r.refreshSessions.mock.calls.length).toBeGreaterThan(afterPoll + 1), { timeout: 250, interval: 5 });
  });
});

describe('startWatchers: failures', () => {
  it('goes on watching when a refresh throws, and logs the failure once', async () => {
    const r = rig();
    r.refreshTranscript.mockImplementation((id) => {
      r.transcripts.push({ id, at: performance.now() });
      throw new Error('boom');
    });
    await begin(r, { debounceMs: 20 });

    write(transcriptOf(r, SID));
    await vi.waitFor(() => expect(r.transcripts.some((call) => call.id === SID)).toBe(true), { timeout: 1500, interval: 5 });
    write(transcriptOf(r, OTHER));
    await vi.waitFor(() => expect(r.transcripts.some((call) => call.id === OTHER)).toBe(true), { timeout: 1500, interval: 5 });

    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain('boom');
  });
});

describe('the function startWatchers returns', () => {
  it('closes the watchers: nothing is called for a file written after it', async () => {
    const r = rig();
    const stop = await begin(r, { debounceMs: 20 });

    await stop();
    write(transcriptOf(r));
    write(join(r.sessionsDir, '41001.json'), '{}');
    write(join(r.jobsDir, 'abc', 'state.json'), '{}');
    write(join(r.statuslineDir, `${SID}.json`), '{}');
    await sleep(300);

    expect(r.refreshTranscript).not.toHaveBeenCalled();
    expect(r.refreshSessions).not.toHaveBeenCalled();
    expect(r.refreshJobs).not.toHaveBeenCalled();
    expect(r.refreshStatusline).not.toHaveBeenCalled();
  });

  it('clears the poll', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const r = rig();
    const stop = await begin(r, { pollMs: 23 });
    await vi.waitFor(() => expect(r.refreshSessions).toHaveBeenCalled(), { timeout: 1000, interval: 5 });
    const timers = setIntervalSpy.mock.calls.flatMap(([, delay], index) => (delay === 23 ? [setIntervalSpy.mock.results[index].value as unknown] : []));
    expect(timers).toHaveLength(1);

    await stop();
    await sleep(60);   // a poll that was already running ends
    const calls = r.refreshSessions.mock.calls.length;
    await sleep(200);

    expect(clearIntervalSpy).toHaveBeenCalledWith(timers[0]);
    expect(r.refreshSessions.mock.calls.length).toBe(calls);
  });

  it('drops the debounces that are waiting: a file written just before it is not called for', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const r = rig();
    const stop = await begin(r);   // the default 250 ms debounce
    write(transcriptOf(r));
    await vi.waitFor(() => expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 250)).toBe(true), { timeout: 1000, interval: 2 });   // the event has arrived
    const debounce = setTimeoutSpy.mock.results[setTimeoutSpy.mock.calls.findLastIndex(([, delay]) => delay === 250)].value as unknown;

    await stop();
    await sleep(450);

    expect(clearTimeoutSpy).toHaveBeenCalledWith(debounce);
    expect(r.refreshTranscript).not.toHaveBeenCalled();
  });

  it('can be called twice, and when called at once', async () => {
    const r = rig();
    const stop = await begin(r);

    await expect(Promise.all([stop(), stop()])).resolves.toBeDefined();
    await expect(stop()).resolves.toBeUndefined();
  });

  it('has a ready that waits for the operating system to start delivering events: 100 ms at least', async () => {
    const r = rig();
    const startedAt = performance.now();

    const stop = startWatchers(r.store, r.config, { pollMs: 60_000 });
    stops.push(stop);
    await stop.ready;

    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(95);
  });

  it('has a ready that settles even when none of the directories exist', async () => {
    const r = rig({ dirs: [] });

    const stop = startWatchers(r.store, r.config, { pollMs: 60_000 });
    stops.push(stop);

    await expect(Promise.race([stop.ready, sleep(2000).then(() => 'timed out')])).resolves.toBeUndefined();
  });

  it('is a function that returns a promise, and also fits the plain () => void it was specified as', async () => {
    const r = rig();
    const plain: () => void = startWatchers(r.store, r.config, { pollMs: 60_000 });
    stops.push(plain as StopWatchers);

    expect(typeof plain).toBe('function');
    await (plain as StopWatchers).ready;
  });
});

// <glossaryDir> (with proposals/) and <kbDir>: the stores reload
// ---------------------------------------------------------------------------------------------------------------------

describe('startWatchers: the glossary and kb directories', () => {
  function stores(r: Rig) {
    mkdirSync(join(r.config.glossaryDir, 'proposals'), { recursive: true });
    mkdirSync(r.config.kbDir, { recursive: true });
    return { glossary: { reload: vi.fn() }, kb: { reload: vi.fn() } };
  }

  it('reloads the glossary for an entry or a proposal file, and the kb for a note, within 500 ms', async () => {
    const r = rig();
    const s = stores(r);
    await begin(r, { glossary: s.glossary, kb: s.kb });

    const started = performance.now();
    await calledAfter(s.glossary.reload as unknown as MockInstance, () => write(join(r.config.glossaryDir, 'zip.json'), '{}'), 500);
    expect(performance.now() - started).toBeLessThan(500);
    await quiet(s.glossary.reload as unknown as MockInstance);
    await calledAfter(s.glossary.reload as unknown as MockInstance, () => write(join(r.config.glossaryDir, 'proposals', 'zip-01.json'), '{}'), 500);
    await calledAfter(s.kb.reload as unknown as MockInstance, () => write(join(r.config.kbDir, '01ABC.json'), '{}'), 500);
    expect(s.glossary.reload.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('ignores index.json, temporary files and dotfiles in the kb, and temporary files in the glossary', async () => {
    const r = rig();
    const s = stores(r);
    await begin(r, { glossary: s.glossary, kb: s.kb, debounceMs: 30 });

    write(join(r.config.kbDir, 'index.json'), '{}');
    write(join(r.config.kbDir, '01ABC.json.tmp'), '{}');
    write(join(r.config.kbDir, '.hidden.json'), '{}');
    write(join(r.config.glossaryDir, 'zip.json.tmp'), '{}');
    write(join(r.config.glossaryDir, 'proposals', 'zip-01.json.tmp'), '{}');
    await sleep(400);

    expect(s.kb.reload).not.toHaveBeenCalled();
    expect(s.glossary.reload).not.toHaveBeenCalled();
  });

  it('does not watch a directory that has no store', async () => {
    const r = rig();
    const s = stores(r);
    await begin(r, { kb: s.kb, debounceMs: 30 });

    write(join(r.config.glossaryDir, 'zip.json'), '{}');
    await sleep(300);

    expect(s.glossary.reload).not.toHaveBeenCalled();
  });
});
