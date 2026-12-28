import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { LedgerRow, SessionSummary } from '@taskmaster/shared';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { registerAutopilotRoutes } from './api/autopilot';
import { registerAwayRoutes } from './api/away';
import { registerDecisionRoutes } from './api/decisions';
import { registerDispatchRoutes } from './api/dispatch';
import { registerSessionReplyRoute } from './api/session-reply';
import { registerEventRoutes } from './api/events';
import { registerGlossaryRoutes } from './api/glossary';
import type { Judge } from './glossary/jev';
import { jevJudge, readTypesafeKey } from './glossary/jev';
import { GlossarySelector } from './glossary/select';
import { registerInboxRoutes } from './api/inbox';
import { OWN_EVENTS, registerHookRoutes } from './api/hooks';
import { registerKbRoutes } from './api/kb';
import { registerLearnRoutes } from './api/learn';
import { Learner } from './learn/learner';
import { claudeModel, runDir, type LearnModel } from './learn/model';
import { LessonStore } from './learn/store';
import { KbScorecard } from './kb/scorecard';
import { registerLedgerRoutes } from './api/ledger';
import { registerMemoryRoutes } from './api/memory';
import { registerTicketRoutes } from './api/tickets';
import { ticketEvents, ticketLinks, ticketOfSession } from './tickets/links';
import { TicketStore } from './tickets/store';
import { branchAt } from './sources/turn';
import { findTranscript } from './sources/transcript';
import type { focusSession } from './focus';
import { registerSessionRoutes } from './api/sessions';
import { readTranscriptPage } from './render';
import { Autopilot } from './autopilot/engine';
import { AutopilotStore } from './autopilot/store';
import { Bus } from './bus';
import type { Config } from './config';
import { loadConfig, resolveConfigPath } from './config';
import { Notifier } from './notify';
import { attachTriggers } from './notify/triggers';
import type { AgentsEntry } from './sources/agents';
import { runAgentsJsonStrict } from './sources/agents';
import { isPidAlive } from './sources/registry';
import { KnownRows, digestOf } from './store/known';
import type { NewLedgerRow } from './store/ledger';
import { ClaudeRunner } from './dispatch/claude';
import { CursorRunner } from './dispatch/cursor';
import { Dispatcher } from './dispatch/dispatcher';
import { RepoBases } from './dispatch/bases';
import { isAlive, realExec, realSpawn } from './dispatch/exec';
import { RepoGroupStore } from './dispatch/groups';
import { listRepos } from './dispatch/repos';
import { RepoSuggester } from './dispatch/suggester';
import { DispatchStore } from './dispatch/store';
import { registerTerminalRoutes } from './api/terminals';
import { registerFileRoutes } from './api/files';
import { ClosedTerminals } from './term/closed';
import { TerminalHub } from './term/hub';
import { realSpawnPty } from './term/pty';
import { AwayStore } from './store/away';
import { DecisionStore } from './store/decisions';
import { GlossaryStore } from './store/glossary';
import { Inbox } from './store/inbox';
import { KbStore } from './store/kb';
import { Ledger, promptPayload, toActivity, truncateLarge, usableTime } from './store/ledger';
import { SessionStore } from './store/sessions';
import type { StopWatchers } from './watch';
import { startWatchers } from './watch';

// The server: everything the earlier tasks built, started in order, and the handles to stop it again. `taskmaster serve` and
// `npm run dev -w server` (src/index.ts) both run it; the tests start it over temp directories with `startServer`.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOST = '127.0.0.1';
const BODY_LIMIT = 64 * 1024 * 1024;   // the hook route takes what a tool produced, which can be megabytes; the ledger keeps 32 KB of a field
// Every open browser tab holds an event stream, and every stream puts a listener on the store and one on the bus.
const MAX_LISTENERS = 100;

/** The config file the server reads when it is not told another: taskmaster.config.json (else workbus.config.json) in the repository root, wherever the process runs. */
export function defaultConfigPath(): string {
  return resolveConfigPath(REPO_ROOT);
}

