import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HookEnvelope, SessionSummary, SubagentSummary } from '@taskmaster/shared';
import type { Config } from '../config';
import { repoFromCwd } from '../config';
import type { AgentsEntry } from '../sources/agents';
import type { JobInfo } from '../sources/jobs';
import { readJobs } from '../sources/jobs';
import type { RegistryEntry } from '../sources/registry';
import { readRegistry } from '../sources/registry';
import type { StatuslineReading } from '../sources/statusline';
import { readStatusline, readStatuslines, statuslineSession, wrapperTemporaries } from '../sources/statusline';
import { listSubagentMeta, subagentTranscriptPath } from '../sources/subagents';
import { TranscriptTailer, extractNewEvents, findTranscript, reduceFacts } from '../sources/transcript';
import { isFileId, resolveInside } from '../util/paths';
import { clip, isRecord, textOrNull } from '../util/values';
import { agentsSayBlocked, isTerminalAgentsState } from './derive';
import { START_MEMORY_MS, STATE_EVENTS, agentsMaySettle, applyHookEvent, clearEnd, promoteStart, settleFromAgents, settleFromTranscript } from './hooks';
import type { BuildContext, SessionEntry } from './summary';
import {
  PROCESS_GONE,
  buildSummary,
  inboxViewOf,
  isPhantom,
  knowsSubagent,
  mergedSubagents,
  newEntry,
  restoredEntry,
  restoreSummary,
  stableJson,
} from './summary';

export { deriveState } from './derive';
export type { DeriveInput } from './derive';

// The session store: one SessionSummary per session, merged from the agents list (`claude agents --json`), the registry
// (~/.claude/sessions), the transcript tail, subagent transcripts, background jobs, hook events and what each session's statusline
// reported (data/statusline/<id>.json, ruling R54). The merge rules live in summary.ts, the state of a session in derive.ts and the
// mapping of hook events in hooks.ts; this file decides when a session exists, when it is present, when it ended and when it is
// dropped, runs the refreshes, emits `session`/`removed`/`spawn`/`prompt`, and keeps data/sessions/<id>.json in step.

export interface SessionStoreDeps {
  config: Config;
  isPidAlive: (pid: number) => boolean;
  now: () => number;
  listAgents: () => Promise<AgentsEntry[]>;
}

/**
 * A new Agent tool_use in a transcript: the subagent as the transcript facts have it, and the prompt it was given. `version` is the
 * Claude Code that wrote the row of the call (null when the row says none).
 */
export interface SpawnEvent {
  sessionId: string;
  subagent: SubagentSummary;
  prompt: string | null;
  version: string | null;
}

/** A new prompt the human typed. `version` is the Claude Code that wrote its row (null when the row says none). */
export interface PromptEvent {
  sessionId: string;
  text: string;
  at: number;
  version: string | null;
}

interface SessionStoreEvents {
  session: [SessionSummary];
  removed: [string];
  spawn: [SpawnEvent];
  prompt: [PromptEvent];
}

const HOUR_MS = 3_600_000;
const HOOK_PRESENCE_MS = 15_000;   // a hook event this recent counts as the session being present
const SAVE_DEBOUNCE_MS = 1_000;
const MAX_REMEMBERED = 5_000;      // spawn ids and prompt keys kept per session for dedupe
const MAX_RETIRED = 1_000;         // ids of sessions that retention removed, remembered so nothing re-creates them
const LONG_PROMPT = 256;           // prompts longer than this are remembered by hash, not by text
const TRANSCRIPT_PATH_FIELDS = ['transcript_path', 'agent_transcript_path'] as const;   // what a hook payload names a transcript by
const LOGGED_CHARS = 200;                  // of what a hook said that goes into a line of the log
const STRAY_TEMPORARY_MS = 60_000;         // a temporary file of the statusline wrapper this old was left by a wrapper that was killed: it renames its file within milliseconds

// Small helpers ------------------------------------------------------------------------------------------------------------

/** The directory the learner's headless Claude call runs in (and its real path, which the call reports as its cwd): such a session is not shown. */
function learnerCwds(dataDir: string): Set<string> {
  const dir = join(dataDir, 'learn', 'run');
  try {
    return new Set([dir, realpathSync(dir)]);
  } catch {
    return new Set([dir]);
  }
}

/** `repoFromCwd` hands a cwd outside the workspace (or an unusable one) back unchanged, so any other answer means inside. */
function insideWorkspace(cwd: string, workspaceRoot: string): boolean {
  return cwd !== '' && repoFromCwd(cwd, workspaceRoot) !== cwd;
}

/** Adds `key` to a set that keeps only the `max` most recent (first in, first out). False when it was already there. */
function remember(seen: Set<string>, key: string, max = MAX_REMEMBERED): boolean {
  if (seen.has(key)) return false;
  seen.add(key);
  if (seen.size > max) {
    const oldest = seen.values().next();
    if (!oldest.done) seen.delete(oldest.value);
  }
  return true;
}

