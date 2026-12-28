// Checks the terminal hub against a real, idle Claude background session: `npx tsx scripts/check-terminal-hub.mts <agents id> <cwd>`
// (run from server/). Never point it at a session someone is looking at: it attaches viewers of other sizes.
import { createRequire } from 'node:module';
import { TerminalHub } from '../server/src/term/hub';
import { realSpawnPty } from '../server/src/term/pty';

const [agentsId, cwd] = process.argv.slice(2);
if (!agentsId || !cwd) { console.error('usage: check-terminal-hub.mts <agents id> <cwd>'); process.exit(2); }
const pty = createRequire(new URL('../server/package.json', import.meta.url))('node-pty') as typeof import('node-pty');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const maxRow = (s: string) => { let max = 0; for (const m of s.matchAll(/\x1b\[(\d+);\d+H/g)) max = Math.max(max, Number(m[1])); return max; };
const { TMUX: _nested, ...env } = process.env;

// Another viewer leaves the session drawing at 61 rows.
const other = pty.spawn('claude', ['attach', agentsId], { name: 'xterm-256color', cwd, cols: 119, rows: 61, env: { ...env, TERM: 'xterm-256color' } as Record<string, string> });
await sleep(2500); other.resize(118, 61); await sleep(150); other.resize(119, 61); await sleep(1200); other.kill(); await sleep(500);

const hub = new TerminalHub({ spawn: realSpawnPty, idleMs: 20_000, bufferBytes: 4096 });
const target = { kind: 'claude' as const, agentsId, cwd };
function viewer() {
  const chunks: Array<[number, string]> = [];
  return {
    send: (m: { t: string; d?: string }) => { if (m.t === 'data') chunks.push([Date.now(), m.d ?? '']); },
    bytes: () => chunks.reduce((n, [, d]) => n + d.length, 0),
    // The last full repaint: the final run of output with no pause over 40 ms inside it that is more than a small update.
    lastPaint: () => { const runs: string[] = []; let prev = 0; for (const [t, d] of chunks) { if (t - prev > 40) runs.push(''); runs[runs.length - 1] += d; prev = t; } return runs.findLast((r) => r.length > 2000) ?? ''; },
  };
}
let failed = 0;
const verdict = (label: string, ok: boolean, detail: string) => { if (!ok) failed++; console.log(ok ? 'ok  ' : 'FAIL', label, '-', detail); };

const a = viewer();
hub.join('k', target, a, { cols: 119, rows: 54 }); hub.resize('k', a, 119, 54);
await sleep(3000);
verdict('a new terminal ends up drawn inside its 54 rows', a.lastPaint().length > 5000 && maxRow(a.lastPaint()) <= 54, `last repaint ${a.lastPaint().length} bytes, reaches row ${maxRow(a.lastPaint())}`);

hub.leave('k', a); await sleep(500);
const b = viewer();
hub.join('k', target, b, { cols: 119, rows: 54 }); hub.resize('k', b, 119, 54);
await sleep(2000);
verdict('coming back to a warm terminal repaints it whole', b.lastPaint().length > 5000 && maxRow(b.lastPaint()) <= 54, `last repaint ${b.lastPaint().length} bytes, reaches row ${maxRow(b.lastPaint())}`);

const c = viewer();
hub.join('k', target, c, { cols: 119, rows: 54 });
await sleep(2000);
verdict('a second viewer of the same terminal gets a full screen', c.lastPaint().length > 5000, `last repaint ${c.lastPaint().length} bytes`);

hub.closeAll(); await sleep(300);
process.exit(failed ? 1 : 0);
