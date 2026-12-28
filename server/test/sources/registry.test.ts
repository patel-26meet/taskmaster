import { writeFileSync } from 'node:fs';

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPidAlive, readRegistry } from '../../src/sources/registry';
import { useTempDirs } from '../helpers/temp';

// Mirrors ~/.claude/sessions: two <pid>.json files and one <pid>.<hex>.key file. The .key fixture is
// deliberately also a valid registry entry (it has a sessionId), so a readRegistry that wrongly read
// *.key files would return three entries, not two.
const fixtureDir = fileURLToPath(new URL('../fixtures/sessions', import.meta.url));


const tempDir = useTempDirs('taskmaster-registry-');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readRegistry', () => {
  it('returns the two .json fixtures as trimmed entries and skips the .key file', () => {
    const entries = readRegistry(fixtureDir);

    expect(entries).toHaveLength(2);
    // Directory order is up to the file system, so look entries up by sessionId.
    expect(entries.find((entry) => entry.sessionId === '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44')).toEqual({
      pid: 41001,
      sessionId: '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44',
      cwd: '/Users/meet/workspace/demo-app',
      startedAt: 1790237010363,
      updatedAt: 1790238560209,
      kind: 'interactive',
      name: 'demo-app-a1',
      status: 'idle',
      version: '2.1.281',
    });
    expect(entries.find((entry) => entry.sessionId === 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1')).toEqual({
      pid: 41002,
      sessionId: 'b7d91e60-2a4c-4f08-8e13-5c6a9d02f7b1',
      cwd: '/Users/meet/workspace/demo-app',
      startedAt: 1790237100000,
      updatedAt: 1790238600000,
      kind: 'bg', // raw registry spelling; the store normalises it to 'background'
      name: 'Fix flaky login test',
      status: 'busy',
      version: '2.1.283',
    });
  });

  it('returns [] when the directory does not exist', () => {
    expect(readRegistry(join(tempDir(), 'missing'))).toEqual([]);
  });

  it('skips files that are not valid JSON, not an object, or lack a string sessionId', () => {
    const dir = tempDir();
    writeFileSync(join(dir, '1.json'), '{ not json');
    writeFileSync(join(dir, '2.json'), '');
    writeFileSync(join(dir, '3.json'), '[]');
    writeFileSync(join(dir, '4.json'), 'null');
    writeFileSync(join(dir, '5.json'), JSON.stringify({ pid: 5, cwd: '/x' }));
    writeFileSync(join(dir, '6.json'), JSON.stringify({ pid: 6, sessionId: 12 }));
    writeFileSync(join(dir, '7.json'), JSON.stringify({ pid: 7, sessionId: '' }));
    writeFileSync(join(dir, '8.json'), JSON.stringify({ pid: 8, sessionId: 'good' }));

    expect(readRegistry(dir).map((entry) => entry.sessionId)).toEqual(['good']);
  });

  it('reads only *.json files', () => {
    const dir = tempDir();
    const entry = JSON.stringify({ pid: 9, sessionId: 'would-be-an-entry' });
    writeFileSync(join(dir, '9.json'), entry);
    writeFileSync(join(dir, '9.abc123.key'), entry);
    writeFileSync(join(dir, '9.json.tmp'), entry);
    writeFileSync(join(dir, 'notes.txt'), entry);

    expect(readRegistry(dir)).toHaveLength(1);
  });

  it('fills defaults for a file that carries nothing but a sessionId', () => {
    const dir = tempDir();
    writeFileSync(join(dir, '1.json'), JSON.stringify({ sessionId: 'only-id' }));

    expect(readRegistry(dir)).toEqual([
      {
        pid: 0,
        sessionId: 'only-id',
        cwd: '',
        startedAt: 0,
        updatedAt: 0,
        kind: 'interactive',
        name: '',
        status: '',
        version: '',
      },
    ]);
  });

  it('coerces fields of the wrong type to their defaults', () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, '1.json'),
      JSON.stringify({
        sessionId: 'sloppy',
        pid: '1234',
        cwd: 7,
        startedAt: 'yesterday',
        updatedAt: null,
        kind: ['bg'],
        name: false,
        status: {},
        version: 2,
      }),
    );

    expect(readRegistry(dir)).toEqual([
      {
        pid: 0,
        sessionId: 'sloppy',
        cwd: '',
        startedAt: 0,
        updatedAt: 0,
        kind: 'interactive',
        name: '',
        status: '',
        version: '',
      },
    ]);
  });
});

describe('isPidAlive', () => {
  it('is true for this process', () => {
    expect(isPidAlive(process.pid)).toBe(true);
  });

  it('is false for a pid that does not exist', () => {
    expect(isPidAlive(999999)).toBe(false);
  });

  it('counts EPERM (the process exists but is not ours to signal) as alive', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });

    expect(isPidAlive(4242)).toBe(true);
  });

  it('counts any other error as dead', () => {
    const kill = vi.spyOn(process, 'kill');

    kill.mockImplementation(() => {
      throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
    });
    expect(isPidAlive(4242)).toBe(false);

    kill.mockImplementation(() => {
      throw new Error('an error with no code at all');
    });
    expect(isPidAlive(4242)).toBe(false);
  });

  it('is false for a pid that is not a positive integer, without signalling anything', () => {
    // process.kill(0, 0) and process.kill(-1, 0) address process groups and would "succeed".
    const kill = vi.spyOn(process, 'kill');

    for (const pid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isPidAlive(pid)).toBe(false);
    }
    expect(kill).not.toHaveBeenCalled();
  });
});