// Who may talk to the server --------------------------------------------------------------------------------------------------

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Whether a Host header names this machine's loopback: localhost, 127.0.0.1 or ::1 (an IPv6 literal goes in brackets, as `[::1]:4242`),
 * with or without a port, in any case. Nothing else is: not another name, not another address for loopback (0177.0.0.1,
 * 2130706433, [0:0:0:0:0:0:0:1]), not a name or an IPv4 address in brackets ([localhost]:4242), not a name that merely begins or ends
 * like these (127.0.0.1.evil.example), not a missing or empty header. The server listens on 127.0.0.1 only, but a web page can make a
 * browser reach it under any name that resolves there (DNS rebinding), and what the page reads then is read as the page's own origin:
 * a request that does not say "this machine" is not for this server.
 */
export function isLoopbackHost(header: unknown): boolean {
  if (typeof header !== 'string') return false;
  const value = header.trim().toLowerCase();
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(value);   // [::1] or [::1]:4242
  if (bracketed !== null) return bracketed[1] === '::1';   // only an IPv6 literal is bracketed, and the only one of the list is ::1
  // A name with at most one colon and, if there is one, a port of digits after it; anything else is compared as it is (a bare ::1).
  const name = /^[^:]*(?::\d+)?$/.test(value) ? value.replace(/:\d+$/, '') : value;
  return LOOPBACK_HOSTS.has(name);
}

const LOOPBACK_ORIGIN = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

/**
 * Whether an Origin header is the origin of a page served from this machine: http or https, then localhost, 127.0.0.1 or [::1], and a
 * port or none, and nothing after that (a browser sends an origin as scheme, host and port, never a path or a user name). Not `null`
 * (what a sandboxed frame or a file sends), not another name for loopback, not another site. A browser sends `Origin` on a request that
 * a page makes to another origin, a form that posts to this server included, and the page of the board sends its own; the relay hook,
 * curl and the CLI send none, which is not asked about (the Host check, above, and the loopback address are what keep those honest).
 */
export function isLoopbackOrigin(header: unknown): boolean {
  return typeof header === 'string' && LOOPBACK_ORIGIN.test(header.trim());
}

// The Claude Code version ---------------------------------------------------------------------------------------------------

// The shape of `promisify(execFile)` that captureCliVersion relies on, narrowed so that tests can inject a plain function.
type ExecFile = (file: string, args: string[], options: { timeout: number; encoding: 'utf8'; killSignal: 'SIGKILL' }) => Promise<{ stdout: string }>;

const execFileAsync: ExecFile = promisify(execFile);

/**
 * The version of the `claude` on the PATH, from `claude --version` ("2.1.308 (Claude Code)" -> "2.1.308"), read once at boot and
 * recorded on every ledger row, so that a change in the transcript or hook format can be tied to a Claude Code release. null when it
 * cannot be read: the command is missing, fails, takes over 5 seconds, or prints nothing.
 */
export async function captureCliVersion(exec: ExecFile = execFileAsync): Promise<string | null> {
  try {
    const { stdout } = await exec('claude', ['--version'], { timeout: 5_000, encoding: 'utf8', killSignal: 'SIGKILL' });
    return typeof stdout === 'string' ? (stdout.trim().split(/\s+/)[0] || null) : null;
  } catch {
    return null;
  }
}

// The ledger rows of the spawns and prompts the store announces --------------------------------------------------------------

/** A ledger row on its way to the ledger: with its time, and what to do when it could not be written. */
interface Pending {
  step: string;
  row: NewLedgerRow & { at: number };
  release: () => void;
}

