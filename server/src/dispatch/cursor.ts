import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Dispatch, TranscriptRow } from '@taskmaster/shared';
import type { Exec, Spawn } from './exec';

export function cursorArgs(opts: { model: string | null; chatId: string | null; prompt: string; addDirs: string[] }): string[] {
  return [
    '-p', '--output-format', 'stream-json', '--force',
    ...(opts.model ? ['--model', opts.model] : []),
    ...(opts.chatId ? ['--resume', opts.chatId] : []),
    ...opts.addDirs.flatMap((p) => ['--add-dir', p]),
    '--', opts.prompt,
  ];
}

export const cursorTmuxName = (dispatchId: string, n: number): string => `wb-${dispatchId}-${String(n)}`;

export function cursorTerminalArgs(opts: { bin: string; name: string; cwd: string; model: string | null; chatId: string | null; addDirs: string[] }): string[] {
  return [
    'new-session', '-d', '-s', opts.name, '-c', opts.cwd, '-x', '200', '-y', '50', '--', opts.bin, '--trust',
    ...(opts.model ? ['--model', opts.model] : []),
    ...(opts.chatId ? ['--resume', opts.chatId] : []),
    ...opts.addDirs.flatMap((p) => ['--add-dir', p]),
  ];
}

const PASTE_TO_ENTER_MS = 300;

export const cursorAddDirs = (d: Pick<Dispatch, 'extraRepos'>): string[] => d.extraRepos.map((e) => e.worktree ?? e.repoDir);

export interface CursorLog {
  rows: TranscriptRow[]; chatId: string | null; result: { ok: boolean; text: string | null } | null;
  errorText: string | null; bytes: number; lines: Record<string, unknown>[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function messageText(line: Record<string, unknown>): string {
  const content = isObj(line.message) ? line.message.content : null;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (isObj(c) ? str(c.text) ?? '' : '')).filter((t) => t !== '').join('');
}

export function readCursorLog(text: string): CursorLog {
  const log: CursorLog = { rows: [], chatId: null, result: null, errorText: null, bytes: 0, lines: [] };
  const errors: string[] = [];
  const parts = text.split('\n');
  const tail = parts.pop() ?? '';
  const complete = parts.map((l) => ({ l, last: false }));
  if (tail !== '') complete.push({ l: tail, last: true });
  for (const { l, last } of complete) {
    let obj: unknown;
    let parsed = true;
    try { obj = JSON.parse(l); } catch { parsed = false; }
    if (last && !(parsed && isObj(obj))) break;
    log.bytes += Buffer.byteLength(l) + (last ? 0 : 1);
    if (l.trim() === '') continue;
    if (!parsed || !isObj(obj)) { errors.push(l); continue; }
    log.lines.push(obj);
    log.chatId ??= str(obj.session_id);
    const at = typeof obj.timestamp_ms === 'number' ? obj.timestamp_ms : 0;
    if (obj.type === 'user' || obj.type === 'assistant') {
      log.rows.push({ at, role: obj.type, text: messageText(obj), uuid: null });
    } else if (obj.type === 'tool_call' && obj.subtype === 'completed' && isObj(obj.tool_call)) {
      const name = Object.keys(obj.tool_call).find((k) => isObj((obj.tool_call as Record<string, unknown>)[k])) ?? 'tool';
      const body = (obj.tool_call as Record<string, unknown>)[name];
      const res = isObj(body) && isObj(body.result) ? body.result : {};
      const outcome = 'rejected' in res ? 'rejected' : 'success' in res ? 'success' : 'unknown';
      const id = str(obj.call_id) ?? '';
      log.rows.push({
        at, role: 'tool', text: `${name}: ${outcome}`, tool: { name, summary: outcome, id },
        result: { forToolUseId: id, summary: outcome, isError: outcome === 'rejected' }, uuid: null,
      });
    } else if (obj.type === 'result') {
      log.result = { ok: obj.subtype === 'success' && obj.is_error !== true, text: str(obj.result) };
    }
  }
  log.errorText = errors.length > 0 ? errors.join('\n') : null;
  return log;
}

export interface CursorRunnerDeps { spawn: Spawn; exec: Exec; bin: string; model: string | null; logDir: string; chatsDir?: string; now?: () => number; sleep?: (ms: number) => Promise<void> }

export class CursorRunner {
  constructor(private readonly deps: CursorRunnerDeps) {}

  async installed(): Promise<boolean> {
    try {
      const r = await this.deps.exec(this.deps.bin, ['--version'], { cwd: process.cwd(), timeoutMs: 5000 });
      return r.code === 0;
    } catch {
      return false;
    }
  }

