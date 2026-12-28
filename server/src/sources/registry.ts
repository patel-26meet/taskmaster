import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, numberOrZero, textOrEmpty } from '../util/values';

// ~/.claude/sessions/<pid>.json. Undocumented, so it is only a fallback list and a cheap change signal.
// The directory also holds <pid>.<hex>.key files (they carry a peer token); only *.json is ever opened.
export interface RegistryEntry {
  pid: number;   // 0 when the file carries no usable pid
  sessionId: string;
  cwd: string;
  startedAt: number;
  updatedAt: number;
  kind: 'interactive' | 'bg';   // raw registry spelling; the store normalises 'bg' to 'background'
  name: string;
  status: string;
  version: string;
}

function toEntry(data: unknown): RegistryEntry | null {
  if (!isRecord(data)) return null;
  const { sessionId } = data;
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  return {
    pid: typeof data.pid === 'number' && Number.isInteger(data.pid) && data.pid > 0 ? data.pid : 0,
    sessionId,
    cwd: textOrEmpty(data.cwd),
    startedAt: numberOrZero(data.startedAt),
    updatedAt: numberOrZero(data.updatedAt),
    kind: data.kind === 'bg' ? 'bg' : 'interactive',
    name: textOrEmpty(data.name),
    status: textOrEmpty(data.status),
    version: textOrEmpty(data.version),
  };
}

/** Reads every *.json file in `dir`. A missing directory gives []; unreadable files and files without a sessionId are skipped. */
export function readRegistry(dir: string): RegistryEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const entries: RegistryEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let entry: RegistryEntry | null;
    try {
      entry = toEntry(JSON.parse(readFileSync(join(dir, name), 'utf8')));
    } catch {
      continue;
    }
    if (entry) entries.push(entry);
  }
  return entries;
}

/** True when a process with this pid exists. EPERM means it exists but belongs to someone else, so it still counts. */
export function isPidAlive(pid: number): boolean {
  // process.kill(0, 0) and process.kill(-n, 0) address process groups and would report "alive".
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
