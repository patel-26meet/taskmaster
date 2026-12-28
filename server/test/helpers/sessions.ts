import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NOTIFICATION_DEFAULTS, type HookEnvelope, type SessionSummary } from '@taskmaster/shared';
import { afterEach, vi } from 'vitest';
import type { Config } from '../../src/config';
import type { AgentsEntry } from '../../src/sources/agents';
import type { PromptEvent, SpawnEvent } from '../../src/store/sessions';
import { SessionStore } from '../../src/store/sessions';
import { agentsEntry } from './agents';
import { useTempDirs } from './temp';

// What the tests of the session store share (store/sessions.test.ts, sessions-ask.test.ts, sessions-requests.test.ts, sessions-requests-poll.test.ts, sessions-subagents.test.ts).
// Importing this file in a test file registers its hooks for that file: after each test the mocks are restored, real timers are back, the stores that
// tests made are closed and the temp directories are removed. Every store runs over a temp claudeHome and a temp dataDir (never the real ~/.claude,
// never the repo's data/), with the clock, the pid check and the agents list injected.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const T0 = Date.UTC(2026, 9, 22, 9, 0, 0);

export const WORKSPACE = '/Users/meet/workspace';
export const REPO_DIR = `${WORKSPACE}/Backend/storefront-server`;
export const SID = '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44';

const stores: SessionStore[] = [];

export const tempDir = useTempDirs('taskmaster-store-');

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const store of stores.splice(0)) store.close();
});

export const agent = (sessionId: string, over: Partial<AgentsEntry> = {}): AgentsEntry => agentsEntry(sessionId, { cwd: REPO_DIR, pid: 41001, startedAt: T0 - HOUR, ...over });

export interface Harness {
  store: SessionStore;
  claudeHome: string;
  dataDir: string;
  savedDir: string;                       // <dataDir>/sessions, where summaries are persisted
  agents: AgentsEntry[];                  // what `listAgents` returns; tests change it between refreshes
  alive: Set<number>;                     // pids `isPidAlive` reports as alive
  clock: { now: number };
  listAgents: ReturnType<typeof vi.fn<() => Promise<AgentsEntry[]>>>;
}

export interface HarnessOptions {
  agents?: AgentsEntry[];
  alive?: number[];
  config?: Partial<Config>;
  dirs?: { claudeHome: string; dataDir: string };   // reuse the directories of an earlier store: a "restart"
  now?: number;
}

export function harness(options: HarnessOptions = {}): Harness {
  const claudeHome = options.dirs?.claudeHome ?? tempDir();
  const dataDir = options.dirs?.dataDir ?? tempDir();
  const agents = options.agents ?? [];
  const alive = new Set(options.alive ?? agents.flatMap((entry) => (entry.pid === null ? [] : [entry.pid])));
  const clock = { now: options.now ?? T0 };
  // Frozen copies: a store that tried to write onto an entry of the agents list would throw.
  const listAgents = vi.fn<() => Promise<AgentsEntry[]>>(async () => agents.map((entry) => Object.freeze({ ...entry })));
  const config: Config = {
    workspaceRoot: WORKSPACE,
    port: 4242,
    staleAfterDays: 7,
    staleSkipsWeekends: false,
    retainEndedHours: 24,
    includeOutsideWorkspace: false,
    contextWindow: { default: 200_000, 'claude-opus-5-5': 1_000_000, 'claude-sonnet-5-5': 1_000_000 },
    claudeHome,
    dataDir,
    glossaryDir: join(dataDir, 'glossary'),
    kbDir: join(dataDir, 'kb'), repoGroupsDir: join(dataDir, 'repo-groups'), repoBasesFile: join(dataDir, 'repo-bases.json'),
    boardUrl: 'http://localhost:5173', decisions: { holdHours: 8 }, autopilot: { holdBeforePush: false }, finishedMinMinutes: 2,
    glossarySelect: { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 },
    dispatch: { settleMs: 5000, turnProofTimeoutMs: 120_000, permissionMode: 'acceptEdits', useWorktree: true },
    router: { cursorBin: 'cursor-agent', cursorModel: null, earlyFailureSeconds: 120 },
    learn: { enabled: true, hour: 6, model: 'claude-sonnet-5-5', maxOpenProposals: 3, batchSize: 40 },
    notifications: NOTIFICATION_DEFAULTS,
    ...options.config,
  };
  const store = new SessionStore({ config, isPidAlive: (pid) => alive.has(pid), now: () => clock.now, listAgents });
  stores.push(store);
  return { store, claudeHome, dataDir, savedDir: join(dataDir, 'sessions'), agents, alive, clock, listAgents };
}

