import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ledger } from '../../src/store/ledger';
import { run, useDeadServer } from '../helpers/cli-run';
import { useTempDirs } from '../helpers/temp';

const tempDir = useTempDirs('taskmaster-cli-ticket-');
useDeadServer();
const rows = (data: string) => new Ledger(join(data, 'ledger')).query({ limit: 10 });

afterEach(() => vi.unstubAllEnvs());

describe('taskmaster ticket event', () => {
  it('appends a ticket.<kind> row and prints ok', async () => {
    const data = tempDir();
    const out = await run('ticket', 'event', 'AS-657', '--kind', 'pr', '--value', 'https://x/pr/1', '--session', 'sess-1', '--data', data);
    expect(out).toMatchObject({ code: 0, out: 'ok\n', err: '' });
    const [row] = rows(data);
    expect(row).toMatchObject({ event: 'ticket.pr', sessionId: 'sess-1' });
    expect(row!.payload).toEqual({ key: 'AS-657', value: 'https://x/pr/1', sessionId: 'sess-1', cwd: process.cwd() });
  });

  it('takes the session from CLAUDE_CODE_SESSION_ID when none is given', async () => {
    const data = tempDir();
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'from-env');
    vi.stubEnv('CLAUDE_SESSION_ID', 'older');
    await run('ticket', 'event', 'AS-1', '--kind', 'status', '--value', 'Analysed', '--data', data);
    expect(rows(data)[0]!.payload).toMatchObject({ sessionId: 'from-env' });
  });

  it('falls back to CLAUDE_SESSION_ID', async () => {
    const data = tempDir();
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
    vi.stubEnv('CLAUDE_SESSION_ID', 'older');
    await run('ticket', 'event', 'AS-1', '--kind', 'status', '--value', 'Analysed', '--data', data);
    expect(rows(data)[0]!.payload).toMatchObject({ sessionId: 'older' });
  });

  it.each([
    [['AS-657', '--kind', 'bogus', '--value', 'x'], '--kind must be one of'],
    [['AS-6x', '--kind', 'pr', '--value', 'x'], 'key must look like AS-<number>'],
    [['--kind', 'pr', '--value', 'x'], 'needs a ticket key'],
    [['AS-1', '--value', 'x'], '--kind must be one of'],
    [['AS-1', '--kind', 'pr'], 'needs --value'],
  ])('%j is a usage error', async (args, text) => {
    const data = tempDir();
    const out = await run('ticket', 'event', ...args, '--data', data);
    expect(out.code).toBe(2);
    expect(out.err).toContain(text);
    expect(rows(data)).toEqual([]);
  });
});

describe('ticket event evidence and gate', () => {
  it('writes ticket.evidence', async () => {
    const data = tempDir();
    const out = await run('ticket', 'event', 'AS-657', '--kind', 'evidence', '--value', 'https://x', '--session', 's', '--data', data);
    expect(out.code).toBe(0);
    expect(rows(data)[0]).toMatchObject({ event: 'ticket.evidence' });
  });

  it('refuses event --kind gate', async () => {
    const data = tempDir();
    const out = await run('ticket', 'event', 'AS-657', '--kind', 'gate', '--value', 'x', '--data', data);
    expect(out.code).toBe(2);
    expect(rows(data)).toEqual([]);
  });
});

describe('taskmaster ticket gate', () => {
  it('writes one ticket.gate row with the file text', async () => {
    const data = tempDir();
    const file = join(tempDir(), 'f.md');
    writeFileSync(file, '- a finding\n');
    const out = await run('ticket', 'gate', 'AS-657', '--kind', 'findings', '--file', file, '--session', 's1', '--data', data);
    expect(out).toMatchObject({ code: 0, out: 'ok\n' });
    const [row] = rows(data);
    expect(row).toMatchObject({ event: 'ticket.gate', sessionId: 's1' });
    expect(row!.payload).toEqual({ key: 'AS-657', value: 'findings', file, text: '- a finding\n', sessionId: 's1', cwd: process.cwd() });
  });

  it('allows an empty file and cuts long text at 20000', async () => {
    const data = tempDir();
    const dir = tempDir();
    writeFileSync(join(dir, 'e.md'), '');
    writeFileSync(join(dir, 'big.md'), 'x'.repeat(25000));
    expect((await run('ticket', 'gate', 'AS-657', '--kind', 'findings', '--file', join(dir, 'e.md'), '--data', data)).code).toBe(0);
    expect((await run('ticket', 'gate', 'AS-657', '--kind', 'blocked', '--file', join(dir, 'big.md'), '--data', data)).code).toBe(0);
    const texts = rows(data).map((r) => (r.payload as { text: string }).text.length).sort((a, b) => a - b);
    expect(texts).toEqual([0, 20000]);
  });

  it('throws a usage error for a missing file, unknown kind or bad key', async () => {
    const data = tempDir();
    const file = join(tempDir(), 'f.md');
    writeFileSync(file, 'x');
    for (const args of [
      ['AS-657', '--kind', 'findings', '--file', join(tempDir(), 'none.md')],
      ['AS-657', '--kind', 'bogus', '--file', file],
      ['AS-6x', '--kind', 'findings', '--file', file],
      ['AS-657', '--kind', 'findings'],
    ]) {
      const out = await run('ticket', 'gate', ...args, '--data', data);
      expect(out.code).toBe(2);
    }
    expect(rows(data)).toEqual([]);
  });
});