/** Context compaction rewrites old rows with new uuids but the same time and text, so a prompt is told apart by both. */
function promptKey(at: number, words: string): string {
  return words.length <= LONG_PROMPT ? `${String(at)}|${words}` : `${String(at)}|${String(words.length)}|${createHash('sha256').update(words).digest('hex')}`;
}

/** What the agents list says about when a finished session ended: no earlier than it started or than its job last changed. */
function estimateEnd(agents: AgentsEntry, job: JobInfo | null, now: number): number {
  return Math.max(agents.startedAt, job?.updatedAt ?? 0) || now;
}

// The store ------------------------------------------------------------------------------------------------------------------

export class SessionStore extends EventEmitter<SessionStoreEvents> {
  readonly #deps: SessionStoreDeps;
  readonly #dirs: { registry: string; projects: string; jobs: string; saved: string; statusline: string };
  readonly #entries = new Map<string, SessionEntry>();
  readonly #learnerCwds: Set<string>;
  // What the statusline of each session reported last, by session id: read at boot and when the watcher says a file changed. A reading of a
  // session the store does not track (yet) is kept until the session appears, or the retention sweep removes its file.
  readonly #statusline = new Map<string, StatuslineReading>();
  readonly #dirty = new Set<string>();   // sessions whose summary changed since it was last written
  readonly #retired = new Set<string>(); // sessions retention removed: only a SessionStart or a running agents entry brings one back
  #lastAgents: AgentsEntry[] = [];   // the last list that came back
  #jobs = new Map<string, JobInfo>();
  #jobsRead = false;
  #inflight: Promise<void> | null = null;
  #saveTimer: ReturnType<typeof setTimeout> | null = null;
  #closed = false;
  #agentsFailureLogged = false;
  #saveFailureLogged = false;
  readonly #transcriptWarned = new Set<string>();   // `<sessionId>|skipped`, `<sessionId>|model`, `<sessionId>|path`, `<sessionId>|statusline` and `<sessionId>|read`: said once for each session