export interface EventLog {
  session: SessionSummary[];
  removed: string[];
  spawn: SpawnEvent[];
  prompt: PromptEvent[];
}

export function record(store: SessionStore): EventLog {
  const log: EventLog = { session: [], removed: [], spawn: [], prompt: [] };
  store.on('session', (summary) => log.session.push(summary));
  store.on('removed', (sessionId) => log.removed.push(sessionId));
  store.on('spawn', (event) => log.spawn.push(event));
  store.on('prompt', (event) => log.prompt.push(event));
  return log;
}

/** <claudeHome>/projects/-x/<sessionId>.jsonl, the place findTranscript looks. */
export function transcriptPathFor(claudeHome: string, sessionId: string): string {
  const path = join(claudeHome, 'projects', '-x', `${sessionId}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

// Transcript rows. Only the fields the store's sources read are set.
export const iso = (ms: number): string => new Date(ms).toISOString();
export const jsonl = (...rows: unknown[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join('');

export const promptRow = (text: string, at: number, uuid = `u-${text}-${String(at)}`): object => ({
  type: 'user',
  uuid,
  timestamp: iso(at),
  message: { role: 'user', content: text },
  origin: { kind: 'human' },
});

/** An assistant row that ends in text. */
export const textRow = (words: string, at: number): object => ({
  type: 'assistant',
  uuid: `a-${String(at)}`,
  timestamp: iso(at),
  message: { id: `msg_${String(at)}`, model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'text', text: words }], usage: { input_tokens: 5 } },
  effort: 'high',
});

/** An assistant row with a Bash call, after the text `words` when there is some. The call lists files unless `input` says another. */
export const bashRow = (toolUseId: string, at: number, words?: string, input: Record<string, unknown> = { command: 'ls', description: 'List files' }): object => ({
  type: 'assistant',
  uuid: `b-${toolUseId}`,
  timestamp: iso(at),
  message: {
    id: `msg_${toolUseId}`,
    model: 'claude-opus-5-5',
    role: 'assistant',
    content: [...(words === undefined ? [] : [{ type: 'text', text: words }]), { type: 'tool_use', id: toolUseId, name: 'Bash', input }],
    usage: { input_tokens: 5 },
  },
  effort: 'high',
});

/** An assistant row with an Agent call, a subagent being launched: a `researcher` asked to "Survey" unless `input` says another. */
export const agentCallRow = (toolUseId: string, at: number, uuid: string, input: Record<string, unknown> = {}): object => ({
  type: 'assistant',
  uuid,
  timestamp: iso(at),
  message: {
    id: `msg_${toolUseId}`,
    model: 'claude-opus-5-5',
    role: 'assistant',
    content: [
      { type: 'tool_use', id: toolUseId, name: 'Agent', input: { subagent_type: 'researcher', description: 'Survey', prompt: 'Look around', ...input } },
    ],
    usage: { input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 100 },
  },
  effort: 'high',
});

/** The user row that answers a call. `toolUseResult` is what Claude Code writes beside the text of the result: for an Agent call, the id of the agent and its status. */
export const agentResultRow = (toolUseId: string, at: number, toolUseResult: Record<string, unknown>): object => ({
  type: 'user',
  uuid: `r-${toolUseId}`,
  timestamp: iso(at),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
  toolUseResult,
});

/** An assistant row with an AskUserQuestion call, the question that waits for its answer. */
export const askUserRow = (toolUseId: string, at: number): object => ({
  type: 'assistant',
  uuid: `q-${toolUseId}`,
  timestamp: iso(at),
  message: {
    id: `msg_${toolUseId}`,
    model: 'claude-opus-5-5',
    role: 'assistant',
    content: [{ type: 'tool_use', id: toolUseId, name: 'AskUserQuestion', input: { questions: [{ header: 'Ship order' }] } }],
    usage: { input_tokens: 5 },
  },
  effort: 'high',
});

export function hook(event: string, payload: Record<string, unknown> = {}, receivedAt = T0): HookEnvelope {
  return { event, receivedAt, payload: { session_id: SID, cwd: REPO_DIR, hook_event_name: event, ...payload } };
}
