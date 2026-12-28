import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalHub, targetArgv, type TermClient, type TermServerMsg, type TermTarget } from '../../src/term/hub';
import type { Pty, SpawnPty } from '../../src/term/pty';

class FakePty implements Pty {
  writes: string[] = [];
  resizes: string[] = [];
  killed = false;
  private data: Array<(s: string) => void> = [];
  private exit: Array<(c: number) => void> = [];
  constructor(readonly file: string, readonly args: string[], readonly size: { cols: number; rows: number }) {}
  onData(cb: (s: string) => void) { this.data.push(cb); }
  onExit(cb: (c: number) => void) { this.exit.push(cb); }
  write(s: string) { this.writes.push(s); }
  resize(c: number, r: number) { this.resizes.push(`${c}x${r}`); }
  kill() { this.killed = true; }
  emit(s: string) { this.data.forEach((cb) => cb(s)); }
  end(code: number) { this.exit.forEach((cb) => cb(code)); }
}

function setup(opts: { idleMs?: number; bufferBytes?: number } = {}) {
  const ptys: FakePty[] = [];
  const spawn: SpawnPty = (file, args, o) => {
    const p = new FakePty(file, args, o);
    ptys.push(p);
    return p;
  };
  return { ptys, hub: new TerminalHub({ spawn, ...opts }) };
}

function client() {
  const got: TermServerMsg[] = [];
  const c: TermClient = { send: (m) => got.push(m) };
  return { c, got };
}

const claude: TermTarget = { kind: 'claude', agentsId: 'abcd1234', cwd: '/w' };
const tmux: TermTarget = { kind: 'cursor', tmux: 'wb-x', cwd: '/w' };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('targetArgv', () => {
  it('maps both kinds to a fixed argv', () => {
    expect(targetArgv(claude)).toEqual(['claude', ['attach', 'abcd1234']]);
    expect(targetArgv(tmux)).toEqual(['tmux', ['attach-session', '-t', 'wb-x']]);
  });
});