  constructor(deps: SessionStoreDeps) {
    super();
    this.#deps = deps;
    const { claudeHome, dataDir } = deps.config;
    this.#learnerCwds = learnerCwds(dataDir);
    this.#dirs = {
      registry: join(claudeHome, 'sessions'),
      projects: join(claudeHome, 'projects'),
      jobs: join(claudeHome, 'jobs'),
      saved: join(dataDir, 'sessions'),
      statusline: join(dataDir, 'statusline'),
    };
    this.#loadSaved();
    this.#readStatuslineDir();
  }

  /**
   * The sessions, newest update first. Without `all` (and with includeOutsideWorkspace off) only those whose cwd is inside
   * the workspace root. The summaries are snapshots: the store replaces them and never edits one, and neither should a caller.
   */
  list(opts?: { all?: boolean }): SessionSummary[] {
    const { workspaceRoot, includeOutsideWorkspace } = this.#deps.config;
    const everything = opts?.all === true || includeOutsideWorkspace;
    return [...this.#entries.values()]
      .map((entry) => entry.summary)
      .filter((summary) => !this.#learnerCwds.has(summary.cwd) && (everything || insideWorkspace(summary.cwd, workspaceRoot)))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
  }

  get(sessionId: string): SessionSummary | undefined {
    return this.#entries.get(sessionId)?.summary;
  }

  /** The live background worker of a session, found by session id or agents id, even after retention removed the session. */
  worker(sessionId: string | null, agentsId: string | null): { sessionId: string; agentsId: string; cwd: string } | undefined {
    const e = this.#lastAgents.find((a) => a.kind === 'background' && a.id !== null && ((sessionId !== null && a.sessionId === sessionId) || (agentsId !== null && a.id === agentsId)));
    if (e === undefined || e.id === null || e.pid === null || !this.#deps.isPidAlive(e.pid)) return undefined;
    return { sessionId: e.sessionId, agentsId: e.id, cwd: e.cwd };
  }

  /** When the last prompt of the person and the last Stop were received, for the dispatcher's turn proof; undefined for an unknown session. */
  hookTimes(sessionId: string): { promptAt: number | null; stopAt: number | null } | undefined {
    const hook = this.#entries.get(sessionId)?.hook;
    return hook === undefined ? undefined : { promptAt: hook.lastPromptAt, stopAt: hook.lastStopAt };
  }

  /** The turn facts and last Stop of a session, for the inbox; undefined for a session the store does not have. */
  inboxView(sessionId: string): ReturnType<typeof inboxViewOf> | undefined {
    const entry = this.#entries.get(sessionId);
    return entry === undefined ? undefined : inboxViewOf(entry);
  }

  /** The Claude Code that runs the session, by its registry file: null when the store has no registry file for it, or one that names no version. */
  cliVersionOf(sessionId: string): string | null {
    return this.#entries.get(sessionId)?.registry?.version || null;
  }

  /**
   * Reads the agents list and the registry, creates the sessions they show, and decides for every session whether it is
   * still present. Never runs twice at once: a call made while one is in flight gets that call's promise.
   */
  refreshSessions(): Promise<void> {
    this.#inflight ??= this.#refreshSessions().finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  /** Re-reads ~/.claude/jobs and updates the sessions whose job changed. */
  refreshJobs(): void {
    this.#readJobs();
    const now = this.#deps.now();
    for (const entry of this.#entries.values()) {
      const job = this.#jobs.get(entry.sessionId) ?? null;
      if (JSON.stringify(job) === JSON.stringify(entry.job)) continue;
      entry.job = job;
      this.#commit(entry, now);
    }
  }

  /**
   * Reads what was appended to the session's transcript (and to its subagents' transcripts), folds it into the facts, and
   * announces each new prompt and Agent call once. Called by the watcher, debounced per session.
   */
  refreshTranscript(sessionId: string): void {
    const entry = this.#entries.get(sessionId);
    if (entry === undefined) return;
    const now = this.#deps.now();
    if (this.#readTranscript(entry, now) === null) return;   // a new session's transcript appears a moment after it starts; the next refresh looks again
    this.#commit(entry, now);
  }

  /**
   * Reads <dataDir>/statusline/<sessionId>.json again, and measures the session against the window it reports (or the config's, when the
   * file is gone). Called by the watcher, debounced per file, when the file is added, changed or removed. It makes no session: a reading
   * of one the store does not track is kept until the session appears. The status line of a session that streams is written about three
   * times a second, nearly always with the same window and model: such a write keeps its time for the sweep and rebuilds no summary.
   */
  refreshStatusline(sessionId: string): void {
    if (statuslineSession(`${sessionId}.json`) !== sessionId) return;   // not a name the wrapper writes
    const before = this.#statusline.get(sessionId) ?? null;
    const reading = readStatusline(this.#dirs.statusline, sessionId);
    if (reading === null) this.#statusline.delete(sessionId);
    else this.#statusline.set(sessionId, reading);
    if (reading?.windowSize === before?.windowSize && reading?.model === before?.model) return;
    const entry = this.#entries.get(sessionId);
    if (entry !== undefined) this.#commit(entry, this.#deps.now());
  }

  /** Reads every file of <dataDir>/statusline again: for what was written while nothing was watching the directory. */
  refreshStatuslines(): void {
    const now = this.#deps.now();
    for (const sessionId of this.#readStatuslineDir()) {
      const entry = this.#entries.get(sessionId);
      if (entry !== undefined) this.#commit(entry, now);
    }
  }

  /** The state mapping of hook events onto sessions. Events that are not state-bearing, and payloads without a session id, are ignored. */
  applyHook(env: HookEnvelope): void {
    if (!STATE_EVENTS.has(env.event) || !isRecord(env.payload)) return;
    // cursor-agent runs the same hooks: its session_id is a Cursor chat that Claude can never resume.
    if (env.payload.cursor_version !== undefined) return;
    const sessionId = textOrNull(env.payload.session_id);
    if (sessionId === null) return;
    const payload = this.#underProjects(sessionId, env.payload);
    const now = this.#deps.now();
    const at = typeof env.receivedAt === 'number' && Number.isFinite(env.receivedAt) ? env.receivedAt : now;

    let entry = this.#entries.get(sessionId);
    if (entry === undefined) {
      // A session that retention retired stays retired: a stray or late event does not bring it back, a SessionStart does
      // (the session started again).
      if (env.event === 'SessionStart') this.#retired.delete(sessionId);
      else if (this.#retired.has(sessionId)) return;
      entry = newEntry(sessionId, now);
      this.#entries.set(sessionId, entry);
    }
    const { hook } = entry;
    // A hook event is proof of life: it undoes a "process gone" that was only inferred, never a real SessionEnd.
    entry.present = true;
    if (hook.ended && hook.endReason === PROCESS_GONE) clearEnd(hook);
    hook.lastHookAt = Math.max(hook.lastHookAt ?? 0, at);
    entry.hookCwd ||= textOrNull(payload.cwd) ?? '';
    // The transcript_path of a tool event inside a subagent is the parent's, so it belongs to the session either way.
    const transcriptPath = textOrNull(payload.transcript_path);
    if (transcriptPath !== null && hook.transcriptPath === null) hook.transcriptPath = transcriptPath;

    if (env.event === 'SubagentStop') this.#settleBeforeStop(entry, payload, now);
    applyHookEvent(entry, env.event, payload, at, now, existsSync);
    // An agent whose transcript is on disk already shows itself with its start, and needs no refresh of the files to be a subagent.
    if (env.event === 'SubagentStart' && hook.pendingStarts.size > 0) this.#settleStarts(entry, this.#transcriptPathOf(entry), now);
    this.#commit(entry, now);
  }

  /** Writes every changed summary now (the debounce would wait up to a second). */
  flush(): void {
    if (this.#saveTimer !== null) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = null;
    }
    for (const sessionId of this.#dirty) {
      const entry = this.#entries.get(sessionId);
      const file = this.#fileFor(sessionId);
      if (entry !== undefined && file !== null) this.#write(file, entry.summary);
    }
    this.#dirty.clear();
  }

  /** Flushes and stops: no timer is left, and nothing is written afterwards. */
  close(): void {
    this.flush();
    this.#closed = true;
  }

  // Refreshing the sources ----------------------------------------------------------------------------------------------

  async #refreshSessions(): Promise<void> {
    if (!this.#jobsRead) this.#readJobs();   // a finished background session is dated by its job
    const polledAt = this.#deps.now();   // what the list says was true no earlier than this, however long it takes to come back
    const agents = await this.#fetchAgents();
    const now = this.#deps.now();
    if (agents !== null) this.#lastAgents = agents;
    const fromAgents = agents === null ? null : new Map(agents.map((entry) => [entry.sessionId, entry] as const));
    const fromRegistry = this.#registryBySession();
    const ids = new Set([...(fromAgents?.keys() ?? []), ...fromRegistry.keys(), ...this.#entries.keys()]);

    for (const sessionId of ids) {
      // A failed listing says nothing about who is gone, so the agents entries from the last good one stay.
      const agentsEntry = fromAgents === null ? (this.#entries.get(sessionId)?.agents ?? null) : (fromAgents.get(sessionId) ?? null);
      const registryEntry = fromRegistry.get(sessionId) ?? null;
      // The agents list shows it running again (a resumed worker): a retired session may come back.
      if (agentsEntry !== null && !isTerminalAgentsState(agentsEntry.state)) this.#retired.delete(sessionId);
      let entry = this.#entries.get(sessionId);
      if (entry === undefined) {
        // A retired session stays retired, whatever else mentions it: a registry file left with a live pid, a poll that
        // came back empty or failed, a stray hook.
        if (this.#retired.has(sessionId) || !this.#worthCreating(agentsEntry, registryEntry, now)) continue;
        entry = newEntry(sessionId, now);
        this.#entries.set(sessionId, entry);
      }
      // Only a list that came back settles the permission requests: after a failed poll `agentsEntry` is the last good list's (ruling R58), and only for a session that it
      // has shown blocked in this run. When it may end a request the transcript is read first, in this same commit: it tells a refusal (ruling R55) and the list cannot,
      // and the watcher may not have read it yet. A read that fails leaves the requests of that session alone, this time.
      if (fromAgents !== null && agentsEntry !== null) {
        if (agentsSayBlocked(agentsEntry)) entry.seenBlocked = true;
        if (agentsMaySettle(entry, agentsEntry) && this.#readBeforeSettling(entry, now)) settleFromAgents(entry, agentsEntry, polledAt);
      }
      this.#sync(entry, agentsEntry, registryEntry, now);
    }
    this.#sweep(now);
  }

  /** The agents list, or null when it could not be read. The first failure is logged to stderr, once. */
  async #fetchAgents(): Promise<AgentsEntry[] | null> {
    try {
      const entries: unknown = await this.#deps.listAgents();
      if (!Array.isArray(entries)) throw new Error('the agents list is not a list');
      return entries as AgentsEntry[];
    } catch (error) {
      if (!this.#agentsFailureLogged) {
        this.#agentsFailureLogged = true;
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`taskmaster: listing sessions with \`claude agents --json\` failed: ${reason}. Sessions are shown from the registry and hooks only until it works.`);
      }
      return null;
    }
  }

  /** One registry entry per session: the one whose process is alive, else the one updated last. */
  #registryBySession(): Map<string, RegistryEntry> {
    const best = new Map<string, RegistryEntry>();
    const alive = (entry: RegistryEntry): boolean => entry.pid > 0 && this.#deps.isPidAlive(entry.pid);
    for (const entry of readRegistry(this.#dirs.registry)) {
      const current = best.get(entry.sessionId);
      if (current === undefined) best.set(entry.sessionId, entry);
      else if (alive(entry) !== alive(current) ? alive(entry) : entry.updatedAt > current.updatedAt) best.set(entry.sessionId, entry);
    }
    return best;
  }

  /**
   * Whether a session the store does not know yet should be created from what the sources show. An agents entry always is,
   * except a finished one that is already past retention, whether or not its worker process lingers: `claude agents --all`
   * keeps listing those, and creating them only for retention to remove them again would make them flicker in and out of the
   * list on every poll. A registry entry counts only while its process is alive: the registry is a fallback, and a leftover
   * file with a dead pid is not a session.
   */
  #worthCreating(agents: AgentsEntry | null, registry: RegistryEntry | null, now: number): boolean {
    if (agents !== null) {
      if (!isTerminalAgentsState(agents.state)) return true;
      const retainMs = this.#deps.config.retainEndedHours * HOUR_MS;
      return now - estimateEnd(agents, this.#jobs.get(agents.sessionId) ?? null, now) <= retainMs;
    }
    return registry !== null && registry.pid > 0 && this.#deps.isPidAlive(registry.pid);
  }

  /** Brings an entry up to date with what the sources show now, works out whether it is present, and emits if it changed. */
  #sync(entry: SessionEntry, agents: AgentsEntry | null, registry: RegistryEntry | null, now: number): void {
    entry.agents = agents;
    entry.registry = registry;
    entry.job = this.#jobs.get(entry.sessionId) ?? null;

    if (agents !== null) {
      if (!isTerminalAgentsState(agents.state)) {
        entry.agentsEnd = null;   // a finished background session that is running again
        entry.seenUnfinished = true;
      } else if (entry.agentsEnd === null) {
        // The first time the agents list shows it finished. It is dated by that moment only when the same list showed it
        // unfinished earlier in this run, so the end is one the store actually saw. Otherwise it is dated by what the sources
        // say (no earlier than its start or its job's last change): an entry that something else created (a stray hook, a
        // registry file with a live pid, a summary saved as working before a restart) is then as old as it really is, and is
        // retired in the same refresh instead of being dated "now" and kept for another day.
        entry.agentsEnd = { at: entry.seenUnfinished ? now : estimateEnd(agents, entry.job, now), reason: agents.state as string };
      } else if (entry.agentsEnd.reason !== agents.state) {
        entry.agentsEnd = { at: entry.agentsEnd.at, reason: agents.state as string };
      }
    }

    entry.present = this.#isPresent(entry, now);
    const { hook } = entry;
    if (!entry.present) {
      // Gone from every source with no end seen: it is done, and "process gone" is the reason. Set once (a session that
      // already ended keeps its real reason and time).
      if (!hook.ended && entry.agentsEnd === null) {
        hook.ended = true;
        hook.endedAt = now;
        hook.endReason = PROCESS_GONE;
      }
    } else if (hook.ended && hook.endReason === PROCESS_GONE) {
      clearEnd(hook);   // it is back (resumed, or a poll missed it): the inference was wrong or out of date
    }
    this.#commit(entry, now);
  }

  /** In the agents list, or in the registry with a live process, or a hook event for it within the last 15 s. */
  #isPresent(entry: SessionEntry, now: number): boolean {
    if (entry.agents !== null) return true;
    const { registry } = entry;
    if (registry !== null && registry.pid > 0 && this.#deps.isPidAlive(registry.pid)) return true;
    const last = entry.hook.lastHookAt;
    return last !== null && now - last <= HOOK_PRESENCE_MS;
  }

  /**
   * Removes done sessions older than retainEndedHours and deletes their files, whether or not a process still lingers (a
   * finished `claude --bg` worker can stay up). A session that is not done is never removed, however old it is. A removed id
   * is remembered (the last MAX_RETIRED of them), so that no source that merely mentions it brings it back. Then the statusline
   * files of the sessions it does not track are deleted once they are that old.
   */
  #sweep(now: number): void {
    const retainMs = this.#deps.config.retainEndedHours * HOUR_MS;
    for (const [sessionId, entry] of [...this.#entries]) {
      const { summary } = entry;
      if (summary.state !== 'done' || summary.endedAt === null) continue;
      if (now - summary.endedAt <= retainMs) continue;
      this.#entries.delete(sessionId);
      this.#dirty.delete(sessionId);
      this.#deleteSaved(sessionId);
      remember(this.#retired, sessionId, MAX_RETIRED);
      this.emit('removed', sessionId);
    }
    this.#sweepStatuslines(now, retainMs);
  }

  /**
   * Deletes the statusline file of each session the store does not track (any more) that was last written over retainMs ago: a session
   * that is gone writes it no more. The file is read again first, and one that was written since it was last read is kept. And deletes the
   * temporary files that a wrapper killed between its write and its rename left behind, once they are more than a minute old.
   */
  #sweepStatuslines(now: number, retainMs: number): void {
    for (const { path, at } of wrapperTemporaries(this.#dirs.statusline)) {
      if (now - at <= STRAY_TEMPORARY_MS) continue;
      try {
        rmSync(path, { force: true });
      } catch {
        // one that cannot be deleted is tried again at the next sweep
      }
    }
    for (const [sessionId, reading] of [...this.#statusline]) {
      if (this.#entries.has(sessionId) || now - reading.at <= retainMs) continue;
      const current = readStatusline(this.#dirs.statusline, sessionId);
      if (current !== null && now - current.at <= retainMs) {
        this.#statusline.set(sessionId, current);
        continue;
      }
      this.#statusline.delete(sessionId);
      try {
        rmSync(join(this.#dirs.statusline, `${sessionId}.json`), { force: true });
      } catch {
        // a file that cannot be deleted is read again at the next boot, and its sweep tries again
      }
    }
  }

  /** Takes every reading from the files of <dataDir>/statusline anew. Gives the sessions that had a reading before, or have one now. */
  #readStatuslineDir(): Set<string> {
    const affected = new Set(this.#statusline.keys());
    this.#statusline.clear();
    for (const [sessionId, reading] of readStatuslines(this.#dirs.statusline)) {
      this.#statusline.set(sessionId, reading);
      affected.add(sessionId);
    }
    return affected;
  }

  #readJobs(): void {
    this.#jobs = readJobs(this.#dirs.jobs);
    this.#jobsRead = true;
  }

  // The transcript ------------------------------------------------------------------------------------------------------

  /**
   * The payload of a hook event with the transcript paths that are not under <claudeHome>/projects/ left out, and those that are given in
   * their normal form (see `resolveInside`). A path a hook reports is a file the store opens and reads, and the transcript routes serve it;
   * a hook is a POST that anything on the machine can make, and Claude Code keeps its transcripts in that directory. Said once for each
   * session. The payload given is not touched, the ledger holds the same object: a copy is made when a path is left out or changed.
   */
  #underProjects(sessionId: string, payload: Record<string, unknown>): Record<string, unknown> {
    let kept = payload;
    for (const field of TRANSCRIPT_PATH_FIELDS) {
      const given = textOrNull(payload[field]);
      if (given === null) continue;
      const path = resolveInside(this.#dirs.projects, given);
      if (path === given) continue;
      if (kept === payload) kept = { ...payload };
      if (path === null) {
        delete kept[field];
        this.#noticeForeignPath(sessionId, field, given);
      } else {
        kept[field] = path;
      }
    }
    return kept;
  }

  /** Says on stderr, once for each session, that a hook named a transcript that is not under the projects directory. The values are quoted: they come from whoever posted. */
  #noticeForeignPath(sessionId: string, field: string, path: string): void {
    const key = `${sessionId}|path`;
    if (this.#transcriptWarned.has(key)) return;
    this.#transcriptWarned.add(key);
    console.error(
      `taskmaster: ignored the ${field} of a hook event for session ${JSON.stringify(clip(sessionId, LOGGED_CHARS))}: ${JSON.stringify(clip(path, LOGGED_CHARS))} is not under ${this.#dirs.projects} (said once for this session)`,
    );
  }

  /** The path a hook reported, else one found earlier, else a search of the projects directory (retried while it finds nothing). */
  #transcriptPathOf(entry: SessionEntry): string | null {
    if (entry.hook.transcriptPath !== null) return entry.hook.transcriptPath;
    if (entry.knownPath === null) entry.knownPath = findTranscript(this.#dirs.projects, entry.sessionId);
    return entry.knownPath;
  }

  /**
   * Reads the transcript of a session before a poll settles its requests (ruling R58), and gives whether the poll may go on to settle them: not when the read threw.
   * Nothing on the way throws today; one that did would have rejected the whole poll, and the sessions after this one would have gone without their sync and the
   * sweep. It is said on stderr once for each session, and the next poll (or the watcher) reads the transcript again.
   */
  #readBeforeSettling(entry: SessionEntry, now: number): boolean {
    try {
      this.#readTranscript(entry, now);
      return true;
    } catch (error) {
      const key = `${entry.sessionId}|read`;
      if (!this.#transcriptWarned.has(key)) {
        this.#transcriptWarned.add(key);
        console.error(
          `taskmaster: reading the transcript of session ${entry.sessionId} before the poll settles it failed: ${error instanceof Error ? error.message : String(error)}; its permission requests are left as they are until a read works (said once for this session)`,
        );
      }
      return false;
    }
  }

  /**
   * Reads what was appended to the session's transcript into its facts, ends the permission requests that the new rows answer (ruling R55) and announces the new prompts and
   * Agent calls once; then looks at what lies beside the transcript: the meta files of its subagents (one can appear without a new row in the parent transcript), the starts
   * that told no type (ruling R57), the subagents that only a SubagentStop made, and the subagents' own transcripts. Gives the path of the transcript, and null, having looked
   * at nothing, while the session has none. It commits nothing: `refreshTranscript` does, and so does the poll that reads it before it settles the requests of the session
   * (ruling R58), once for everything that changed. The watcher's refresh and the poll's read are this one refresh.
   */
  #readTranscript(entry: SessionEntry, now: number): string | null {
    const path = this.#transcriptPathOf(entry);
    if (path === null) return null;
    if (entry.tailer === null || entry.tailerPath !== path) {
      entry.tailer = new TranscriptTailer(path);
      entry.tailerPath = path;
      entry.facts = null;
    }
    const rows = entry.tailer.readNew();
    if (rows.length > 0) {
      entry.facts = reduceFacts(entry.facts, rows);
      settleFromTranscript(entry);   // a refused permission request is answered by what the transcript now shows (ruling R55)
      this.#announce(entry, rows);
    }
    this.#noticeTranscriptTrouble(entry, path);
    entry.subagentMeta = listSubagentMeta(path);
    this.#settleStarts(entry, path, now);
    this.#dropPhantoms(entry);
    this.#tailSubagents(entry);
    return path;
  }

  /** Emits `prompt` and `spawn` for the rows of this batch that were not announced before. */
  #announce(entry: SessionEntry, rows: object[]): void {
    const { prompts, spawns } = extractNewEvents(rows);
    for (const prompt of prompts) {
      if (remember(entry.emittedPrompts, promptKey(prompt.at, prompt.text))) {
        this.emit('prompt', { sessionId: entry.sessionId, text: prompt.text, at: prompt.at, version: prompt.version });
      }
    }
    for (const spawn of spawns) {
      if (!remember(entry.emittedSpawns, spawn.toolUseId)) continue;
      const subagent = entry.facts?.subagents.find((candidate) => candidate.toolUseId === spawn.toolUseId);
      if (subagent !== undefined) this.emit('spawn', { sessionId: entry.sessionId, subagent, prompt: spawn.prompt, version: spawn.version });
    }
  }

  /**
   * Says on stderr, once for each session, when the transcript reads like a format that has changed under the reader: rows that are not
   * objects with a type were skipped (the reader skips them and goes on), or the assistant rows it has read name no model at all. Either
   * one means that what the board shows of the session (its model, its activity) can no longer be trusted, and nothing else would say so.
   */
  #noticeTranscriptTrouble(entry: SessionEntry, path: string): void {
    const skipped = (entry.tailer?.skipped ?? 0) + (entry.facts?.skippedRows ?? 0);
    if (skipped > 0 && !this.#transcriptWarned.has(`${entry.sessionId}|skipped`)) {
      this.#transcriptWarned.add(`${entry.sessionId}|skipped`);
      console.error(
        `taskmaster: ${String(skipped)} row${skipped === 1 ? ' was' : 's were'} skipped in the transcript of session ${entry.sessionId} (${path}) for not being an object with a type: the transcript format may have changed (said once for this session)`,
      );
    }
    const { facts } = entry;
    if (facts !== null && facts.assistantRows > 0 && facts.model === null && !this.#transcriptWarned.has(`${entry.sessionId}|model`)) {
      this.#transcriptWarned.add(`${entry.sessionId}|model`);
      console.error(
        `taskmaster: the ${String(facts.assistantRows)} assistant row${facts.assistantRows === 1 ? '' : 's'} read from the transcript of session ${entry.sessionId} (${path}) have no model: the transcript format may have changed (said once for this session)`,
      );
    }
  }

  /**
   * Looks again at the SubagentStarts that told no type and were remembered (ruling R57): one becomes a subagent when the agent shows itself, by a
   * transcript of its own on disk (under the session's transcript `parent`) or by being listed by the parent transcript, and one that is older than
   * START_MEMORY_MS is forgotten.
   */
  #settleStarts(entry: SessionEntry, parent: string | null, now: number): void {
    const { hook } = entry;
    for (const [agentId, since] of [...hook.pendingStarts]) {
      if (now - since > START_MEMORY_MS) {
        hook.pendingStarts.delete(agentId);
        continue;
      }
      const own = parent === null ? null : subagentTranscriptPath(parent, agentId);
      const onDisk = own !== null && existsSync(own);
      if (onDisk || knowsSubagent(entry, agentId)) promoteStart(hook, agentId, since, onDisk ? own : null);
    }
  }

  /**
   * Before a SubagentStop is applied (ruling R57): the relay posts a hook at once, and the watcher waits 250 ms after the last change of a file before the store reads
   * it, so the Stop of an agent can come before the files that show the agent were read. When a start that told no type was remembered for the agent, the files are
   * looked at now (`#settleStarts`), and the transcript that the Stop names counts when it is on disk: the Stop then finishes the subagent that this makes of the start,
   * as it finishes any other. For an agent that no start was remembered for, and one that shows nothing, the Stop makes none, as before.
   */
  #settleBeforeStop(entry: SessionEntry, payload: Record<string, unknown>, now: number): void {
    const { hook } = entry;
    const agentId = textOrNull(payload.agent_id);
    if (agentId === null || !hook.pendingStarts.has(agentId)) return;
    this.#settleStarts(entry, this.#transcriptPathOf(entry), now);
    const since = hook.pendingStarts.get(agentId);
    const named = textOrNull(payload.agent_transcript_path);   // under the projects directory, or left out of the payload: see `#underProjects`
    if (since !== undefined && named !== null && existsSync(named)) promoteStart(hook, agentId, since, named);
  }

  /**
   * Drops the subagents of the hooks that look like the ones a SubagentStop alone used to make (see `isPhantom`), unless the parent transcript lists the
   * agent: such an entry then only lays the Stop over the transcript's own, and has no more to say than a Stop has. A Stop alone makes none now; this is
   * the same rule as at load (`#loadSaved`), kept at every refresh for what the hooks of this run made of an agent that began and ended in an instant.
   */
  #dropPhantoms(entry: SessionEntry): void {
    const dropped: string[] = [];
    for (const [agentId, subagent] of entry.hook.subagents) {
      if (isPhantom(subagent, existsSync) && !knowsSubagent(entry, agentId)) dropped.push(agentId);
    }
    for (const agentId of dropped) entry.hook.subagents.delete(agentId);
    this.#noticePhantoms(entry.sessionId, dropped.length);
  }

  /**
   * Says on stderr, in one line, that subagents of the kind that a SubagentStop alone used to make were dropped from a session (it says which kind, not who made them: what
   * the hooks of this run made of an agent that began and ended in an instant is dropped by the same rule); nothing when there were none.
   */
  #noticePhantoms(sessionId: string, count: number): void {
    if (count === 0) return;
    console.error(
      `taskmaster: dropped ${String(count)} subagent${count === 1 ? '' : 's'} of session ${JSON.stringify(clip(sessionId, LOGGED_CHARS))}: no type, no transcript on disk, and a start that is the finish (the kind that a SubagentStop alone used to make)`,
    );
  }

  /** Reads what was appended to every subagent transcript the session knows a path for (Amendment 1). */
  #tailSubagents(entry: SessionEntry): void {
    for (const { transcriptPath } of mergedSubagents(entry)) {
      if (transcriptPath === null) continue;
      let tail = entry.subagentTails.get(transcriptPath);
      if (tail === undefined) {
        tail = { tailer: new TranscriptTailer(transcriptPath), facts: null };
        entry.subagentTails.set(transcriptPath, tail);
      }
      const rows = tail.tailer.readNew();   // with nothing appended this is a single fstat
      if (rows.length > 0) tail.facts = reduceFacts(tail.facts, rows);
    }
  }

  // Summaries, events and files -----------------------------------------------------------------------------------------

  #context(now: number): BuildContext {
    return { config: this.#deps.config, now, isPidAlive: this.#deps.isPidAlive, statusline: this.#statusline };
  }

  /** Rebuilds the summary and, when it differs from the one last emitted, emits it and queues it to be written. */
  #commit(entry: SessionEntry, now: number): void {
    const next = buildSummary(entry, this.#context(now));
    if (this.#learnerCwds.has(next.cwd)) {
      this.#entries.delete(entry.sessionId);
      return;
    }
    this.#noticeStatuslineModel(entry);
    const json = stableJson(next);
    if (json === entry.lastEmitted) return;
    entry.summary = next;
    entry.lastEmitted = json;
    this.#markDirty(entry.sessionId);
    this.emit('session', next);
  }

  /**
   * Says on stderr, once for each session, when its statusline reports another model than its transcript does. The board shows the
   * transcript's exact id, and the window the statusline reported; two ids for one session mean that one of the two sources reads
   * wrong, and nothing else would say so. Only a transcript read in this run counts: a saved summary may name a model of the past.
   */
  #noticeStatuslineModel(entry: SessionEntry): void {
    const model = entry.facts?.model ?? null;
    const reported = this.#statusline.get(entry.sessionId)?.model ?? null;
    const key = `${entry.sessionId}|statusline`;
    if (model === null || reported === null || reported === model || this.#transcriptWarned.has(key)) return;
    this.#transcriptWarned.add(key);
    console.error(
      `taskmaster: the statusline of session ${entry.sessionId} reports the model ${JSON.stringify(clip(reported, LOGGED_CHARS))} and its transcript ${JSON.stringify(model)}: the board shows the transcript's (said once for this session)`,
    );
  }

  #fileFor(sessionId: string): string | null {
    return isFileId(sessionId) ? join(this.#dirs.saved, `${sessionId}.json`) : null;
  }

  #markDirty(sessionId: string): void {
    if (this.#closed) return;
    this.#dirty.add(sessionId);
    if (this.#saveTimer !== null) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.flush();
    }, SAVE_DEBOUNCE_MS);
    this.#saveTimer.unref();
  }

  /** Writes through a temporary file so a crash cannot leave half a summary. A failure is logged once and never thrown. */
  #write(file: string, summary: SessionSummary): void {
    try {
      mkdirSync(this.#dirs.saved, { recursive: true });
      const temporary = `${file}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(summary, null, 2)}\n`);
      renameSync(temporary, file);
    } catch (error) {
      if (this.#saveFailureLogged) return;
      this.#saveFailureLogged = true;
      console.error(`taskmaster: could not save a session summary under ${this.#dirs.saved}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #deleteSaved(sessionId: string): void {
    const file = this.#fileFor(sessionId);
    if (file === null) return;
    try {
      rmSync(file, { force: true });
    } catch {
      // a file that cannot be deleted is deleted by the next sweep that finds it expired after a restart
    }
  }

  /**
   * Loads every summary saved by an earlier run, without the subagents that only a SubagentStop had made. A file that is not usable is skipped, and
   * so is one that is not where the store would write its session (<sessionId>.json): it could not be rewritten or deleted when its session is dropped.
   */
  #loadSaved(): void {
    let names: string[];
    try {
      names = readdirSync(this.#dirs.saved).toSorted();
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const file = join(this.#dirs.saved, name);
        const restored = restoreSummary(JSON.parse(readFileSync(file, 'utf8')), this.#deps.config.workspaceRoot);
        if (restored === null || this.#fileFor(restored.sessionId) !== file) continue;
        // What earlier versions saved of agents that only a SubagentStop had made is not read back (ruling R57); the file is written again without them.
        const kept = restored.subagents.filter((subagent) => !isPhantom(subagent, existsSync));
        const summary = kept.length === restored.subagents.length ? restored : { ...restored, subagents: kept };
        this.#entries.set(summary.sessionId, restoredEntry(summary));
        if (summary !== restored) {
          this.#noticePhantoms(summary.sessionId, restored.subagents.length - kept.length);
          this.#markDirty(summary.sessionId);
        }
      } catch {
        continue;
      }
    }
  }
}
