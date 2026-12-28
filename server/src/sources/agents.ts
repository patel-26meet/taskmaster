import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isRecord, millisOr, textOrEmpty, textOrNull } from '../util/values';

// One row of `claude agents --json --all`. Interactive rows carry no `id` and no `state`; background rows may
// omit `pid` or `status`; `waitingFor` appears only while a session waits. Those fields are null when absent
// (never undefined); name and cwd default to '' and startedAt to 0.
export interface AgentsEntry {
  id: string | null;   // 8-char short id, what `claude stop|rm|attach <id>` take
  sessionId: string;
  name: string;
  cwd: string;
  pid: number | null;
  startedAt: number;   // ms since epoch, 0 when the CLI gave nothing usable
  kind: 'interactive' | 'background';
  state: 'working' | 'blocked' | 'done' | 'failed' | 'stopped' | string | null;
  status: 'busy' | 'waiting' | 'idle' | string | null;
  waitingFor: string | null;   // "permission prompt", "input needed", "dialog open", ...
}

// The shape of `promisify(execFile)` that runAgentsJson relies on, narrowed so tests can inject a plain function.
type ExecFile = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; encoding: 'utf8'; killSignal: 'SIGKILL' },
) => Promise<{ stdout: string }>;

const execFileAsync: ExecFile = promisify(execFile);

function toPid(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** ms since epoch from a number or an ISO-dated string; 0 (nothing usable) for anything else. */
function toMillis(value: unknown): number {
  return millisOr(value, 0);
}

function toEntry(row: unknown): AgentsEntry | null {
  if (!isRecord(row)) return null;
  const sessionId = textOrNull(row.sessionId);
  if (sessionId === null) return null;
  return {
    id: textOrNull(row.id),
    sessionId,
    name: textOrEmpty(row.name),
    cwd: textOrEmpty(row.cwd),
    pid: toPid(row.pid),
    startedAt: toMillis(row.startedAt),
    kind: row.kind === 'background' ? 'background' : 'interactive',
    state: textOrNull(row.state),
    status: textOrNull(row.status),
    waitingFor: textOrNull(row.waitingFor),
  };
}

/** The rows of `claude agents --json` output. Throws when the text is not JSON, or is JSON but not an array. */
function parseRows(text: string): unknown[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error('`claude agents --json` did not print a JSON array');
  return data;
}

/** One entry per row that is a session; unknown keys are dropped and rows without a sessionId are skipped. */
function toEntries(rows: unknown[]): AgentsEntry[] {
  const entries: AgentsEntry[] = [];
  for (const row of rows) {
    const entry = toEntry(row);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Tolerant: text that is not a JSON array gives [], unknown keys are dropped, rows without a sessionId are skipped. */
export function parseAgentsJson(text: string): AgentsEntry[] {
  let rows: unknown[];
  try {
    rows = parseRows(text);
  } catch {
    return [];
  }
  return toEntries(rows);
}

/**
 * Runs `claude agents --json --all` and returns its sessions. Rejects when it cannot get them: a missing binary, a non-zero
 * exit, the 5 s timeout, or output that is not a JSON array. A clean exit with `[]` is a real answer ("no sessions") and
 * resolves as []. The session store logs a rejection once and keeps what it knew from the last good poll, so a failure never
 * looks like "every session is gone". The timeout kills with SIGKILL, because a hung `claude` can ignore the default SIGTERM
 * and leave this promise pending.
 */
export async function runAgentsJsonStrict(exec: ExecFile = execFileAsync): Promise<AgentsEntry[]> {
  const { stdout } = await exec('claude', ['agents', '--json', '--all'], {
    timeout: 5_000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
    killSignal: 'SIGKILL',
  });
  return toEntries(parseRows(stdout));
}

/** The same, but it never rejects: every failure of `runAgentsJsonStrict` gives []. */
export async function runAgentsJson(exec: ExecFile = execFileAsync): Promise<AgentsEntry[]> {
  try {
    return await runAgentsJsonStrict(exec);
  } catch {
    return [];
  }
}