describe('TerminalHub', () => {
  it('spawns one pty per key', () => {
    const { hub, ptys } = setup();
    hub.join('k', claude, client().c);
    hub.join('k', claude, client().c);
    expect(ptys).toHaveLength(1);
    expect([ptys[0]!.file, ptys[0]!.args]).toEqual(['claude', ['attach', 'abcd1234']]);
  });

  it('replays the buffer to a late client', () => {
    const { hub, ptys } = setup();
    hub.join('k', claude, client().c);
    ptys[0]!.emit('hello');
    const b = client();
    hub.join('k', claude, b.c);
    expect(b.got[0]).toEqual({ t: 'data', d: 'hello' });
  });

  it('fans live output to every client', () => {
    const { hub, ptys } = setup();
    const a = client();
    const b = client();
    hub.join('k', claude, a.c);
    hub.join('k', claude, b.c);
    ptys[0]!.emit('x');
    expect(a.got).toEqual([{ t: 'data', d: 'x' }]);
    expect(b.got).toEqual([{ t: 'data', d: 'x' }]);
  });

  it('replays nothing of a trimmed buffer: the repaint that follows draws the screen', () => {
    const { hub, ptys } = setup({ bufferBytes: 12 });
    hub.join('k', claude, client().c);
    ptys[0]!.emit('aaaa\nbbbb\ncccc\n');
    const b = client();
    hub.join('k', claude, b.c);
    expect(b.got).toEqual([]);
  });

  it('size follows the client that typed last, even when it never resized after', () => {
    const { hub, ptys } = setup();
    const a = client().c;
    const b = client().c;
    hub.join('k', claude, a);
    hub.join('k', claude, b);
    ptys[0]!.resizes.length = 0;
    hub.resize('k', a, 120, 40);
    hub.resize('k', b, 80, 24);
    expect(ptys[0]!.resizes).toEqual(['120x40']);
    hub.input('k', b, 'x');
    expect(ptys[0]!.resizes).toEqual(['120x40', '80x24']);
    hub.input('k', b, 'y');
    hub.resize('k', a, 100, 30);
    expect(ptys[0]!.resizes).toEqual(['120x40', '80x24']);
    hub.input('k', a, 'z');
    expect(ptys[0]!.resizes).toEqual(['120x40', '80x24', '100x30']);
    expect(ptys[0]!.writes).toEqual(['x', 'y', 'z']);
  });

  it('hands ownership to the earliest remaining client when the owner leaves', () => {
    const { hub, ptys } = setup();
    const a = client().c;
    const b = client().c;
    const c = client().c;
    hub.join('k', claude, a);
    hub.join('k', claude, b);
    hub.join('k', claude, c);
    ptys[0]!.resizes.length = 0;
    hub.leave('k', a);
    hub.resize('k', c, 90, 20);
    hub.resize('k', b, 70, 10);
    expect(ptys[0]!.resizes).toEqual(['70x10']);
  });

  it('re-sends the owner size when another client joins', () => {
    const { hub, ptys } = setup();
    const a = client().c;
    hub.join('k', claude, a);
    hub.resize('k', a, 120, 40);
    hub.join('k', claude, client().c);
    expect(ptys[0]!.resizes).toEqual(['120x40', '119x40']);
    vi.advanceTimersByTime(100);
    expect(ptys[0]!.resizes).toEqual(['120x40', '119x40', '120x40']);
  });

  it('a join during the pause adds no second shrink, and the size set meanwhile is the one restored', () => {
    const { hub, ptys } = setup();
    const a = client().c;
    hub.join('k', claude, a);
    hub.resize('k', a, 120, 40);
    hub.join('k', claude, client().c);
    hub.join('k', claude, client().c);
    hub.resize('k', a, 100, 30);
    vi.advanceTimersByTime(100);
    expect(ptys[0]!.resizes).toEqual(['120x40', '119x40', '100x30', '100x30']);
  });

  it('a new terminal is nudged once its first output arrives, so the session adopts its size', () => {
    const { hub, ptys } = setup();
    hub.join('k', claude, client().c, { cols: 150, rows: 45 });
    expect(ptys[0]!.resizes).toEqual([]);
    ptys[0]!.emit('first paint');
    expect(ptys[0]!.resizes).toEqual(['149x45']);
    vi.advanceTimersByTime(100);
    expect(ptys[0]!.resizes).toEqual(['149x45', '150x45']);
    ptys[0]!.emit('more');
    vi.advanceTimersByTime(100);
    expect(ptys[0]!.resizes).toEqual(['149x45', '150x45']);
  });

  it('nudges the default size on a second join when the owner never resized', () => {
    const { hub, ptys } = setup();
    hub.join('k', claude, client().c);
    hub.join('k', claude, client().c);
    vi.advanceTimersByTime(100);
    expect(ptys[0]!.resizes).toEqual(['79x24', '80x24']);
  });

  it('type wraps text in a bracketed paste and Enter', async () => {
    const { hub, ptys } = setup();
    hub.join('k', claude, client().c);
    const done = hub.type('k', claude, 'line1\nline2');
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(ptys[0]!.writes).toEqual(['\x1b[200~line1\nline2\x1b[201~', '\r']);
  });

  it('type opens a pty when none exists and kills it idleMs later', async () => {
    const { hub, ptys } = setup({ idleMs: 1000 });
    const done = hub.type('k', claude, 'hi');
    expect(ptys).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1499);
    expect(ptys[0]!.writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ptys[0]!.writes).toEqual(['\x1b[200~hi\x1b[201~']);
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(ptys[0]!.writes).toEqual(['\x1b[200~hi\x1b[201~', '\r']);
    vi.advanceTimersByTime(999);
    expect(ptys[0]!.killed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(ptys[0]!.killed).toBe(true);
  });

  it('cold type writes on the first output byte, then Enter after the gap', async () => {
    const { hub, ptys } = setup();
    const done = hub.type('k', claude, 'hi');
    await vi.advanceTimersByTimeAsync(500);
    expect(ptys[0]!.writes).toEqual([]);
    ptys[0]!.emit('ready');
    await vi.advanceTimersByTimeAsync(0);
    expect(ptys[0]!.writes).toEqual(['\x1b[200~hi\x1b[201~']);
    await vi.advanceTimersByTimeAsync(49);
    expect(ptys[0]!.writes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(ptys[0]!.writes).toEqual(['\x1b[200~hi\x1b[201~', '\r']);
  });

  it('kills the pty idleMs after the last client leaves, not before', () => {
    const { hub, ptys } = setup({ idleMs: 1000 });
    const a = client().c;
    const b = client().c;
    hub.join('k', claude, a);
    hub.join('k', claude, b);
    hub.leave('k', a);
    vi.advanceTimersByTime(5000);
    expect(ptys[0]!.killed).toBe(false);
    hub.leave('k', b);
    vi.advanceTimersByTime(999);
    expect(ptys[0]!.killed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(ptys[0]!.killed).toBe(true);
  });

  it('a join within the idle window keeps the pty', () => {
    const { hub, ptys } = setup({ idleMs: 1000 });
    const a = client().c;
    hub.join('k', claude, a);
    hub.leave('k', a);
    vi.advanceTimersByTime(500);
    hub.join('k', claude, client().c);
    vi.advanceTimersByTime(5000);
    expect(ptys).toHaveLength(1);
    expect(ptys[0]!.killed).toBe(false);
  });

  it('pty exit tells every client and frees the key', () => {
    const { hub, ptys } = setup();
    const a = client();
    const b = client();
    hub.join('k', claude, a.c);
    hub.join('k', claude, b.c);
    ptys[0]!.end(3);
    expect(a.got.at(-1)).toEqual({ t: 'exit', code: 3 });
    expect(b.got.at(-1)).toEqual({ t: 'exit', code: 3 });
    hub.join('k', claude, client().c);
    expect(ptys).toHaveLength(2);
  });

  it('retarget switches to tmux and says why', () => {
    const { hub, ptys } = setup();
    const a = client();
    hub.join('k', claude, a.c);
    hub.resize('k', a.c, 100, 30);
    hub.retarget('k', tmux, 'usageLimit');
    expect(ptys[0]!.killed).toBe(true);
    expect(a.got).toContainEqual({ t: 'switched', reason: 'usageLimit' });
    expect(ptys).toHaveLength(2);
    expect([ptys[1]!.file, ptys[1]!.args]).toEqual(['tmux', ['attach-session', '-t', 'wb-x']]);
    expect(ptys[1]!.size).toEqual({ cwd: '/w', cols: 100, rows: 30 });
    ptys[0]!.end(0);
    expect(a.got.some((m) => m.t === 'exit')).toBe(false);
  });

  it('close kills the pty, sends exit to its clients and drops the key', () => {
    const { hub, ptys } = setup();
    const a = client();
    hub.join('k', claude, a.c);
    hub.close('k');
    expect(ptys[0]!.killed).toBe(true);
    expect(a.got.filter((m) => m.t === 'exit')).toEqual([{ t: 'exit', code: 0 }]);
    hub.join('k', claude, client().c);
    expect(ptys).toHaveLength(2);
  });

  it('type throws when the pty dies while it waits for output', async () => {
    const { hub, ptys } = setup();
    const done = hub.type('k', claude, 'hi');
    const failed = expect(done).rejects.toThrow('closed');
    ptys[0]!.end(1);
    await vi.advanceTimersByTimeAsync(2000);
    await failed;
    expect(ptys[0]!.writes).toEqual([]);
  });

  it('type throws when the session is replaced between the paste and Enter', async () => {
    const { hub, ptys } = setup();
    hub.join('k', claude, client().c);
    const done = hub.type('k', claude, 'hi');
    const failed = expect(done).rejects.toThrow('closed');
    hub.retarget('k', tmux, 'x');
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    expect(ptys[0]!.writes).toEqual(['\x1b[200~hi\x1b[201~']);
  });

  it('closeAll kills every pty and idle timers do not hold the process', () => {
    const { hub, ptys } = setup({ idleMs: 1000 });
    const a = client();
    hub.join('k', claude, a.c);
    hub.join('j', tmux, client().c);
    hub.closeAll();
    expect(ptys.map((p) => p.killed)).toEqual([true, true]);
    expect(a.got.at(-1)).toEqual({ t: 'exit', code: 0 });
    const unrefs: Array<ReturnType<typeof vi.spyOn>> = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const t = real(...args);
      unrefs.push(vi.spyOn(t, 'unref'));
      return t;
    }) as typeof setTimeout);
    const c = client().c;
    hub.join('m', claude, c);
    hub.leave('m', c);
    expect(unrefs.some((u) => u.mock.calls.length > 0)).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(ptys.at(-1)!.killed).toBe(true);
  });

  it('tells the client when the spawn fails', () => {
    const hub = new TerminalHub({ spawn: () => { throw new Error('no claude'); } });
    const a = client();
    hub.join('k', claude, a.c);
    expect(a.got).toEqual([{ t: 'error', text: 'no claude' }]);
  });
});