  start(d: Dispatch, n: number, prompt: string, chatId: string | null): { pid: number; logFile: string } {
    if (d.worktree === null) throw new Error('cursor needs a worktree');
    const logFile = join(this.deps.logDir, d.id, `run-${n}.jsonl`);
    const { pid } = this.deps.spawn(this.deps.bin, cursorArgs({ model: this.deps.model, chatId, prompt, addDirs: cursorAddDirs(d) }), { cwd: d.worktree, logFile });
    return { pid, logFile };
  }

  async startTerminal(d: Dispatch, n: number, prompt: string, chatId: string | null): Promise<{ tmux: string }> {
    if (d.worktree === null) throw new Error('cursor needs a worktree');
    const name = cursorTmuxName(d.id, n);
    const args = cursorTerminalArgs({ bin: this.deps.bin, name, cwd: d.worktree, model: this.deps.model, chatId, addDirs: cursorAddDirs(d) });
    const made = await this.deps.exec('tmux', args, { cwd: d.worktree, timeoutMs: 15_000 });
    if (made.code !== 0) throw new Error(`tmux could not start cursor: ${made.stderr.trim()}`);
    await this.deps.exec('tmux', ['set-option', '-t', `=${name}:`, 'status', 'off'], { cwd: d.worktree, timeoutMs: 5000 });
    try {
      await this.sendPrompt(name, prompt);
    } catch (e) {
      await this.kill(name);
      throw e;
    }
    return { tmux: name };
  }

  /** Pastes the prompt through a tmux buffer so its size and a leading dash are no argv problem. */
  async sendPrompt(tmux: string, prompt: string): Promise<void> {
    const run = (args: string[]) => this.deps.exec('tmux', args, { cwd: process.cwd(), timeoutMs: 15_000 });
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    let last: string | null = null;
    for (let waited = 0; waited <= 10_000; waited += 500) {
      const pane = (await run(['capture-pane', '-p', '-t', `=${tmux}:`])).stdout;
      if (pane.trim() !== '' && pane === last) break;
      last = pane;
      await sleep(500);
    }
    const file = join(this.deps.logDir, `prompt-${tmux}.txt`);
    mkdirSync(this.deps.logDir, { recursive: true });
    writeFileSync(file, prompt);
    try {
      const loaded = await run(['load-buffer', '-b', tmux, file]);
      if (loaded.code !== 0) throw new Error(`tmux could not load the prompt: ${loaded.stderr.trim()}`);
      const pasted = await run(['paste-buffer', '-p', '-d', '-b', tmux, '-t', `=${tmux}:`]);
      if (pasted.code !== 0) throw new Error(`tmux could not paste the prompt: ${pasted.stderr.trim()}`);
      await sleep(PASTE_TO_ENTER_MS);
      await run(['send-keys', '-t', `=${tmux}:`, 'Enter']);
    } finally {
      rmSync(file, { force: true });
    }
  }

  async alive(tmux: string): Promise<boolean> {
    try {
      return (await this.deps.exec('tmux', ['has-session', '-t', `=${tmux}`], { cwd: process.cwd(), timeoutMs: 5000 })).code === 0;
    } catch {
      return false;
    }
  }

  async kill(tmux: string): Promise<void> {
    await this.deps.exec('tmux', ['kill-session', '-t', `=${tmux}`], { cwd: process.cwd(), timeoutMs: 5000 });
  }

  /** Cursor keeps each chat under chats/<hash>/<chatId>/meta.json with its cwd and creation time; the newest one for this cwd since the run began is the run's chat. */
  chatIdFor(cwd: string, since: number): string | null {
    const root = this.deps.chatsDir ?? join(homedir(), '.cursor', 'chats');
    if (!existsSync(root)) return null;
    let best: { id: string; at: number } | null = null;
    for (const hash of readdirSync(root)) {
      let ids: string[];
      try { ids = readdirSync(join(root, hash)); } catch { continue; }
      for (const id of ids) {
        try {
          const meta: unknown = JSON.parse(readFileSync(join(root, hash, id, 'meta.json'), 'utf8'));
          if (!isObj(meta) || meta.cwd !== cwd || typeof meta.createdAtMs !== 'number' || meta.createdAtMs < since) continue;
          if (best === null || meta.createdAtMs > best.at) best = { id, at: meta.createdAtMs };
        } catch { continue; }
      }
    }
    return best?.id ?? null;
  }
}
