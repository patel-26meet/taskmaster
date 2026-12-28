import { execFile } from 'node:child_process';
import type { SessionSummary } from '@taskmaster/shared';

const OSASCRIPT_TIMEOUT_MS = 5000;
const PS_TIMEOUT_MS = 2000;
const MAX_LEVELS = 10;

type Run = (cmd: string, args: string[]) => Promise<string>;
type Osascript = (args: string[]) => Promise<string>;

const runFile: Run = (cmd, args) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: PS_TIMEOUT_MS }, (error, stdout) => (error === null ? resolve(stdout) : reject(error)));
  });
const runOsascript: Osascript = (args) =>
  new Promise((resolve, reject) => {
    execFile('osascript', args, { encoding: 'utf8', timeout: OSASCRIPT_TIMEOUT_MS }, (error, stdout) => (error === null ? resolve(stdout) : reject(error)));
  });

/** The tty device of a process (`/dev/ttys004`), or null when it has none or ps fails. */
export async function ttyOf(pid: number, run: Run = runFile): Promise<string | null> {
  try {
    const tty = (await run('ps', ['-o', 'tty=', '-p', String(pid)])).trim();
    return /^[\w]+$/.test(tty) && tty !== '??' ? `/dev/${tty}` : null;
  } catch {
    return null;
  }
}

/** The Terminal.app tab whose tty is the first argument is brought to the front; "missing" when no tab has it. */
export function focusScript(): string {
  return `on run argv
  set want to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if tty of t is want then
          set selected of t to true
          set index of w to 1
          activate
          return "ok"
        end if
      end repeat
    end repeat
    return "missing"
  end tell
end run`;
}

/** Telling a Terminal that is not running to do anything would launch it. */
async function terminalRunning(run: Run): Promise<boolean> {
  try {
    await run('pgrep', ['-x', 'Terminal']);
    return true;
  } catch {
    return false;
  }
}

function isVsCodeComm(comm: string): boolean {
  const name = comm.slice(comm.lastIndexOf('/') + 1);
  return name === 'Code' || name.startsWith('Code Helper') || (name === 'Electron' && comm.includes('Visual Studio Code'));
}

/** True when a process above `pid` (up to 10 levels) is VS Code. */
export async function isUnderVsCode(pid: number, run: Run = runFile): Promise<boolean> {
  let current = pid;
  for (let level = 0; level < MAX_LEVELS; level += 1) {
    let line: string;
    try {
      line = (await run('ps', ['-o', 'ppid=,comm=', '-p', String(current)])).trim();
    } catch {
      return false;
    }
    const match = /^(\d+)\s+(.*)$/.exec(line);
    if (match === null) return false;
    const parent = Number(match[1]);
    if (isVsCodeComm(match[2] ?? '')) return true;
    if (parent <= 1 || parent === current) return false;
    current = parent;
  }
  return false;
}

/** Brings the session's terminal forward: its Terminal.app tab, else VS Code, else only the command that resumes it. */
export async function focusSession(summary: SessionSummary, deps: { run?: Run; osascript?: Osascript } = {}): Promise<{ focused: boolean; fallback: string | null }> {
  const run = deps.run ?? runFile;
  const osascript = deps.osascript ?? runOsascript;
  const fallback = `claude --resume ${summary.sessionId}`;
  if (summary.kind === 'background' && summary.agentsId !== null) return { focused: false, fallback: `claude attach ${summary.agentsId}` };
  if (summary.pid === null || !summary.alive) return { focused: false, fallback };
  const tty = await ttyOf(summary.pid, run);
  if (tty !== null && (await terminalRunning(run))) {
    try {
      if ((await osascript(['-e', focusScript(), tty])).trim() === 'ok') return { focused: true, fallback: null };
    } catch {
      // a tab that cannot be asked is a tab that is missing
    }
  }
  if (await isUnderVsCode(summary.pid, run)) {
    try {
      await run('open', ['-a', 'Visual Studio Code']);
      return { focused: true, fallback };
    } catch {
      // VS Code could not be opened: the command is all that is left
    }
  }
  return { focused: false, fallback };
}
