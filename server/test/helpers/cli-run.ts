import { writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import type { Io } from '../../src/cli';
import { main } from '../../src/cli';
import type { DataRig } from './stores';

// Running vocab and kb commands in process for the tests, with TASKMASTER_PORT on a dead port unless a test starts a server. A helper, not a test.

export interface Outcome {
  code: number;
  out: string;
  err: string;
}

export async function run(...args: string[]): Promise<Outcome> {
  let out = '';
  let err = '';
  const io: Io = { out: (text) => void (out += text), err: (text) => void (err += text) };
  const code = await main(args, io);
  return { code, out, err };
}

/** A port nothing listens on. */
export async function deadPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((done) => probe.close(() => done()));
  return port;
}

/** Points the CLI at a dead port and clears the session variable around each test; the returned function sets the port. */
export function useDeadServer(): { port: () => number; use: (port: number) => void } {
  let dead = 0;
  const saved = { port: process.env.TASKMASTER_PORT, session: process.env.CLAUDE_SESSION_ID, codeSession: process.env.CLAUDE_CODE_SESSION_ID };
  beforeEach(async () => {
    dead = await deadPort();
    process.env.TASKMASTER_PORT = String(dead);
    delete process.env.CLAUDE_SESSION_ID;
    delete process.env.CLAUDE_CODE_SESSION_ID;
  });
  afterEach(() => {
    for (const [key, value] of [['TASKMASTER_PORT', saved.port], ['CLAUDE_SESSION_ID', saved.session], ['CLAUDE_CODE_SESSION_ID', saved.codeSession]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return { port: () => dead, use: (port) => void (process.env.TASKMASTER_PORT = String(port)) };
}

/** Starts the rig's app on an ephemeral port and points the CLI at it. */
export async function listenOn(rig: DataRig, use: (port: number) => void): Promise<void> {
  await rig.app.listen({ port: 0, host: '127.0.0.1' });
  use((rig.app.server.address() as AddressInfo).port);
}

/** `--data <dir> --config <file>` for a scratch config whose dataDir is `dir`, which keeps a command on the server path and off the repo's own data/. */
export function viaServer(dir: string): string[] {
  const config = join(dir, 'taskmaster.config.json');
  writeFileSync(config, JSON.stringify({ dataDir: dir }));
  return ['--data', dir, '--config', config];
}
