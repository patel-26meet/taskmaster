import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run, useDeadServer } from '../helpers/cli-run';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-cli-learn-');
const server = useDeadServer();

describe('taskmaster learn run, offline', () => {
  it('refuses to run in process while a live process holds the lock', async () => {
    const data = tempDir();
    mkdirSync(join(data, 'learn'), { recursive: true });
    writeFileSync(join(data, 'learn', 'run.lock'), JSON.stringify({ pid: process.ppid, started: Date.now() }));
    const out = await run('learn', 'run', '--data', data);
    expect(out.code).not.toBe(0);
    expect(out.err).toContain('another process');
  });

  it('refuses to run in process when something answers on the port, even by dropping the call', async () => {
    const data = tempDir();
    const config = join(data, 'taskmaster.config.json');
    writeFileSync(config, JSON.stringify({ dataDir: data }));
    const silent = createServer((socket) => void socket.resetAndDestroy());
    await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
    server.use((silent.address() as { port: number }).port);
    try {
      const out = await run('learn', 'run', '--config', config);
      expect(out.code).not.toBe(0);
      expect(out.err).toContain('a server answers on port');
    } finally {
      silent.close();
    }
  });

  it('does not call the real model under vitest', async () => {
    const data = tempDir();
    const out = await run('learn', 'run', '--data', data, '--json');
    expect(out.code).toBe(1);
    expect(out.out).toContain('"reason": "failed"');
  });
});