/**
 * Writes a `spawn` row for every Agent call and a `prompt` row for every prompt the store announces, the first time it announces it.
 * A transcript that is read from the top again (after a restart or a compaction), or the copy of one that a forked session starts with,
 * announces them again: `known` has what the ledger has, and what was taken for writing, by keys that say nothing of the session. A row
 * carries the time of its event: a prompt its timestamp, a spawn the time of the Agent call (ruling R28); an event that has none is dated
 * by the moment it is found. Each row written is also put on the bus as an activity line, when it has one. A failure to write is logged
 * to stderr once and never reaches the store.
 * The history the boot reads comes from many sessions, one after the other, so it is not in the order of its times: until `flush()`
 * the rows wait, and `flush()` writes them in ascending order of time, so that every day file of the ledger gets them in time order.
 * After it, rows are written as they are found.
 */
function recordHistory(store: SessionStore, ledger: Ledger, bus: Bus, cliVersion: string | null, known: KnownRows): { flush(): void } {
  const failed = new Set<string>();
  let waiting: Pending[] | null = [];
  const repoOf = (sessionId: string): string | null => {
    const repo = store.get(sessionId)?.repo;
    return repo === undefined || repo === '' ? null : repo;
  };
  const write = ({ step, row, release }: Pending): void => {
    try {
      const written = ledger.append(row);
      const activity = toActivity(written);
      if (activity !== null) bus.emit('activity', activity);
    } catch (error) {
      release();   // a row that could not be written is found again the next time its transcript is read
      if (failed.has(step)) return;
      failed.add(step);
      console.error(`taskmaster: ${step} failed: ${error instanceof Error ? error.message : String(error)} (further failures of this step are not logged)`);
    }
  };
  const append = (step: string, row: NewLedgerRow, release: () => void): void => {
    const pending: Pending = { step, row: { ...row, at: usableTime(row.at) ?? Date.now() }, release };
    if (waiting === null) write(pending);
    else waiting.push(pending);
  };

  // A row is stamped with the Claude Code that wrote the transcript row it was found in, else the one the session runs under (its registry
  // file), else the one the server read at boot (ruling R47).
  const versionOf = (sessionId: string, rowVersion: string | null): string | null => rowVersion ?? store.cliVersionOf(sessionId) ?? cliVersion;

  store.on('spawn', ({ sessionId, subagent, prompt, version }) => {
    if (!known.claimSpawn(subagent.toolUseId, subagent.startedAt)) return;
    append(
      'writing a spawn row to the ledger',
      {
        event: 'spawn',
        at: subagent.startedAt,   // the time of the Agent call; 0 when its row had no timestamp, and then the time it is found
        sessionId,
        repo: repoOf(sessionId),
        agentId: subagent.agentId,
        agentType: subagent.type,
        cliVersion: versionOf(sessionId, version),
        payload: truncateLarge({
          toolUseId: subagent.toolUseId,
          type: subagent.type,
          description: subagent.description,
          prompt,
          model: subagent.model,
          status: subagent.status,
          startedAt: subagent.startedAt,
          finishedAt: subagent.finishedAt,
        }),
      },
      () => known.releaseSpawn(subagent.toolUseId),
    );
  });

  store.on('prompt', ({ sessionId, text, at, version }) => {
    const digest = digestOf(text);
    if (digest !== null && !known.claimPrompt(at, digest)) return;
    append(
      'writing a prompt row to the ledger',
      { event: 'prompt', at, sessionId, repo: repoOf(sessionId), agentId: null, agentType: null, cliVersion: versionOf(sessionId, version), payload: promptPayload(text, at) },
      () => {
        if (digest !== null) known.releasePrompt(at, digest);
      },
    );
  });

  return {
    flush() {
      const rows = waiting ?? [];
      waiting = null;
      // toSorted is stable: rows of the same time stay in the order they were found
      for (const pending of rows.toSorted((a, b) => a.row.at - b.row.at)) write(pending);
    },
  };
}

/** The rows the selector restores its state from: the last days of its own events, and the last minutes of hook rows (the Agent briefs). */
function selectorRows(ledger: Ledger): LedgerRow[] {
  const now = Date.now();
  const own = ['glossary.injected', 'glossary.selected', 'glossary.missed'].flatMap((event) => ledger.query({ event, since: now - 3 * 86_400_000, limit: 5000 }));
  return [...own, ...ledger.query({ event: 'hook.PreToolUse', since: now - 5 * 60_000, limit: 500 })];
}

