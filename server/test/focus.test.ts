import type { SessionSummary } from '@taskmaster/shared';
import { describe, expect, it, vi } from 'vitest';
import { focusScript, focusSession, isUnderVsCode, ttyOf } from '../src/focus';
import { blankSummary } from '../src/store/summary';

const session = (over: Partial<SessionSummary> = {}): SessionSummary => ({ ...blankSummary('s1'), pid: 100, alive: true, ...over });
const ps = (table: Record<string, string>) => async (cmd: string, args: string[]): Promise<string> => {
  const out = table[`${cmd} ${args.join(' ')}`];
  if (out === undefined) throw new Error('unexpected');
  return out;
};

describe('ttyOf', () => {
  it('turns a ps tty into a device path', async () => {
    expect(await ttyOf(100, ps({ 'ps -o tty= -p 100': 'ttys004\n' }))).toBe('/dev/ttys004');
  });
  it('is null for no terminal, an empty answer or a failed ps', async () => {
    expect(await ttyOf(100, ps({ 'ps -o tty= -p 100': '??\n' }))).toBeNull();
    expect(await ttyOf(100, ps({ 'ps -o tty= -p 100': '' }))).toBeNull();
    expect(await ttyOf(100, ps({}))).toBeNull();
  });
});

describe('isUnderVsCode', () => {
  const code = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
  it('is true when a parent is Code', async () => {
    const run = ps({ 'ps -o ppid=,comm= -p 100': '  90 claude\n', 'ps -o ppid=,comm= -p 90': '  80 /bin/zsh\n', 'ps -o ppid=,comm= -p 80': `  1 ${code}\n` });
    expect(await isUnderVsCode(100, run)).toBe(true);
  });
  it('is true for a Code Helper and for Electron under Visual Studio Code', async () => {
    expect(await isUnderVsCode(100, ps({ 'ps -o ppid=,comm= -p 100': '  1 /x/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)\n' }))).toBe(true);
    expect(await isUnderVsCode(100, ps({ 'ps -o ppid=,comm= -p 100': '  1 /Applications/Visual Studio Code.app/Contents/MacOS/Electron\n' }))).toBe(true);
  });
  it('is false for a chain of other programs, a cycle and a failed ps', async () => {
    expect(await isUnderVsCode(100, ps({ 'ps -o ppid=,comm= -p 100': '  90 claude\n', 'ps -o ppid=,comm= -p 90': '  1 /sbin/launchd\n', 'ps -o ppid=,comm= -p 1': '  0 /sbin/launchd\n' }))).toBe(false);
    expect(await isUnderVsCode(100, ps({ 'ps -o ppid=,comm= -p 100': '  100 claude\n' }))).toBe(false);
    expect(await isUnderVsCode(100, ps({}))).toBe(false);
  });
});

describe('focusScript', () => {
  it('selects the Terminal tab whose tty is the argument', () => {
    expect(focusScript()).toContain('tell application "Terminal"');
    expect(focusScript()).toContain('tty of t is want');
  });
});

describe('focusSession', () => {
  const fallback = 'claude --resume s1';
  const setup = (over: { tty?: string; osa?: string; vscode?: boolean; terminal?: boolean }) => {
    const calls: string[][] = [];
    const run = (cmd: string, args: string[]): Promise<string> => {
      calls.push([cmd, ...args]);
      if (cmd === 'pgrep' && over.terminal === false) return Promise.reject(new Error('exit 1'));
      return Promise.resolve(answer(cmd, args));
    };
    const answer = (cmd: string, args: string[]): string => {
      if (cmd === 'ps' && args[0] === '-o' && args[1] === 'tty=') return over.tty ?? 'ttys004';
      if (cmd === 'ps') return over.vscode === true ? '  1 /Applications/Visual Studio Code.app/Contents/MacOS/Code' : '  1 /sbin/launchd';
      return '';
    };
    const osascript = (args: string[]): Promise<string> => { calls.push(['osascript', ...args]); return Promise.resolve(over.osa ?? 'missing'); };
    return { calls, deps: { run, osascript } };
  };

  it('focuses the Terminal tab found by tty', async () => {
    const { calls, deps } = setup({ osa: 'ok\n' });
    expect(await focusSession(session(), deps)).toEqual({ focused: true, fallback: null });
    expect(calls.find((call) => call[0] === 'osascript')?.at(-1)).toBe('/dev/ttys004');
    expect(calls.some((call) => call[0] === 'open')).toBe(false);
  });

  it('opens VS Code when the tab is missing and the session runs under it', async () => {
    const { calls, deps } = setup({ vscode: true });
    expect(await focusSession(session(), deps)).toEqual({ focused: true, fallback });
    expect(calls).toContainEqual(['open', '-a', 'Visual Studio Code']);
  });

  it('gives only the fallback when neither applies, or there is no live pid', async () => {
    const { calls, deps } = setup({});
    expect(await focusSession(session(), deps)).toEqual({ focused: false, fallback });
    expect(calls.some((call) => call[0] === 'open')).toBe(false);
    const none = setup({});
    expect(await focusSession(session({ pid: null }), none.deps)).toEqual({ focused: false, fallback });
    expect(await focusSession(session({ alive: false }), none.deps)).toEqual({ focused: false, fallback });
    expect(none.calls).toEqual([]);
  });

  it('does not touch Terminal when it is not running', async () => {
    const { calls, deps } = setup({ terminal: false, osa: 'ok' });
    expect(await focusSession(session(), deps)).toEqual({ focused: false, fallback });
    expect(calls.some((call) => call[0] === 'osascript')).toBe(false);
  });

  it('treats a failing osascript as missing', async () => {
    const { deps } = setup({});
    expect(await focusSession(session(), { ...deps, osascript: () => Promise.reject(new Error('timeout')) })).toEqual({ focused: false, fallback });
  });
});

describe('focusSession for a background session', () => {
  it('gives the attach command and never runs anything', async () => {
    const run = vi.fn();
    const osascript = vi.fn();
    const bg = session({ kind: 'background', agentsId: 'ab12cd34' });
    expect(await focusSession(bg, { run, osascript })).toEqual({ focused: false, fallback: 'claude attach ab12cd34' });
    expect(run).not.toHaveBeenCalled();
    expect(osascript).not.toHaveBeenCalled();
  });
});
