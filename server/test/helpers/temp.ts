import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';

/**
 * The temp directories of one test file. Call it once at the top of the file, with a prefix that names the file's tests
 * (`const tempDir = useTempDirs('taskmaster-ledger-')`); each call of the function it returns makes a new directory, and what a test made is
 * removed after the test, after the file's own `afterEach` hooks have run (a hook that stops a server first, say).
 */
export function useTempDirs(prefix: string): () => string {
  const made: string[] = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
}
