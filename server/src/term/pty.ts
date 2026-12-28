import { chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export interface Pty {
  onData(cb: (s: string) => void): void;
  onExit(cb: (code: number) => void): void;
  write(s: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export type SpawnPty = (file: string, args: string[], opts: { cwd: string; cols: number; rows: number }) => Pty;

const require = createRequire(import.meta.url);

// npm drops the exec bit on node-pty's darwin spawn-helper, so every spawn fails.
function ensureHelperExecutable(root: string): void {
  for (const arch of ['darwin-arm64', 'darwin-x64']) {
    try { chmodSync(join(root, 'prebuilds', arch, 'spawn-helper'), 0o755); } catch { /* not installed for this arch */ }
  }
}

export const realSpawnPty: SpawnPty = (file, args, opts) => {
  const root = dirname(require.resolve('node-pty/package.json'));
  ensureHelperExecutable(root);
  const nodePty = require('node-pty') as typeof import('node-pty');
  const { TMUX: _nested, ...env } = process.env;
  const p = nodePty.spawn(file, args, {
    name: 'xterm-256color', cwd: opts.cwd, cols: opts.cols, rows: opts.rows,
    env: { ...env, TERM: 'xterm-256color' } as Record<string, string>,
  });
  return {
    onData: (cb) => { p.onData(cb); },
    onExit: (cb) => { p.onExit((e) => cb(e.exitCode)); },
    write: (s) => p.write(s),
    resize: (c, r) => p.resize(c, r),
    kill: () => p.kill(),
  };
};