/** The sessions in the order they started, the oldest first; those whose start is not known after the others. */
function oldestFirst(sessions: SessionSummary[]): SessionSummary[] {
  const started = (session: SessionSummary): number => (session.startedAt > 0 ? session.startedAt : Number.POSITIVE_INFINITY);
  return sessions.toSorted((a, b) => {
    const [first, second] = [started(a), started(b)];
    return first === second ? a.sessionId.localeCompare(b.sessionId) : first < second ? -1 : 1;
  });
}

/** When the session started, or undefined for no session or one whose start is not known. */
function startOf(session: SessionSummary | undefined): number | undefined {
  return session !== undefined && session.startedAt > 0 ? session.startedAt : undefined;
}

// The boot ------------------------------------------------------------------------------------------------------------------

/**
 * Rejects with the error of the port (EADDRINUSE, say) when nothing can listen on it: it is bound, and let go of at once. The boot does
 * this before anything else, so that a second instance is told that the first one has the port before it has read the sessions, rewritten
 * the summaries in data/sessions or appended what its backfill found to the ledger, which belong to the first. The port is free again
 * for the server a moment later (a port that is taken in between is the error of `listen`, as before).
 */
async function probePort(host: string, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen({ host, port, exclusive: true }, () => {
      probe.close((error) => (error === undefined ? resolve() : reject(error)));
    });
  });
}

export interface BootOverrides {
  /** The agents list (default: `claude agents --json --all`, which rejects when it fails, so that a failed poll is not "no sessions"). */
  listAgents?: () => Promise<AgentsEntry[]>;
  /** The Claude Code version for the ledger rows (default: captureCliVersion). */
  readCliVersion?: () => Promise<string | null>;
  /** Shows a notification (default: `osascript`); the tests pass one that shows nothing. */
  runNotification?: (script: string) => Promise<void>;
  focusSession?: typeof focusSession;
  /** The Jev judge (default: from the TypeSafe key; null for none). Tests pass one so that no key is read. */
  judge?: Judge | null;
  /** The model behind the learner (default: the headless `claude -p` call; a refusal under vitest). Tests pass a fake and run the pass themselves. */
  learnModel?: LearnModel;
}

export interface RunningServer {
  app: FastifyInstance;
  store: SessionStore;
  ledger: Ledger;
  glossary: GlossaryStore;
  selector: GlossarySelector;
  kb: KbStore;
  learner: Learner;
  decisions: DecisionStore;
  away: AwayStore;
  dispatches: DispatchStore;
  dispatcher: Dispatcher;
  hub: TerminalHub;
  inbox: Inbox;
  bus: Bus;
  config: Config;
  cliVersion: string | null;
  /** http://127.0.0.1:<port>, the port that was bound (config.port, or the one the system chose for 0). */
  url: string;
  /** Stops the watchers, closes the store (what it has not written yet is written), then the server and its open streams. Safe to call twice. */
  stop(): Promise<void>;
}

/**
 * Starts the server over the config file at `configPath` (the repository's config file by default) and resolves once it is
 * listening on 127.0.0.1:<config.port>. The order is the one the data needs:
 *   config -> the port tried (a taken one stops the boot here, with nothing touched) -> the data directories -> the ledger and the bus
 *   -> the version of `claude` -> the store, with the ledger writers
 *   listening for spawns and prompts -> the sessions and the jobs read -> the rows already in the ledger loaded, from the day before the
 *   oldest session started (so that history is not written twice) -> the transcript of every session read, the oldest session first,
 *   which announces every old prompt and Agent call
 *   -> the watchers (and the transcripts and the statusline files read once more when they are watching, for what was written
 *   meanwhile) -> the history written to the ledger in the order of its times -> the notification triggers -> the routes, behind a check of the Host header
 *   (loopback names only), and listen.
 * Nothing is served until the sessions and the transcripts have been read. If it cannot get as far as listening, what it started is
 * stopped again and the error is thrown. It installs no signal handlers: `runServer` does that.
 */
