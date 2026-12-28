import type { Pty, SpawnPty } from './pty';

export type TermTarget =
  | { kind: 'claude'; agentsId: string; cwd: string }
  | { kind: 'cursor'; tmux: string; cwd: string };

export type TermServerMsg =
  | { t: 'data'; d: string }
  | { t: 'exit'; code: number }
  | { t: 'switched'; reason: string }
  | { t: 'error'; text: string };

export interface TermClient { send(m: TermServerMsg): void }

export function targetArgv(t: TermTarget): [file: string, args: string[]] {
  return t.kind === 'claude' ? ['claude', ['attach', t.agentsId]] : ['tmux', ['attach-session', '-t', t.tmux]];
}

export interface TerminalHubDeps {
  spawn: SpawnPty;
  now?: () => number;
  idleMs?: number;
  bufferBytes?: number;
  redrawGapMs?: number;
}

interface Session {
  pty: Pty;
  target: TermTarget;
  clients: TermClient[];
  owner: TermClient | null;
  size: { cols: number; rows: number } | null;
  wanted: Map<TermClient, { cols: number; rows: number }>;
  buffer: string;
  trimmed: boolean;
  idle: ReturnType<typeof setTimeout> | null;
  redraw: ReturnType<typeof setTimeout> | null;
  firstData: Array<() => void>;
}

const DEFAULT_SIZE = { cols: 80, rows: 24 };
const COLD_TYPE_WAIT_MS = 1500;
const PASTE_TO_ENTER_MS = 50;
// Measured on claude attach: 20 ms repaints nothing, 60 ms repaints all.
const REDRAW_GAP_MS = 100;

export class TerminalHub {
  private readonly sessions = new Map<string, Session>();
  private readonly idleMs: number;
  private readonly bufferBytes: number;
  private readonly redrawGapMs: number;

  constructor(private readonly deps: TerminalHubDeps) {
    this.idleMs = deps.idleMs ?? 30_000;
    this.bufferBytes = deps.bufferBytes ?? 256 * 1024;
    this.redrawGapMs = deps.redrawGapMs ?? REDRAW_GAP_MS;
  }

  /** `size` is what the client measured: a terminal spawned for this join starts at it, so it paints once. */
  join(key: string, target: TermTarget, client: TermClient, size: Session['size'] = null): void {
    const s = this.sessions.get(key) ?? this.open(key, target, [client], size);
    if (!s) return;
    this.clearIdle(s);
    // A fresh attach draws at the session's last size until a resize reaches it; the nudge waits for its first output,
    // because a resize before the program is up is only ever seen as its starting size.
    if (s.clients.includes(client)) {
      s.firstData.push(() => this.redraw(key, s));
      return;
    }
    s.clients.push(client);
    s.owner ??= client;
    // A trimmed buffer starts in the middle of a TUI's cell updates: replaying it paints fragments.
    if (!s.trimmed && s.buffer) client.send({ t: 'data', d: s.buffer });
    this.redraw(key, s);
  }

  // One column narrower, then back after a pause: resized back at once, the program never sees a new size and repaints nothing.
  private redraw(key: string, s: Session): void {
    if (s.redraw) return;
    const { cols, rows } = s.size ?? DEFAULT_SIZE;
    s.pty.resize(cols - 1, rows);
    s.redraw = setTimeout(() => {
      s.redraw = null;
      if (this.sessions.get(key) !== s) return;
      const now = s.size ?? DEFAULT_SIZE;
      s.pty.resize(now.cols, now.rows);
    }, this.redrawGapMs);
    s.redraw.unref();
  }

  leave(key: string, client: TermClient): void {
    const s = this.sessions.get(key);
    if (!s) return;
    s.clients = s.clients.filter((c) => c !== client);
    s.wanted.delete(client);
    if (s.owner === client) this.own(s, s.clients[0] ?? null);
    if (s.clients.length === 0) this.armIdle(key, s);
  }

  input(key: string, client: TermClient, data: string): void {
    const s = this.sessions.get(key);
    if (!s || !s.clients.includes(client)) return;
    this.own(s, client);
    s.pty.write(data);
  }

