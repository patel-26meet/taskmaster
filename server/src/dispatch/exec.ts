import { execFile, spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ExecOptions { cwd: string; timeoutMs: number; input?: string; signal?: AbortSignal; }
export type Exec = (file: string, args: string[], opts: ExecOptions) => Promise<{ stdout: string; stderr: string; code: number; timedOut?: boolean }>;
export type Spawn = (file: string, args: string[], opts: { cwd: string; logFile: string }) => { pid: number };

export const realExec: Exec = (file, args, opts) =>
  new Promise((resolve) => {
    const child = execFile(file, args, { cwd: opts.cwd, timeout: opts.timeoutMs, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...(opts.signal === undefined ? {} : { signal: opts.signal }) }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      resolve({ stdout, stderr: error !== null && stderr === '' ? error.message : stderr, code, timedOut: error !== null && error.killed === true && opts.signal?.aborted !== true });
    });
    if (opts.input !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(opts.input);
    }
  });

/** Stdout and stderr of the detached child share one log file; the child outlives the server. */
export const realSpawn: Spawn = (file, args, opts) => {
  mkdirSync(dirname(opts.logFile), { recursive: true });
  const fd = openSync(opts.logFile, 'a');
  try {
    const child = spawn(file, args, { cwd: opts.cwd, detached: true, stdio: ['ignore', fd, fd] });
    child.on('error', () => {});
    child.unref();
    if (child.pid === undefined) throw new Error(`could not start ${file}`);
    return { pid: child.pid };
  } finally {
    closeSync(fd);
  }
};

/** Cursor is spawned detached, so it leads its own group; a pid that leads none still gets the signal. */
export function killGroup(pid: number, signal: NodeJS.Signals, kill: (pid: number, signal: NodeJS.Signals) => void = process.kill): void {
  if (pid <= 0) return;
  try {
    kill(-pid, signal);
  } catch {
    try { kill(pid, signal); } catch { /* already gone */ }
  }
}

export function isAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