export async function startServer(configPath: string = defaultConfigPath(), overrides: BootOverrides = {}): Promise<RunningServer> {
  const config = loadConfig(configPath);
  await probePort(HOST, config.port);   // before any directory is made, any session read, any ledger row written: see probePort
  mkdirSync(join(config.dataDir, 'ledger'), { recursive: true });
  mkdirSync(join(config.dataDir, 'sessions'), { recursive: true });
  mkdirSync(join(config.dataDir, 'statusline'), { recursive: true });   // where hooks/taskmaster_statusline.py writes
  mkdirSync(join(config.glossaryDir, 'proposals'), { recursive: true });
  mkdirSync(config.kbDir, { recursive: true });
  mkdirSync(runDir(join(config.dataDir, 'learn')), { recursive: true });   // before the session store: it ignores sessions that run there
  const ledger = new Ledger(join(config.dataDir, 'ledger'));
  const bus = new Bus();
  bus.setMaxListeners(MAX_LISTENERS);
  // Rows the stores write reach the feed here; the hook route and the history writer announce their own rows.
  const scorecard = new KbScorecard(ledger);
  ledger.onAppend = (row) => {
    scorecard.observe(row);
    if (row.event.startsWith('hook.') || OWN_EVENTS.has(row.event) || row.event === 'spawn' || row.event === 'prompt') return;
    const activity = toActivity(row);
    if (activity !== null) bus.emit('activity', activity);
  };
  const glossary = new GlossaryStore({ dir: config.glossaryDir, ledger, workspaceRoot: config.workspaceRoot });
  const kb = new KbStore({ dir: config.kbDir, ledger, glossary });
  glossary.setMaxListeners(MAX_LISTENERS);
  kb.setMaxListeners(MAX_LISTENERS);
  glossary.load();   // before the kb: it settles a pending promotion against the glossary that is loaded
  kb.load();
  const cliVersion = await (overrides.readCliVersion ?? captureCliVersion)();

  const store = new SessionStore({
    config,
    isPidAlive,
    now: Date.now,
    listAgents: overrides.listAgents ?? (() => runAgentsJsonStrict()),
  });
  store.setMaxListeners(MAX_LISTENERS);
  const dispatches = new DispatchStore({ dir: join(config.dataDir, 'dispatch'), ledger });
  dispatches.setMaxListeners(MAX_LISTENERS);
  dispatches.on('changed', (all) => bus.emit('dispatch', all));
  const decisions = new DecisionStore({
    ledger, bus, sessions: store, routesFile: join(config.dataDir, 'inbox', 'routes.json'),
    holdSeconds: config.decisions.holdHours * 3600, heldFile: join(config.dataDir, 'inbox', 'held.json'),
  });
  decisions.setMaxListeners(MAX_LISTENERS);
  const away = new AwayStore({ file: join(config.dataDir, 'inbox', 'away.json'), ledger });
  away.setMaxListeners(MAX_LISTENERS);
  const autopilotStore = new AutopilotStore({ dir: join(config.dataDir, 'autopilot') });
  autopilotStore.setMaxListeners(MAX_LISTENERS);
  let autopilot: Autopilot | null = null;
  const inbox = new Inbox({
    sessions: store, decisions, glossary, seenFile: join(config.dataDir, 'inbox', 'seen.json'), bus, ledger,
    dispatchOf: (id) => dispatches.bySession(id)?.id ?? null, sessionOfDispatch: (id) => dispatches.get(id)?.runs.at(-1)?.sessionId ?? null,
    autopilot: { cards: () => autopilot?.cards() ?? [], on: (event, fn) => autopilotStore.on(event, fn) },
  });
  const tickets = new TicketStore(realExec);
  const key = overrides.judge === undefined ? readTypesafeKey(process.env, homedir()) : null;
  const judge = overrides.judge !== undefined ? overrides.judge : key === null ? null : jevJudge(key, config.glossarySelect.model);
  const selector = new GlossarySelector({ glossary, judge, ledger, config: config.glossarySelect, workspaceRoot: config.workspaceRoot, scopesOf: (id, cwd) => dispatches.extraReposOf(id, cwd) });
  const lessons = new LessonStore({ dir: join(config.dataDir, 'learn') });
  lessons.setMaxListeners(MAX_LISTENERS);
  lessons.load();
  const learnModel = overrides.learnModel ?? (process.env.VITEST === undefined
    ? claudeModel({ exec: realExec, dir: join(config.dataDir, 'learn'), model: config.learn.model })
    : { ask: () => Promise.reject(new Error('no learner model in tests')) });
  const learner = new Learner({ ledger, glossary, store: lessons, model: learnModel, claudeHome: config.claudeHome, config: config.learn, workspaceRoot: config.workspaceRoot, lockDir: join(config.dataDir, 'learn') });
  learner.setMaxListeners(MAX_LISTENERS);
  const known = new KnownRows(ledger);
  const history = recordHistory(store, ledger, bus, cliVersion, known);

  let watchers: StopWatchers | null = null;
  let detachTriggers: (() => void) | null = null;
  let detachDispatcher: (() => Promise<void>) | null = null;
  let app: FastifyInstance | null = null;
  let terminals: TerminalHub | null = null;
  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      decisions.close();
      detachTriggers?.();
      learner.stop();
      await detachDispatcher?.();
      await watchers?.();
      store.close();
      terminals?.closeAll();
      await app?.close();
    })());

  // A transcript that cannot be read must not stop the boot: the store reports what it can, and a failure is said once per session.
  const unreadable = new Set<string>();
  const readTranscripts = (): void => {
    // The oldest session first: a forked session starts with a copy of the history of the one it was forked from, and whichever of the
    // two is read first has those rows in the ledger (ruling R49).
    for (const { sessionId } of oldestFirst(store.list({ all: true }))) {
      try {
        store.refreshTranscript(sessionId);
      } catch (error) {
        if (unreadable.has(sessionId)) continue;
        unreadable.add(sessionId);
        console.error(`taskmaster: reading the transcript of session ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };

  try {
    await store.refreshSessions();
    store.refreshJobs();
    // What the ledger holds is read from the day before the session that started first (a row of a session is not older than its start,
    // bar a day of skew): older rows are read when an event asks for them (see KnownRows).
    known.load(startOf(oldestFirst(store.list({ all: true }))[0]) ?? Date.now());
    selector.rebuild(selectorRows(ledger));
    readTranscripts();   // the history backfill
    watchers = startWatchers(store, config, { glossary, kb });
    await watchers.ready;
    readTranscripts();   // whatever was written while the backfill and the watchers' first scan were running
    store.refreshStatuslines();   // the same for the statusline files, which the store read when it was made
    history.flush();     // the history is complete: into the ledger, in the order of its times
    const notifier = new Notifier({ enabled: config.notifications, ledger, bus, boardUrl: config.boardUrl, run: overrides.runNotification });
    const claude = new ClaudeRunner({
      exec: realExec, agents: () => runAgentsJsonStrict(), alive: isAlive, settleMs: config.dispatch.settleMs,
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    });
    const repoBases = new RepoBases({ file: config.repoBasesFile, ledger });
    const hub = new TerminalHub({ spawn: realSpawnPty });
    terminals = hub;
    const linkDeps = { dispatches, sessions: store, ledger, branchAt };
    const ticketOf = (s: SessionSummary): string | null => ticketOfSession(s, linkDeps);
    const lastAssistant = (sessionId: string): string | null => {
      const path = store.get(sessionId)?.transcriptPath;
      return path ? (readTranscriptPage(path, { limit: 200 }).rows.findLast((row) => row.role === 'assistant' && row.text !== '')?.text ?? null) : null;
    };
    const dispatcher = new Dispatcher({
      bases: repoBases, hub, ticketOf,
      hasTranscript: (sessionId) => findTranscript(join(config.claudeHome, 'projects'), sessionId) !== null,
      store: dispatches, sessions: store, hookTimes: (id) => store.hookTimes(id) ?? { promptAt: null, stopAt: null }, selector, glossary, kb, config, bus,
      claude,
      cursor: new CursorRunner({ spawn: realSpawn, exec: realExec, bin: config.router.cursorBin, model: config.router.cursorModel, logDir: join(config.dataDir, 'dispatch', 'logs') }),
      notify: (kind, d, text, title) => void notifier.send({ kind, title, text, sessionId: d.runs.at(-1)?.sessionId ?? null, url: `${config.boardUrl}/dispatch/${d.id}` }),
      hookRows: (sessionId, since, until) => {
        const own = (event: string): number[] => ledger.query({ event, sessionId, since, until, limit: 200 }).filter((row) => row.agentId === null).map((row) => row.at);
        const prompts = own('hook.UserPromptSubmit');
        const stops = own('hook.Stop');
        return { promptAt: prompts.length > 0 ? Math.min(...prompts) : null, stopAt: stops.length > 0 ? Math.max(...stops) : null };
      },
      lastAssistant,
    });
    dispatcher.recover();
    const pilot = new Autopilot({
      store: autopilotStore, dispatcher, dispatches, sessions: store, decisions, ledger, events: (ticketKey, since) => ticketEvents(ticketKey, ledger, since), exec: realExec, config, lastAssistant,
      cli: fileURLToPath(new URL('../bin/taskmaster.js', import.meta.url)),
      checks: {
        detail: (ticketKey) => tickets.detail(ticketKey), links: (ticketKey) => ticketLinks(ticketKey, linkDeps), dispatches, sessions: store,
        bases: repoBases, exec: realExec, workspaceRoot: config.workspaceRoot,
      },
      notify: (run) => {
        const card = run.card;
        if (card === null) return;
        const title = { held: 'Held before push', yourCall: 'Your call', needsYou: 'Needs you', finished: 'Finished' }[card.kind];
        void notifier.send({ kind: 'gate', title, text: `${run.key} ${run.summary}`, sessionId: null, url: `${config.boardUrl}/tickets/${run.key}` });
      },
    });
    autopilot = pilot;
    const onSession = (): void => {
      dispatcher.tick();
      pilot.tick();
    };
    store.on('session', onSession);
    const timer = setInterval(onSession, 5000);
    timer.unref();
    detachDispatcher = async () => {
      clearInterval(timer);
      store.off('session', onSession);
      await dispatcher.settled();
      await pilot.settled();
    };
    detachTriggers = attachTriggers({
      store, glossary, kb, notifier, ledger, decisions, away, inbox, bus, finishedMinMinutes: config.finishedMinMinutes, boardUrl: config.boardUrl, staleAfterDays: config.staleAfterDays, staleSkipsWeekends: config.staleSkipsWeekends, learner,
    });   // what is loaded now is not news

    // A request with no Host header gets the same answer as one with a wrong Host (Node itself would answer an HTTP/1.1 request without
    // one with a 400, before the hook below sees it).
    app = Fastify({ bodyLimit: BODY_LIMIT, logger: false, http: { requireHostHeader: false } });
    // In front of every route, the hook route and the stream included, and of the 404 for a route that does not exist.
    app.addHook('onRequest', async (request, reply) => {
      if (!isLoopbackHost(request.headers.host)) return reply.code(403).send({ error: 'forbidden host' });
      // A request that has an Origin is from a page, and a page of another site has no business here (a request with none is not a page's).
      const { origin } = request.headers;
      if (origin !== undefined && !isLoopbackOrigin(origin)) return reply.code(403).send({ error: 'forbidden origin' });
    });
    registerHookRoutes(app, { store, ledger, bus, cliVersion, workspaceRoot: config.workspaceRoot, decisions, selector });
    registerSessionRoutes(app, { store, focus: overrides.focusSession, projectsDir: join(config.claudeHome, 'projects'), ticketOf });
    registerEventRoutes(app, { store, bus, glossary, kb, decisions, away, dispatches, ticketOf, learn: { store: lessons, learner } });
    const suggester = new RepoSuggester({ exec: realExec, repos: () => listRepos(config.workspaceRoot), glossary, kb, dispatches, tickets });
    registerDispatchRoutes(app, { dispatcher, store: dispatches, config, groups: new RepoGroupStore({ dir: config.repoGroupsDir, ledger }), bases: repoBases, exec: realExec, suggest: (request) => suggester.suggest(request) });
    registerTerminalRoutes(app, { hub, dispatcher, claude, closed: new ClosedTerminals({ file: join(config.dataDir, 'terminals-closed.json') }), dispatches, sessions: store, config });
    registerFileRoutes(app, { dispatches, sessions: store, projectsDir: join(config.claudeHome, 'projects'), workspaceRoot: config.workspaceRoot, homeDir: homedir() });
    registerSessionReplyRoute(app, { sessions: store, claude, hub, dispatches, dispatchOf: (id, agentsId) => dispatches.bySession(id, agentsId)?.id ?? null, ledger, config });
    registerDecisionRoutes(app, { decisions });
    registerAwayRoutes(app, { away });
    registerInboxRoutes(app, { inbox });
    registerLedgerRoutes(app, { ledger });
    registerGlossaryRoutes(app, { glossary, kb, selector });
    registerKbRoutes(app, { kb, glossary, scorecard });
    registerLearnRoutes(app, { learner, store: lessons });
    registerMemoryRoutes(app, { claudeHome: config.claudeHome });
    registerAutopilotRoutes(app, { autopilot: pilot, config });
    registerTicketRoutes(app, { tickets, links: (key) => ticketLinks(key, linkDeps) });
    const url = await app.listen({ host: HOST, port: config.port });
    if (overrides.learnModel === undefined && process.env.VITEST === undefined) learner.start();
    decisions.started();
    return { app, store, ledger, glossary, selector, kb, learner, decisions, away, dispatches, dispatcher, hub, inbox, bus, config, cliVersion, url, stop };
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  }
}

// Running it ----------------------------------------------------------------------------------------------------------------

/** Where `runServer` writes: the process's own stdout and stderr by default. */
export interface Output {
  out(text: string): void;
  err(text: string): void;
}

const processOutput: Output = {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
};

interface SignalSource {
  on(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

export interface RunOptions {
  io?: Output;
  /** Where the stop signals come from (the process by default). */
  signals?: SignalSource;
  overrides?: BootOverrides;
}

/**
 * Starts the server, prints the address it listens on, and runs until SIGINT or SIGTERM: then it stops everything and resolves 0.
 * It resolves 1, with the reason on stderr, when the server cannot start (the port is taken, say). The caller exits with the code.
 */
export async function runServer(configPath?: string, options: RunOptions = {}): Promise<number> {
  const io = options.io ?? processOutput;
  const signals = options.signals ?? process;
  let server: RunningServer;
  try {
    server = await startServer(configPath, options.overrides);
  } catch (error) {
    io.err(`taskmaster: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  io.out(`taskmaster listening on ${server.url}\n`);
  let code = 0;
  await new Promise<void>((done) => {
    const shutdown = (): void => {
      signals.off('SIGINT', shutdown);
      signals.off('SIGTERM', shutdown);
      server.stop().then(done, (error: unknown) => {
        code = 1;
        io.err(`taskmaster: stopping failed: ${error instanceof Error ? error.message : String(error)}\n`);
        done();
      });
    };
    signals.on('SIGINT', shutdown);
    signals.on('SIGTERM', shutdown);
  });
  return code;
}
