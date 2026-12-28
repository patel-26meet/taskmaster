import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAlive } from '../dispatch/exec';
import { isRecord } from '../util/values';

export const LOCK_FILE = 'run.lock';

/** The pid that holds the lock in `dir` while it is alive, else null. */
export function lockHolder(dir: string, alive: (pid: number) => boolean = isAlive): number | null {
  try {
    const held: unknown = JSON.parse(readFileSync(join(dir, LOCK_FILE), 'utf8'));
    const pid = isRecord(held) && typeof held.pid === 'number' ? held.pid : 0;
    return pid !== process.pid && alive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** Takes the lock of a pass: the release function, or null when another live process holds it. */
export function takeRunLock(dir: string, alive: (pid: number) => boolean = isAlive): (() => void) | null {
  if (lockHolder(dir, alive) !== null) return null;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ pid: process.pid, started: Date.now() }));
  return () => rmSync(join(dir, LOCK_FILE), { force: true });
}
