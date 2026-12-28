import { describe, expect, it, vi } from 'vitest';
import { isAlive, killGroup, realExec } from '../../src/dispatch/exec';

describe('isAlive', () => {
  it('is false for pid 0 and negative pids, which would signal a group', () => {
    expect(isAlive(0)).toBe(false);
    expect(isAlive(-1)).toBe(false);
    expect(isAlive(process.pid)).toBe(true);
  });
});

describe('killGroup', () => {
  it('signals the process group first', () => {
    const kill = vi.fn();
    killGroup(4321, 'SIGTERM', kill);
    expect(kill.mock.calls).toEqual([[-4321, 'SIGTERM']]);
  });

  it('falls back to the pid when the group cannot be signalled, and swallows a gone pid', () => {
    const kill = vi.fn((pid: number) => { throw Object.assign(new Error('no such process'), { code: 'ESRCH', pid }); });
    expect(() => killGroup(4321, 'SIGTERM', kill)).not.toThrow();
    expect(kill.mock.calls).toEqual([[-4321, 'SIGTERM'], [4321, 'SIGTERM']]);
  });

  it('never signals a group for pid 0 or below', () => {
    const kill = vi.fn();
    killGroup(0, 'SIGTERM', kill);
    expect(kill).not.toHaveBeenCalled();
  });
});

describe('realExec', () => {
  it('writes the input to stdin of the child', async () => {
    expect(await realExec('cat', [], { cwd: process.cwd(), timeoutMs: 5000, input: 'from stdin' })).toMatchObject({ stdout: 'from stdin', code: 0 });
  });

  it('kills the child when the signal fires, and says it was not a timeout', async () => {
    const controller = new AbortController();
    const running = realExec('sleep', ['30'], { cwd: process.cwd(), timeoutMs: 60_000, signal: controller.signal });
    controller.abort();
    const result = await running;
    expect(result.code).not.toBe(0);
    expect(result.timedOut).toBe(false);
  });

  it('says so when the timeout killed it', async () => {
    expect((await realExec('sleep', ['30'], { cwd: process.cwd(), timeoutMs: 50 })).timedOut).toBe(true);
  });
});