  resize(key: string, client: TermClient, cols: number, rows: number): void {
    const s = this.sessions.get(key);
    if (!s || !s.clients.includes(client)) return;
    s.wanted.set(client, { cols, rows });
    if (s.owner === client) this.apply(s, { cols, rows });
  }

  private own(s: Session, client: TermClient | null): void {
    if (s.owner === client) return;
    s.owner = client;
    const want = client === null ? undefined : s.wanted.get(client);
    if (want) this.apply(s, want);
  }

  private apply(s: Session, size: { cols: number; rows: number }): void {
    if (s.size?.cols === size.cols && s.size.rows === size.rows) return;
    s.size = size;
    s.pty.resize(size.cols, size.rows);
  }

  async type(key: string, target: TermTarget, text: string): Promise<void> {
    const existing = this.sessions.get(key);
    const s = existing ?? this.open(key, target, []);
    if (!s) throw new Error('could not open the terminal');
    this.clearIdle(s);
    if (!existing) await this.waitForFirstData(s);
    if (this.sessions.get(key) !== s) throw new Error('the terminal closed before the text was typed');
    s.pty.write(`\x1b[200~${text}\x1b[201~`);
    await sleep(PASTE_TO_ENTER_MS);
    if (this.sessions.get(key) !== s) throw new Error('the terminal closed before the text was sent');
    s.pty.write('\r');
    if (s.clients.length === 0) this.armIdle(key, s);
  }

  retarget(key: string, target: TermTarget, reason: string): void {
    const old = this.sessions.get(key);
    if (!old) return;
    this.sessions.delete(key);
    this.clearIdle(old);
    old.pty.kill();
    for (const c of old.clients) c.send({ t: 'switched', reason });
    const s = this.open(key, target, old.clients, old.size);
    if (!s) return;
    s.owner = old.owner;
    s.wanted = old.wanted;
    if (s.clients.length === 0) this.armIdle(key, s);
  }

  closeAll(): void {
    for (const key of [...this.sessions.keys()]) this.close(key);
  }

  close(key: string): void {
    const s = this.sessions.get(key);
    if (!s) return;
    this.sessions.delete(key);
    this.clearIdle(s);
    s.pty.kill();
    for (const c of s.clients) c.send({ t: 'exit', code: 0 });
  }

  private open(key: string, target: TermTarget, clients: TermClient[], size: Session['size'] = null): Session | null {
    const [file, args] = targetArgv(target);
    let pty: Pty;
    try {
      pty = this.deps.spawn(file, args, { cwd: target.cwd, ...(size ?? DEFAULT_SIZE) });
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      for (const c of clients) c.send({ t: 'error', text });
      return null;
    }
    const s: Session = { pty, target, clients: [...clients], owner: clients[0] ?? null, size, wanted: new Map(), buffer: '', trimmed: false, idle: null, redraw: null, firstData: [] };
    this.sessions.set(key, s);
    pty.onData((d) => this.onData(s, d));
    pty.onExit((code) => {
      if (this.sessions.get(key) !== s) return;
      this.sessions.delete(key);
      this.clearIdle(s);
      for (const c of s.clients) c.send({ t: 'exit', code });
    });
    return s;
  }

  private onData(s: Session, d: string): void {
    s.firstData.splice(0).forEach((f) => f());
    s.buffer += d;
    if (s.buffer.length > this.bufferBytes) {
      s.buffer = s.buffer.slice(s.buffer.length - this.bufferBytes);
      s.trimmed = true;
    }
    for (const c of s.clients) c.send({ t: 'data', d });
  }

  private waitForFirstData(s: Session): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, COLD_TYPE_WAIT_MS);
      s.firstData.push(() => { clearTimeout(timer); resolve(); });
    });
  }

  private armIdle(key: string, s: Session): void {
    this.clearIdle(s);
    s.idle = setTimeout(() => {
      if (this.sessions.get(key) !== s) return;
      this.close(key);
    }, this.idleMs);
    s.idle.unref();
  }

  private clearIdle(s: Session): void {
    if (s.idle) clearTimeout(s.idle);
    s.idle = null;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
