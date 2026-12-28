import type { Stats } from 'node:fs';
import { existsSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import type { FSWatcher } from 'chokidar';
import { watch } from 'chokidar';
import type { Config } from './config';
import { statuslineSession } from './sources/statusline';
import type { SessionStore } from './store/sessions';

// What makes the store look at the files again. chokidar watches three directories of ~/.claude and one of the data directory (chokidar
// 6 has no globs, so each directory is watched whole, to the depth that holds what matters, and a path is checked against the pattern here):
//   sessions/<pid>.json                                  added, changed or removed  -> store.refreshSessions()
//   projects/<slug>/<sessionId>.jsonl                    added or changed           -> store.refreshTranscript(sessionId)
//   projects/<slug>/<sessionId>/subagents/agent-*.jsonl, *.meta.json
//                                                        added or changed           -> store.refreshTranscript(sessionId), so a subagent's
//                                                        model and tokens do not wait for the parent transcript to be written
//   any other .jsonl under projects/                     the store is asked whose transcript (or subagent's) it is, and that session is refreshed
//   jobs/<id>/state.json                                 added, changed or removed  -> store.refreshJobs()
//   <dataDir>/statusline/<sessionId>.json                added, changed or removed  -> store.refreshStatusline(sessionId), the window the
//                                                        session's statusline reported (hooks/taskmaster_statusline.py writes the file)
//   <glossaryDir>/*.json, <glossaryDir>/proposals/*.json  added, changed or removed  -> glossary.reload(), when a glossary store is given
//   <kbDir>/*.json (not index.json, which the reload itself rewrites, nor a temporary file)   -> kb.reload(), when a kb store is given
// Each path has its own 250 ms debounce, so a transcript that is written a dozen times a second is read about four times. On top of
// that a poll every 3 s refreshes the sessions (the agents list changes without any file changing) and then reads the transcript of
// every session it has not read yet: the store never goes looking for a transcript by itself, and the file of a new session
// appears a moment after the session does. The poll also looks at the size of the transcript of every session that is working, and reads
// it again when it is not the size that was read: a file system event can be lost, and a session that is working is writing.
// Only what changes after the watchers start is news: a file whose modification time is from before that is there already (the
// caller has read it, or will), whatever the first scan or the operating system says about it. A file written right after
// startWatchers returns is news even when chokidar has not looked yet.

const DEBOUNCE_MS = 250;
const POLL_MS = 3_000;
// chokidar says `ready` when its first scan is done, but the operating system starts delivering events a moment later, and a file that is
// written after the scan and before that is never reported. Measured on macOS with a busy machine: events were lost up to 20 ms after
// `ready` (half of them at 0 ms) and none from 50 ms on. `StopWatchers.ready` waits this long after chokidar's, so that whoever starts
// the watchers can read the files once more when it settles, knowing that anything written after that is reported.
const ARM_MS = 100;

const ROOTS = ['sessions', 'projects', 'jobs', 'statusline', 'glossary', 'kb'] as const;
type Root = (typeof ROOTS)[number];

// How many levels of directories below each root hold something that matters: sessions/<pid>.json are in the root itself,
// projects/<slug>/<sessionId>/subagents/agent-x.jsonl is three directories down, jobs/<id>/state.json one, statusline/<sessionId>.json none.
const DEPTH: Record<Root, number> = { sessions: 0, projects: 3, jobs: 1, statusline: 0, glossary: 1, kb: 0 };

const SUBAGENT_TRANSCRIPT = /^agent-.+\.jsonl$/;
const TRANSCRIPT_SUFFIX = '.jsonl';
const META_SUFFIX = '.meta.json';

/** What a watched data directory is told when its files change: GlossaryStore and KbStore. */
export interface Reloadable {
  reload(): void;
}

export interface WatchOptions {
  /** The stores whose directories are watched (glossaryDir with proposals/, kbDir); a directory with no store is not watched. */
  glossary?: Reloadable;
  kb?: Reloadable;
  /** Quiet time after the last event of a path before the store is told (250 ms). */
  debounceMs?: number;
  /** Time between polls (3 s). */
  pollMs?: number;
}

/**
 * Stops the watchers (and the poll and the debounces that are waiting), and says when they are closed. `ready` settles once they are
 * watching: the first scan is done and the operating system is delivering events (see ARM_MS).
 */
export interface StopWatchers {
  (): Promise<void>;
  readonly ready: Promise<void>;
}

/** A .json file that is not a dotfile: the stores write `<file>.tmp` and rename it, and that is not news. */
function jsonName(name: string): boolean {
  return name.endsWith('.json') && !name.startsWith('.');
}

export function startWatchers(store: SessionStore, config: Config, options: WatchOptions = {}): StopWatchers {
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  const pollMs = options.pollMs ?? POLL_MS;
  const dirs: Record<Root, string> = {
    sessions: join(config.claudeHome, 'sessions'),
    projects: join(config.claudeHome, 'projects'),
    jobs: join(config.claudeHome, 'jobs'),
    statusline: join(config.dataDir, 'statusline'),
    glossary: config.glossaryDir,
    kb: config.kbDir,
  };
  const reloadable: Partial<Record<Root, Reloadable>> = { glossary: options.glossary, kb: options.kb };
  const roots = ROOTS.filter((root) => (root !== 'glossary' && root !== 'kb') || reloadable[root] !== undefined);
  const watchers = new Map<Root, FSWatcher>();
  const timers = new Map<string, NodeJS.Timeout>();   // the debounce of each path
  const tailed = new Set<string>();                    // sessions whose transcript has been read since the watchers started
  const failed = new Set<string>();
  let stopped = false;
  let signalStopped = (): void => undefined;
  const stoppedSignal = new Promise<void>((resolve) => {
    signalStopped = resolve;
  });

  // A refresh that throws is logged to stderr the first time that step fails; the watchers go on, a bad transcript must not end them.
  function report(step: string, error: unknown): void {
    if (failed.has(step)) return;
    failed.add(step);
    console.error(`taskmaster: ${step} failed: ${error instanceof Error ? error.message : String(error)} (further failures of this step are not logged)`);
  }

  function attempt(step: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      report(step, error);
    }
  }

  // Whether a path under a root is one of the files that root is watched for.
  function matters(root: Root, path: string): boolean {
    const parts = relative(dirs[root], path).split(sep);
    const name = parts.at(-1) ?? '';
    switch (root) {
      case 'sessions':
        return parts.length === 1 && name.endsWith('.json');
      case 'jobs':
        return parts.length === 2 && name === 'state.json';
      case 'projects':
        return name.endsWith(TRANSCRIPT_SUFFIX) || name.endsWith(META_SUFFIX);
      case 'statusline':
        return parts.length === 1 && statuslineSession(name) !== null;   // not the wrapper's temporary files
      case 'glossary':
        return jsonName(name) && (parts.length === 1 || (parts.length === 2 && parts[0] === 'proposals'));
      case 'kb':
        return parts.length === 1 && jsonName(name) && name !== 'index.json';
    }
  }

  /** The session a path under projects/ belongs to: by where it is, for the layout Claude Code writes; else by the paths the store knows. */
  function sessionOf(path: string): string | null {
    const parts = relative(dirs.projects, path).split(sep);
    const name = parts.at(-1) ?? '';
    if (parts.length === 2 && name.endsWith(TRANSCRIPT_SUFFIX) && name.length > TRANSCRIPT_SUFFIX.length) {
      return name.slice(0, -TRANSCRIPT_SUFFIX.length);
    }
    if (parts.length === 4 && parts[2] === 'subagents' && (SUBAGENT_TRANSCRIPT.test(name) || name.endsWith(META_SUFFIX))) return parts[1];
    if (!name.endsWith(TRANSCRIPT_SUFFIX)) return null;
    for (const session of store.list({ all: true })) {
      if (session.transcriptPath === path || session.subagents.some((subagent) => subagent.transcriptPath === path)) return session.sessionId;
    }
    return null;
  }

  /** Reads the transcript of every session that has not been read yet. A session whose transcript is not on disk yet is tried again next time. */
  function tailNew(): void {
    for (const { sessionId } of store.list({ all: true })) {
      if (tailed.has(sessionId)) continue;
      attempt('reading a transcript', () => store.refreshTranscript(sessionId));
      if (typeof store.get(sessionId)?.transcriptPath === 'string') tailed.add(sessionId);   // no path yet: the transcript is not there to be read
    }
  }

  /**
   * Reads again the transcript of every working session whose file is not the size the store has read it to, for the events that never
   * came. A stat each and nothing more when nothing has grown: the store reads only what was appended, and only here is it asked to.
   */
  function tailGrown(): void {
    for (const { sessionId, state, transcriptPath, transcriptBytes } of store.list({ all: true })) {
      if (state !== 'working' || transcriptPath === null) continue;
      let size: number;
      try {
        size = statSync(transcriptPath).size;
      } catch {
        continue;   // not there (yet, or any more): nothing to read
      }
      if (size !== transcriptBytes) attempt('reading a transcript', () => store.refreshTranscript(sessionId));
    }
  }

  async function refreshSessionsAndTail(): Promise<void> {
    try {
      await store.refreshSessions();
      if (!stopped) {
        tailNew();
        tailGrown();
      }
    } catch (error) {
      report('refreshing the sessions', error);
    }
  }

  /** Runs `run` once the path has been quiet for the debounce time. */
  function schedule(path: string, step: string, run: () => void): void {
    clearTimeout(timers.get(path));
    const timer = setTimeout(() => {
      timers.delete(path);
      if (!stopped) attempt(step, run);
    }, debounceMs);
    timer.unref();
    timers.set(path, timer);
  }

  function onFile(root: Root, event: 'add' | 'change' | 'unlink', path: string): void {
    if (stopped || !matters(root, path)) return;
    switch (root) {
      case 'sessions':
        schedule(path, 'refreshing the sessions', () => void refreshSessionsAndTail());
        break;
      case 'jobs':
        schedule(path, 'refreshing the jobs', () => store.refreshJobs());
        break;
      case 'projects':
        // A transcript that is removed has nothing more to read.
        if (event === 'unlink') break;
        schedule(path, 'reading a transcript', () => {
          const sessionId = sessionOf(path);
          if (sessionId !== null) store.refreshTranscript(sessionId);
        });
        break;
      case 'statusline':
        // A file that is removed is read too: the store finds it gone, and the session goes back to the config's window.
        schedule(path, 'reading a statusline file', () => {
          const sessionId = statuslineSession(basename(path));
          if (sessionId !== null) store.refreshStatusline(sessionId);
        });
        break;
      case 'glossary':
      case 'kb':
        schedule(path, `reloading the ${root}`, () => reloadable[root]?.reload());
        break;
    }
  }

  function startRoot(root: Root): Promise<void> {
    try {
      // chokidar is asked for the files that are there at the start too (ignoreInitial would also drop a file written right after this
      // call, before its first scan gets to it), and each add or change is told by the file's modification time: if it is from before
      // this moment the file was not touched since, and it is not news. The comparison is in milliseconds: a file written in the same
      // millisecond as this call is taken as news, which costs one refresh of a transcript.
      const since = Date.now();
      const news = (event: 'add' | 'change', path: string, stats?: Stats): void => {
        if (stats === undefined || stats.mtimeMs >= since) onFile(root, event, path);
      };
      const watcher = watch(dirs[root], {
        depth: DEPTH[root],
        alwaysStat: true,
        ignored: (path, stats) => stats?.isFile() === true && !matters(root, path),
      });
      watchers.set(root, watcher);
      watcher.on('add', (path, stats) => news('add', path, stats));
      watcher.on('change', (path, stats) => news('change', path, stats));
      watcher.on('unlink', (path) => onFile(root, 'unlink', path));
      watcher.on('error', (error) => report(`watching ${dirs[root]}`, error));
      return new Promise<void>((resolve) => {
        watcher.once('ready', () => resolve());
        watcher.once('error', () => resolve());
      });
    } catch (error) {
      report(`watching ${dirs[root]}`, error);
      return Promise.resolve();
    }
  }

  // A directory that does not exist yet is not watched: chokidar 6 measures `depth` from the nearest directory that does exist when it
  // is given one that does not, so everything below such a directory is out of reach once it appears. The poll starts the watcher when
  // the directory is there. What was in it by then is not an event; the jobs and the statusline files are read once, the sessions and
  // transcripts by the poll.
  let polling = false;
  async function poll(): Promise<void> {
    if (polling || stopped) return;
    polling = true;
    try {
      for (const root of roots) {
        if (watchers.has(root) || !existsSync(dirs[root])) continue;
        void startRoot(root);
        if (root === 'jobs') attempt('refreshing the jobs', () => store.refreshJobs());
        if (root === 'statusline') attempt('reading the statusline files', () => store.refreshStatuslines());
      }
      await refreshSessionsAndTail();
    } finally {
      polling = false;
    }
  }

  const interval = setInterval(() => void poll(), pollMs);
  interval.unref();
  const started = roots.filter((root) => existsSync(dirs[root])).map((root) => startRoot(root));
  const armed = Promise.all(started).then(() => new Promise<void>((resolve) => setTimeout(resolve, ARM_MS)));
  const ready = Promise.race([armed, stoppedSignal]);

  let closing: Promise<void> | null = null;
  const stop = (): Promise<void> =>
    (closing ??= (async () => {
      stopped = true;
      signalStopped();
      clearInterval(interval);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      await Promise.all([...watchers.values()].map((watcher) => watcher.close().catch(() => undefined)));
    })());
  return Object.assign(stop, { ready });
}
