import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LedgerRow } from '@taskmaster/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Io } from '../src/cli';
import { defaultLedgerDir, defaultStatuslineDir, main } from '../src/cli';
import { loadConfig, resolveConfigPath } from '../src/config';
import { HOOK_EVENTS, defaultHookPath, defaultStatuslineScriptPath, statuslineCommand } from '../src/installer';
import { Ledger } from '../src/store/ledger';
import { useTempDirs } from './helpers/temp';

// The command line, run in process through main() with its output captured, and once for real through the bin shim.
// Every settings file is a temp one named with --settings, and the shim runs with a temp HOME, so ~/.claude is never reached.

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SHIM = join(REPO_ROOT, 'server', 'bin', 'taskmaster.js');
const FAKE_HOOK = '/fake/place/hooks/taskmaster_hook.py';
const ALL_EVENTS = HOOK_EVENTS.map((spec) => spec.event);


// Dates without an offset (--since 2026-10-22) are local time, and day files are named by the local date: run in a zone that is
// not UTC, whatever zone the machine is in, so that a mix-up of the two shows.
const hostTimeZone = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Kolkata';
});
afterAll(() => {
  if (hostTimeZone === undefined) delete process.env.TZ;
  else process.env.TZ = hostTimeZone;
});

const tempDir = useTempDirs('taskmaster-cli-');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

interface Outcome {
  code: number;
  out: string;
  err: string;
}

async function run(...args: string[]): Promise<Outcome> {
  let out = '';
  let err = '';
  const io: Io = { out: (text) => void (out += text), err: (text) => void (err += text) };
  const code = await main(args, io);
  return { code, out, err };
}

function settingsPathIn(dir: string): string {
  return join(dir, 'claude', 'settings.json');
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}

// ---------------------------------------------------------------------------------------------------------------------
// usage
// ---------------------------------------------------------------------------------------------------------------------

describe('usage', () => {
  it('prints the usage on stdout and exits 0 for --help, -h and help', async () => {
    for (const args of [['--help'], ['-h'], ['help']]) {
      const result = await run(...args);

      expect(result.code, args.join(' ')).toBe(0);
      expect(result.out, args.join(' ')).toContain('Usage: taskmaster');
      expect(result.out).toContain('install-hooks');
      expect(result.out).toContain('uninstall-hooks');
      expect(result.out).toContain('install-statusline');
      expect(result.out).toContain('uninstall-statusline');
      for (const name of ['install-context', 'uninstall-context', 'install-skills', 'uninstall-skills']) expect(result.out).toContain(name);
      expect(result.out).toContain('ledger query');
      expect(result.out).toContain('vocab');
      expect(result.out).toContain('kb ');
      expect(result.out).toContain('serve');
      expect(result.err).toBe('');
    }
  });

  it('prints the usage on stderr and exits 2 for no command and for an unknown one', async () => {
    for (const args of [[], ['frobnicate'], ['install'], ['--version'], ['ledger'], ['ledger', 'frobnicate'], ['ledger', '--since', '1']]) {
      const result = await run(...args);

      expect(result.code, args.join(' ')).toBe(2);
      expect(result.out, args.join(' ')).toBe('');
      expect(result.err, args.join(' ')).toContain('Usage: taskmaster');
      expect(result.err).toContain('ledger query');
    }
    expect((await run()).err).toContain('serve');
    expect((await run('frobnicate')).err).toContain('serve');
  });

  it('names an unknown command in the message', async () => {
    const result = await run('frobnicate');

    expect(result.err).toContain('unknown command "frobnicate"');
  });

  it('prints the options of a command for --help, touching nothing', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);

    const install = await run('install-hooks', '--help', '--settings', settings);
    const uninstall = await run('uninstall-hooks', '-h', '--settings', settings);
    const installStatusline = await run('install-statusline', '--help', '--settings', settings);
    const uninstallStatusline = await run('uninstall-statusline', '-h', '--settings', settings);
    const query = await run('ledger', 'query', '--help');
    const serve = await run('serve', '--help');
    const serveShort = await run('serve', '-h');

    for (const result of [install, uninstall, installStatusline, uninstallStatusline, query, serve, serveShort]) {
      expect(result.code).toBe(0);
      expect(result.err).toBe('');
    }
    expect(install.out).toContain('Usage: taskmaster install-hooks');
    expect(install.out).toContain('--settings');
    expect(install.out).toContain('--hook');
    expect(install.out).toContain('--dry-run');
    expect(uninstall.out).toContain('Usage: taskmaster uninstall-hooks');
    expect(uninstall.out).toContain('--settings');
    expect(installStatusline.out).toContain('Usage: taskmaster install-statusline');
    expect(installStatusline.out).toContain('--settings');
    expect(installStatusline.out).toContain('--dry-run');
    expect(uninstallStatusline.out).toContain('Usage: taskmaster uninstall-statusline');
    expect(uninstallStatusline.out).toContain('--settings');
    expect(query.out).toContain('Usage: taskmaster ledger query');
    for (const option of ['--since', '--until', '--session', '--event', '--repo', '--limit', '--data']) expect(query.out).toContain(option);
    expect(serve.out).toContain('Usage: taskmaster serve');
    expect(serve.out).toContain('--config');
    expect(serveShort.out).toBe(serve.out);
    expect(existsSync(dirname(settings))).toBe(false);
  });

  it('exits 2 with the usage of that command for an option it does not have, a missing value, or a stray argument', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);
    const cases: string[][] = [
      ['install-hooks', '--bogus'],
      ['install-hooks', '--settings'],
      ['install-hooks', 'stray'],
      ['install-hooks', '--settings', settings, '--hook'],
      ['uninstall-hooks', '--hook', FAKE_HOOK],
      ['uninstall-hooks', 'stray'],
      ['install-statusline', '--bogus'],
      ['install-statusline', '--settings'],
      ['install-statusline', '--settings', '  '],
      ['install-statusline', 'stray'],
      ['install-statusline', '--hook', FAKE_HOOK],
      ['uninstall-statusline', '--dry-run'],
      ['uninstall-statusline', 'stray'],
      ['ledger', 'query', '--bogus', '1'],
      ['ledger', 'query', 'stray'],
      ['ledger', 'query', '--limit'],
      ['serve', '--bogus'],
      ['serve', '--config'],
      ['serve', '--config', '  '],
      ['serve', 'stray'],
      ['serve', '--port', '4243'],
    ];
    for (const args of cases) {
      const result = await run(...args);

      expect(result.code, args.join(' ')).toBe(2);
      expect(result.out, args.join(' ')).toBe('');
      expect(result.err, args.join(' ')).toContain('Usage: taskmaster');
    }
    expect(existsSync(dirname(settings))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// install-hooks and uninstall-hooks
// ---------------------------------------------------------------------------------------------------------------------

describe('taskmaster install-hooks', () => {
  it('prints added for every event and the backup path, and changes the settings file it was told to', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, '{\n  "model": "opus"\n}\n');

    const result = await run('install-hooks', '--settings', settings, '--hook', FAKE_HOOK);

    expect(result.code).toBe(0);
    const added = lines(result.out).filter((line) => /^\s*added\s+\S+$/.test(line));
    expect(added.map((line) => line.trim().split(/\s+/)[1])).toEqual(ALL_EVENTS);
    expect(result.out).not.toMatch(/\b(unchanged|updated)\b/);
    const [backup] = readdirSync(join(dirname(settings), 'backups'));
    expect(backup).toMatch(/^settings\.json\.taskmaster\./);
    expect(result.out).toContain(join(dirname(settings), 'backups', backup ?? ''));
    expect(result.out).toContain(settings);
    expect(readJson(settings).model).toBe('opus');
    expect(readJson(settings).hooks.Stop[0].hooks[0]).toEqual({ type: 'command', command: `python3 "${FAKE_HOOK}" Stop`, timeout: 5, async: true });
  });

  it('warns on stderr, and still installs, when the hook script it was given is not there', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);

    const result = await run('install-hooks', '--settings', settings, '--hook', FAKE_HOOK);

    expect(result.code).toBe(0);
    expect(result.err).toContain(FAKE_HOOK);
    expect(result.err).toContain('does not exist');
    expect(existsSync(settings)).toBe(true);
  });

  it('is silent on stderr for the script that is part of the repo, and installs it by default', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);

    const result = await run('install-hooks', '--settings', settings);

    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(readJson(settings).hooks.Stop[0].hooks[0].command).toBe(`python3 "${defaultHookPath()}" Stop`);
    expect(defaultHookPath()).toBe(join(REPO_ROOT, 'hooks', 'taskmaster_hook.py'));
  });

  it('says that nothing changed on a second run, and writes nothing', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);
    await run('install-hooks', '--settings', settings, '--hook', FAKE_HOOK);
    const first = readFileSync(settings, 'utf8');

    const second = await run('install-hooks', '--settings', settings, '--hook', FAKE_HOOK);

    expect(second.code).toBe(0);
    const unchanged = lines(second.out).filter((line) => /^\s*unchanged\s+\S+$/.test(line));
    expect(unchanged.map((line) => line.trim().split(/\s+/)[1])).toEqual(ALL_EVENTS);
    expect(second.out).toMatch(/nothing changed/i);
    expect(second.out).not.toMatch(/backup/i);
    expect(readFileSync(settings, 'utf8')).toBe(first);
  });

  it('reports updated for an entry whose path changed', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);
    await run('install-hooks', '--settings', settings, '--hook', '/old/hooks/taskmaster_hook.py');

    const result = await run('install-hooks', '--settings', settings, '--hook', FAKE_HOOK);

    expect(lines(result.out).filter((line) => /^\s*updated\s+\S+$/.test(line))).toHaveLength(25);
    expect(readJson(settings).hooks.Stop[0].hooks[0].command).toBe(`python3 "${FAKE_HOOK}" Stop`);
  });

  it('makes a relative --hook absolute, since a hook command runs from any directory', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);

    await run('install-hooks', '--settings', settings, '--hook', 'some/place/taskmaster_hook.py');

    expect(readJson(settings).hooks.Stop[0].hooks[0].command).toBe(`python3 "${resolve('some/place/taskmaster_hook.py')}" Stop`);
  });

  it('exits 1 with the reason on stderr, and changes nothing, for a settings file it cannot read', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, '{ "hooks": ');

    const result = await run('install-hooks', '--settings', settings, '--hook', FAKE_HOOK);

    expect(result.code).toBe(1);
    expect(result.out).toBe('');
    expect(result.err).toContain(settings);
    expect(result.err).toContain('not valid JSON');
    expect(readFileSync(settings, 'utf8')).toBe('{ "hooks": ');
    expect(existsSync(join(dirname(settings), 'backups'))).toBe(false);
  });
});

describe('taskmaster install-hooks --dry-run', () => {
  /** The `hooks` block a dry run prints: from the line that is only "{" to the end of the output. */
  function printedBlock(out: string): string {
    const rows = out.split('\n');
    return rows.slice(rows.indexOf('{')).join('\n').trimEnd();
  }

  function settingsWith(content: string): string {
    const settings = settingsPathIn(tempDir());
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, content);
    return settings;
  }

  it('prints the hooks block it would write and the backup it would make, writes nothing, and exits 0', async () => {
    const original = '{\n  "model": "opus",\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "echo done" }] }] }\n}\n';
    const settings = settingsWith(original);
    const copy = settingsWith(original);

    const dry = await run('install-hooks', '--settings', settings, '--dry-run');
    await run('install-hooks', '--settings', copy);   // the same install, for real, on a copy of the file

    expect(dry.code).toBe(0);
    expect(dry.err).toBe('');
    // nothing written: the file as it was, no backups directory, nothing else beside it
    expect(readFileSync(settings, 'utf8')).toBe(original);
    expect(readdirSync(dirname(settings))).toEqual(['settings.json']);
    // The block is the merged `hooks` of the settings, in two-space JSON, exactly what the real run wrote.
    expect(printedBlock(dry.out)).toBe(JSON.stringify(readJson(copy).hooks, null, 2));
    expect(readJson(copy).hooks.Stop).toHaveLength(2);   // the user's hook is in it too, and ours after it
    // and the backup that would be used, and what would be done to each event
    expect(dry.out).toContain(join(dirname(settings), 'backups', 'settings.json.taskmaster.'));
    expect(dry.out).toMatch(/dry run/i);
    expect(dry.out).toMatch(/nothing was written/i);
    expect(lines(dry.out).filter((line) => /^\s*added\s+\S+$/.test(line))).toHaveLength(ALL_EVENTS.length);
    expect(dry.out).not.toMatch(/^Done:/m);
  });

  it('names the backup a real run would make, to the millisecond, when the clock is held', async () => {
    const settings = settingsWith('{"model":"opus"}\n');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-22T10:15:30.123Z'));

    const dry = await run('install-hooks', '--settings', settings, '--dry-run');
    const real = await run('install-hooks', '--settings', settings);

    expect(dry.out).toContain(join(dirname(settings), 'backups', 'settings.json.taskmaster.2026-10-22T10-15-30-123Z'));
    expect(real.out).toContain(join(dirname(settings), 'backups', 'settings.json.taskmaster.2026-10-22T10-15-30-123Z'));
  });

  it('has no backup to name for a settings file that is not there yet, and does not make its directory', async () => {
    const settings = settingsPathIn(tempDir());

    const dry = await run('install-hooks', '--settings', settings, '--dry-run');

    expect(dry.code).toBe(0);
    expect(dry.out).not.toMatch(/backup/i);
    expect(JSON.parse(printedBlock(dry.out))).toHaveProperty('Stop');
    expect(existsSync(dirname(settings))).toBe(false);
  });

  it('says that nothing would change, and names no backup, when every hook is in place', async () => {
    const settings = settingsPathIn(tempDir());
    await run('install-hooks', '--settings', settings);
    const installed = readFileSync(settings, 'utf8');

    const dry = await run('install-hooks', '--settings', settings, '--dry-run');

    expect(dry.code).toBe(0);
    expect(lines(dry.out).filter((line) => /^\s*unchanged\s+\S+$/.test(line))).toHaveLength(ALL_EVENTS.length);
    expect(dry.out).toMatch(/nothing would change/i);
    expect(dry.out).not.toMatch(/backup/i);
    expect(printedBlock(dry.out)).toBe(JSON.stringify(readJson(settings).hooks, null, 2));
    expect(readFileSync(settings, 'utf8')).toBe(installed);
  });

  it('still warns on stderr when the hook script is not there, and exits 1 for a file it cannot read, as a real run does', async () => {
    const settings = settingsPathIn(tempDir());
    const warned = await run('install-hooks', '--settings', settings, '--hook', FAKE_HOOK, '--dry-run');
    const broken = settingsWith('{ "hooks": ');
    const refused = await run('install-hooks', '--settings', broken, '--dry-run');

    expect(warned.code).toBe(0);
    expect(warned.err).toContain(FAKE_HOOK);
    expect(warned.err).toContain('does not exist');
    expect(existsSync(settings)).toBe(false);
    expect(refused.code).toBe(1);
    expect(refused.out).toBe('');
    expect(refused.err).toContain('not valid JSON');
    expect(readFileSync(broken, 'utf8')).toBe('{ "hooks": ');
  });
});

describe('taskmaster uninstall-hooks', () => {
  it('removes what install-hooks added, backs up first, and says what it did', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, `${JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } }, null, 2)}\n`);
    await run('install-hooks', '--settings', settings, '--hook', FAKE_HOOK);

    const result = await run('uninstall-hooks', '--settings', settings);

    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(readJson(settings)).toEqual({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } });
    expect(readdirSync(join(dirname(settings), 'backups'))).toHaveLength(2);   // the install's and the uninstall's
    expect(result.out).toContain('Backup');
    expect(result.out).toMatch(/removed/i);
    expect(result.out).toContain('Stop');
  });

  it('says there is nothing to remove, and writes nothing, the second time and when there is no file', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);
    await run('install-hooks', '--settings', settings, '--hook', FAKE_HOOK);
    await run('uninstall-hooks', '--settings', settings);
    const backupsBefore = readdirSync(join(dirname(settings), 'backups')).length;

    const again = await run('uninstall-hooks', '--settings', settings);
    const missing = await run('uninstall-hooks', '--settings', settingsPathIn(tempDir()));

    for (const result of [again, missing]) {
      expect(result.code).toBe(0);
      expect(result.out).toMatch(/nothing to remove/i);
      expect(result.err).toBe('');
    }
    expect(readdirSync(join(dirname(settings), 'backups'))).toHaveLength(backupsBefore);
  });

  it('exits 1 for a settings file it cannot read', async () => {
    const dir = tempDir();
    const settings = settingsPathIn(dir);
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, 'nope');

    const result = await run('uninstall-hooks', '--settings', settings);

    expect(result.code).toBe(1);
    expect(result.err).toContain('not valid JSON');
    expect(readFileSync(settings, 'utf8')).toBe('nope');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// install-statusline and uninstall-statusline
// ---------------------------------------------------------------------------------------------------------------------

const MEETS_STATUSLINE = 'bash /Users/meet/.claude/statusline-command.sh';

/** A settings file in a temp directory whose statusLine runs `command` (no statusLine at all for null). */
function statuslineSettings(command: string | null, extra: Record<string, unknown> = { model: 'opus' }): string {
  const settings = settingsPathIn(tempDir());
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(settings, `${JSON.stringify(command === null ? extra : { ...extra, statusLine: { type: 'command', command } }, null, 2)}\n`);
  return settings;
}

/** The statusLine command install-statusline writes: the repo's wrapper, writing to <repo dataDir>/statusline, then `previous`. */
const installedCommand = (previous: string | null): string => statuslineCommand(defaultStatuslineScriptPath(), defaultStatuslineDir(), previous);

describe('taskmaster install-statusline', () => {
  it('wraps the statusline command of the settings file it is told to, and says what it wraps and where the backup went', async () => {
    const settings = statuslineSettings(MEETS_STATUSLINE);

    const result = await run('install-statusline', '--settings', settings);

    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(lines(result.out)).toContain(`  added      statusLine, running after it: ${MEETS_STATUSLINE}`);
    const [backup] = readdirSync(join(dirname(settings), 'backups'));
    expect(result.out).toContain(`Backup: ${join(dirname(settings), 'backups', backup ?? '')}`);
    expect(result.out).toContain(settings);
    expect(readJson(settings)).toEqual({ model: 'opus', statusLine: { type: 'command', command: installedCommand(MEETS_STATUSLINE) } });
  });

  it('runs the wrapper of this repository and has it write into <dataDir>/statusline of its config, whatever the working directory', () => {
    const before = process.cwd();
    process.chdir(tempDir());
    try {
      expect(defaultStatuslineDir()).toBe(join(loadConfig(resolveConfigPath(REPO_ROOT)).dataDir, 'statusline'));
      expect(defaultStatuslineDir()).toBe(join(REPO_ROOT, 'data', 'statusline'));
      expect(defaultStatuslineScriptPath()).toBe(join(REPO_ROOT, 'hooks', 'taskmaster_statusline.py'));
    } finally {
      process.chdir(before);
    }
  });

  it('says so when there was no statusline command to wrap', async () => {
    const settings = statuslineSettings(null);

    const result = await run('install-statusline', '--settings', settings);

    expect(result.code).toBe(0);
    expect(lines(result.out)).toContain('  added      statusLine, running no command after it (there was none before)');
    expect(readJson(settings).statusLine).toEqual({ type: 'command', command: installedCommand(null) });
  });

  it('says unchanged on a second run, and writes nothing', async () => {
    const settings = statuslineSettings(MEETS_STATUSLINE);
    await run('install-statusline', '--settings', settings);
    const first = readFileSync(settings, 'utf8');

    const second = await run('install-statusline', '--settings', settings);

    expect(second.code).toBe(0);
    expect(lines(second.out)).toContain(`  unchanged  statusLine, running after it: ${MEETS_STATUSLINE}`);
    expect(second.out).toMatch(/nothing changed/i);
    expect(second.out).not.toMatch(/backup/i);
    expect(readFileSync(settings, 'utf8')).toBe(first);
    expect(readdirSync(join(dirname(settings), 'backups'))).toHaveLength(1);
  });

  it('exits 1 with the reason on stderr, and changes nothing, for a statusLine or a file it cannot use', async () => {
    const odd = settingsPathIn(tempDir());
    mkdirSync(dirname(odd), { recursive: true });
    writeFileSync(odd, '{"statusLine": "text"}');
    const broken = settingsPathIn(tempDir());
    mkdirSync(dirname(broken), { recursive: true });
    writeFileSync(broken, '{ "statusLine": ');

    for (const [settings, reason] of [[odd, '"statusLine"'], [broken, 'not valid JSON']] as const) {
      const before = readFileSync(settings, 'utf8');
      const result = await run('install-statusline', '--settings', settings);

      expect(result.code, reason).toBe(1);
      expect(result.out, reason).toBe('');
      expect(result.err, reason).toContain(reason);
      expect(result.err, reason).toContain(settings);
      expect(readFileSync(settings, 'utf8')).toBe(before);
      expect(existsSync(join(dirname(settings), 'backups'))).toBe(false);
    }
  });
});

describe('taskmaster install-statusline --dry-run', () => {
  /** The object a dry run prints: from the line that is only "{" to the end of the output. */
  function printedObject(out: string): string {
    const rows = out.split('\n');
    return rows.slice(rows.indexOf('{')).join('\n').trimEnd();
  }

  it('prints the statusLine object a real run writes and the backup it would make, writes nothing, and exits 0', async () => {
    const settings = statuslineSettings(MEETS_STATUSLINE);
    const copy = statuslineSettings(MEETS_STATUSLINE);
    const original = readFileSync(settings, 'utf8');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-23T10:15:30.123Z'));

    const dry = await run('install-statusline', '--settings', settings, '--dry-run');
    const real = await run('install-statusline', '--settings', copy);

    expect(dry.code).toBe(0);
    expect(dry.err).toBe('');
    expect(readFileSync(settings, 'utf8')).toBe(original);
    expect(readdirSync(dirname(settings))).toEqual(['settings.json']);   // no backups directory either
    expect(printedObject(dry.out)).toBe(JSON.stringify(readJson(copy).statusLine, null, 2));
    expect(dry.out).toContain(`Backup would be: ${join(dirname(settings), 'backups', 'settings.json.taskmaster.2026-10-23T10-15-30-123Z')}`);
    expect(real.out).toContain(`Backup: ${join(dirname(copy), 'backups', 'settings.json.taskmaster.2026-10-23T10-15-30-123Z')}`);
    expect(dry.out).toMatch(/dry run: nothing was written/i);
    expect(lines(dry.out)).toContain(`  added      statusLine, running after it: ${MEETS_STATUSLINE}`);
    expect(dry.out).not.toMatch(/^Done/m);
  });

  it('says that nothing would change, and names no backup, when the taskmaster statusLine is in place', async () => {
    const settings = statuslineSettings(MEETS_STATUSLINE);
    await run('install-statusline', '--settings', settings);
    const installed = readFileSync(settings, 'utf8');

    const dry = await run('install-statusline', '--settings', settings, '--dry-run');

    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(/nothing would change/i);
    expect(dry.out).not.toMatch(/backup/i);
    expect(printedObject(dry.out)).toBe(JSON.stringify(readJson(settings).statusLine, null, 2));
    expect(readFileSync(settings, 'utf8')).toBe(installed);
  });

  it('has no backup to name for a settings file that is not there yet, and does not make its directory', async () => {
    const settings = settingsPathIn(tempDir());

    const dry = await run('install-statusline', '--settings', settings, '--dry-run');

    expect(dry.code).toBe(0);
    expect(dry.out).not.toMatch(/backup/i);
    expect(JSON.parse(printedObject(dry.out))).toEqual({ type: 'command', command: installedCommand(null) });
    expect(existsSync(dirname(settings))).toBe(false);
  });
});

describe('taskmaster uninstall-statusline', () => {
  it('puts the wrapped command back, backs up first, and says what it did', async () => {
    const settings = statuslineSettings(MEETS_STATUSLINE);
    const original = readFileSync(settings, 'utf8');
    await run('install-statusline', '--settings', settings);

    const result = await run('uninstall-statusline', '--settings', settings);

    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(lines(result.out)).toContain(`  restored   statusLine: ${MEETS_STATUSLINE}`);
    expect(result.out).toContain('Backup');
    expect(readFileSync(settings, 'utf8')).toBe(original);
    expect(readdirSync(join(dirname(settings), 'backups'))).toHaveLength(2);   // the install's and the uninstall's
  });

  it('removes the statusLine when there was none before the install', async () => {
    const settings = statuslineSettings(null);
    const original = readFileSync(settings, 'utf8');
    await run('install-statusline', '--settings', settings);

    const result = await run('uninstall-statusline', '--settings', settings);

    expect(result.code).toBe(0);
    expect(lines(result.out)).toContain('  removed    statusLine (there was none before the install)');
    expect(readFileSync(settings, 'utf8')).toBe(original);
  });

  it('says there is nothing to remove, and writes nothing, the second time, for a statusLine of the user\'s, and when there is no file', async () => {
    const settings = statuslineSettings(MEETS_STATUSLINE);
    await run('install-statusline', '--settings', settings);
    await run('uninstall-statusline', '--settings', settings);
    const backupsBefore = readdirSync(join(dirname(settings), 'backups')).length;

    const again = await run('uninstall-statusline', '--settings', settings);
    const users = await run('uninstall-statusline', '--settings', statuslineSettings(MEETS_STATUSLINE));
    const missing = await run('uninstall-statusline', '--settings', settingsPathIn(tempDir()));

    for (const result of [again, users, missing]) {
      expect(result.code).toBe(0);
      expect(result.out).toMatch(/nothing to remove/i);
      expect(result.err).toBe('');
    }
    expect(again.out).toContain('has no taskmaster statusLine');
    expect(missing.out).toContain('does not exist');
    expect(readdirSync(join(dirname(settings), 'backups'))).toHaveLength(backupsBefore);
  });

  it('exits 1 for a settings file it cannot read', async () => {
    const settings = settingsPathIn(tempDir());
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, 'nope');

    const result = await run('uninstall-statusline', '--settings', settings);

    expect(result.code).toBe(1);
    expect(result.err).toContain('not valid JSON');
    expect(readFileSync(settings, 'utf8')).toBe('nope');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// ledger query
// ---------------------------------------------------------------------------------------------------------------------

/** A ledger with six rows on two days (the 21st and the 22nd, at local noon and a minute later). */
function seededLedger(): { dir: string; rows: LedgerRow[] } {
  const dir = join(tempDir(), 'ledger');
  const ledger = new Ledger(dir);
  const rows: LedgerRow[] = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  const plan: [number, number, string, string, string | null, string | null][] = [
    [21, 0, 'hook.PreToolUse', 's1', 'Backend/x', null],
    [21, 1, 'hook.Stop', 's1', 'Backend/x', null],
    [22, 0, 'hook.PreToolUse', 's2', 'Backend/y', 'a1'],
    [22, 1, 'spawn', 's2', 'Backend/y', 'a1'],
    [22, 2, 'hook.PreToolUse', 's1', 'Backend/x', null],
    [22, 3, 'hook.Stop', 's2', 'Backend/y', null],
  ];
  for (const [day, minute, event, sessionId, repo, agentId] of plan) {
    vi.setSystemTime(new Date(2026, 9, day, 12, minute).getTime());
    rows.push(ledger.append({ v: 1, event, sessionId, repo, agentId, agentType: null, cliVersion: '2.1.308', payload: { n: rows.length } }));
  }
  vi.useRealTimers();
  return { dir, rows };
}

function parsedRows(out: string): LedgerRow[] {
  return lines(out).map((line) => JSON.parse(line) as LedgerRow);
}

describe('taskmaster ledger query', () => {
  it('prints the rows as JSON lines, newest first', async () => {
    const { dir, rows } = seededLedger();

    const result = await run('ledger', 'query', '--data', dir);

    expect(result.code).toBe(0);
    expect(result.err).toBe('');
    expect(result.out.endsWith('\n')).toBe(true);
    expect(parsedRows(result.out)).toEqual(rows.toReversed());
    for (const line of lines(result.out)) expect(line).not.toContain('\n');
  });

  it('filters by --session, --event and --repo, alone and together', async () => {
    const { dir } = seededLedger();
    const payloads = async (...args: string[]): Promise<unknown[]> => parsedRows((await run('ledger', 'query', '--data', dir, ...args)).out).map((row) => row.payload.n);

    expect(await payloads('--session', 's1')).toEqual([4, 1, 0]);
    expect(await payloads('--event', 'hook.PreToolUse')).toEqual([4, 2, 0]);
    expect(await payloads('--repo', 'Backend/y')).toEqual([5, 3, 2]);
    expect(await payloads('--session', 's2', '--event', 'hook.PreToolUse')).toEqual([2]);
    expect(await payloads('--session', 'nobody')).toEqual([]);
  });

  it('cuts at --limit and takes the newest', async () => {
    const { dir } = seededLedger();

    const result = await run('ledger', 'query', '--data', dir, '--limit', '2');

    expect(parsedRows(result.out).map((row) => row.payload.n)).toEqual([5, 4]);
  });

  it('bounds by --since and --until given as milliseconds, as an ISO time, or as a day', async () => {
    const { dir } = seededLedger();
    const ms = (day: number, minute: number): number => new Date(2026, 9, day, 12, minute).getTime();
    const payloads = async (...args: string[]): Promise<unknown[]> => {
      const result = await run('ledger', 'query', '--data', dir, ...args);
      expect(result.code, args.join(' ')).toBe(0);
      return parsedRows(result.out).map((row) => row.payload.n);
    };

    expect(await payloads('--since', String(ms(22, 1)))).toEqual([5, 4, 3]);
    expect(await payloads('--until', String(ms(21, 1)))).toEqual([1, 0]);
    expect(await payloads('--since', String(ms(22, 0)), '--until', String(ms(22, 2)))).toEqual([4, 3, 2]);
    expect(await payloads('--since', new Date(ms(22, 2)).toISOString())).toEqual([5, 4]);
    expect(await payloads('--until', new Date(ms(21, 0)).toISOString())).toEqual([0]);
    expect(await payloads('--since', '2026-10-22')).toEqual([5, 4, 3, 2]);   // a bare day is that day's midnight, local time
    expect(await payloads('--until', '2026-10-22')).toEqual([1, 0]);
    expect(await payloads('--since', '2026-10-22T12:02')).toEqual([5, 4]);
  });

  it('reads a bare date as that day\'s midnight in local time, the boundary included', async () => {
    const dir = join(tempDir(), 'ledger');
    const ledger = new Ledger(dir);
    vi.useFakeTimers({ toFake: ['Date'] });
    const at = [
      new Date(2026, 9, 21, 23, 59, 59, 999),   // the last millisecond of the 21st
      new Date(2026, 9, 22, 0, 0, 0, 0),        // midnight, local
      new Date(2026, 9, 22, 1, 0, 0, 0),        // an hour after midnight: the day before in UTC
      new Date(2026, 9, 22, 12, 0, 0, 0),
    ];
    at.forEach((moment, n) => {
      vi.setSystemTime(moment);
      ledger.append({ v: 1, event: 'hook.Stop', sessionId: 's1', repo: null, agentId: null, agentType: null, cliVersion: null, payload: { n } });
    });
    vi.useRealTimers();
    const payloads = async (...args: string[]): Promise<unknown[]> => parsedRows((await run('ledger', 'query', '--data', dir, ...args)).out).map((row) => row.payload.n);

    expect(await payloads('--since', '2026-10-22')).toEqual([3, 2, 1]);
    expect(await payloads('--until', '2026-10-22')).toEqual([1, 0]);
    expect(await payloads('--since', '2026-10-21', '--until', '2026-10-22')).toEqual([1, 0]);
  });

  it('prints nothing, and exits 0, when there is no ledger yet', async () => {
    const result = await run('ledger', 'query', '--data', join(tempDir(), 'never-made'), '--limit', '1');

    expect(result).toEqual({ code: 0, out: '', err: '' });
  });

  it('prints the rows it can read, and says on stderr how many lines it skipped', async () => {
    const { dir, rows } = seededLedger();
    const [file] = readdirSync(dir).toSorted();
    writeFileSync(join(dir, file ?? ''), `${readFileSync(join(dir, file ?? ''), 'utf8')}{"v":1,"id":"half written\n`);

    const result = await run('ledger', 'query', '--data', dir);

    expect(result.code).toBe(0);
    expect(parsedRows(result.out)).toEqual(rows.toReversed());
    expect(result.err).toMatch(/skipped 1 line/);
  });

  it('exits 2 for a time or a limit it cannot read', async () => {
    const { dir } = seededLedger();
    const cases: string[][] = [
      ['--since', 'yesterday'],
      ['--since', '2026-13-45'],
      ['--until', 'soon'],
      ['--since', ''],
      ['--limit', 'abc'],
      ['--limit', '0'],
      ['--limit', '-1'],
      ['--limit', '1.5'],
      ['--limit', ''],
    ];
    for (const args of cases) {
      const result = await run('ledger', 'query', '--data', dir, ...args);

      expect(result.code, args.join(' ')).toBe(2);
      expect(result.out, args.join(' ')).toBe('');
      expect(result.err, args.join(' ')).toContain(args[0] ?? '');
    }
  });

  it('finds the default ledger directory and hook script from where the package is, whatever the working directory', () => {
    const before = process.cwd();
    process.chdir(tempDir());
    try {
      expect(defaultLedgerDir()).toBe(join(REPO_ROOT, 'data', 'ledger'));
      expect(defaultHookPath()).toBe(join(REPO_ROOT, 'hooks', 'taskmaster_hook.py'));
    } finally {
      process.chdir(before);
    }
  });

  it('reads <repo>/data/ledger by default, the directory the server writes to', () => {
    const configured = loadConfig(resolveConfigPath(REPO_ROOT)).dataDir;

    expect(defaultLedgerDir()).toBe(join(configured, 'ledger'));
    expect(defaultLedgerDir()).toBe(join(REPO_ROOT, 'data', 'ledger'));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The bin shim: `taskmaster` runs the TypeScript source with no build step
// ---------------------------------------------------------------------------------------------------------------------

/**
 * A directory with a `claude` in it that is only what the server asks of it: its version, and an empty agents list. Every call is
 * written to claude-calls.log next to the directory, so that a test can tell this one was run and not the real one.
 */
function fakeClaudeBin(dir: string): string {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'claude-calls.log');
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1" in\n  --version) echo "2.1.308 (Claude Code)" ;;\n  agents) echo "[]" ;;\n  *) exit 1 ;;\nesac\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  return bin;
}

async function runShim(args: string[], options: { home: string; cwd?: string; bin?: string; shim?: string }): Promise<Outcome> {
  const child = spawn(process.execPath, [options.shim ?? SHIM, ...args], {
    cwd: options.cwd ?? options.home,
    // `bin` is a directory that goes first on the PATH: the `claude` the server finds is the one in it
    env: { ...process.env, HOME: options.home, USERPROFILE: options.home, ...(options.bin === undefined ? {} : { PATH: `${options.bin}${delimiter}${process.env.PATH ?? ''}` }) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk));
  const [code] = (await once(child, 'close')) as [number | null];
  return { code: code ?? -1, out, err };
}

describe('the taskmaster bin shim', () => {
  it('is declared in server/package.json, is executable, and starts with a node shebang', () => {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'server', 'package.json'), 'utf8')) as { bin?: Record<string, string> };

    expect(manifest.bin).toEqual({ taskmaster: './bin/taskmaster.js', workbus: './bin/workbus.js' });
    expect(readFileSync(SHIM, 'utf8').startsWith('#!/usr/bin/env node\n')).toBe(true);
    expect(() => accessSync(SHIM, constants.X_OK)).not.toThrow();
    expect(statSync(SHIM).isFile()).toBe(true);
  });

  it('keeps `workbus` as an alias that runs the same code', { timeout: 30_000 }, async () => {
    const alias = join(REPO_ROOT, 'server', 'bin', 'workbus.js');
    expect(() => accessSync(alias, constants.X_OK)).not.toThrow();
    const home = tempDir();
    const result = await runShim(['ledger', 'query', '--limit', '1', '--data', join(home, 'empty')], { home, cwd: tempDir(), shim: alias });
    expect(result).toEqual({ code: 0, out: '', err: '' });
  });

  it('runs `ledger query --limit 1` straight from the source: exit 0, no warnings, from any directory', { timeout: 30_000 }, async () => {
    const home = tempDir();
    const elsewhere = tempDir();

    const result = await runShim(['ledger', 'query', '--limit', '1', '--data', join(home, 'empty')], { home, cwd: elsewhere });

    expect(result).toEqual({ code: 0, out: '', err: '' });
  });

  it('runs the same way when cli.ts itself is the script, and importing it runs nothing', { timeout: 30_000 }, async () => {
    const home = tempDir();
    const cli = join(REPO_ROOT, 'server', 'src', 'cli.ts');
    const child = spawn(process.execPath, ['--import', 'tsx', cli, 'ledger', 'query', '--limit', '1', '--data', join(home, 'empty')], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk));
    const [code] = (await once(child, 'close')) as [number | null];
    const usage = spawn(process.execPath, ['--import', 'tsx', cli, 'frobnicate'], { cwd: REPO_ROOT, env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let usageErr = '';
    usage.stderr.setEncoding('utf8').on('data', (chunk: string) => (usageErr += chunk));
    const [usageCode] = (await once(usage, 'close')) as [number | null];

    expect({ code, out, err }).toEqual({ code: 0, out: '', err: '' });
    expect(usageCode).toBe(2);
    expect(usageErr).toContain('Usage: taskmaster');
    // This test file imported cli.ts above: had that run main(), the vitest worker would have printed a usage message and set an exit code.
    expect(process.exitCode).toBeUndefined();
  });

  it('prints the usage for `install-hooks --help`, with nothing on stderr', { timeout: 30_000 }, async () => {
    const home = tempDir();

    const result = await runShim(['install-hooks', '--help'], { home });

    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: taskmaster install-hooks');
    expect(result.err).toBe('');
  });

  it('exits 2 with the usage on stderr for an unknown command', { timeout: 30_000 }, async () => {
    const result = await runShim(['frobnicate'], { home: tempDir() });

    expect(result.code).toBe(2);
    expect(result.out).toBe('');
    expect(result.err).toContain('Usage: taskmaster');
  });

  it('serves: prints the address, answers on it, and exits 0 on SIGTERM, with nothing written under HOME or the repository', { timeout: 60_000 }, async () => {
    const home = tempDir();
    const dir = tempDir();
    const config = join(dir, 'taskmaster.config.json');
    const bin = fakeClaudeBin(dir);
    writeFileSync(config, JSON.stringify({ port: 0, claudeHome: join(dir, 'claude'), dataDir: join(dir, 'data') }));
    const child = spawn(process.execPath, [SHIM, 'serve', '--config', config], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (out += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (err += chunk));
    const closed = once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
    try {
      await vi.waitFor(() => expect(out).toMatch(/^taskmaster listening on http:\/\/127\.0\.0\.1:\d+\n$/), { timeout: 30_000, interval: 50 });
      const url = /http:\/\/127\.0\.0\.1:\d+/.exec(out)?.[0] ?? '';

      const sessions = await fetch(`${url}/api/sessions`);
      const ledger = await fetch(`${url}/api/ledger`);

      expect(sessions.status).toBe(200);
      expect(await sessions.json()).toEqual([]);
      expect(await ledger.json()).toEqual([]);
    } finally {
      child.kill('SIGTERM');
    }
    const [code, signal] = await closed;

    expect({ code, signal }).toEqual({ code: 0, signal: null });
    expect(err).toBe('');
    expect(readdirSync(home)).toEqual([]);   // no ~/.claude was made under the HOME the server ran with
    expect(readdirSync(join(dir, 'data')).toSorted()).toEqual(['autopilot', 'dispatch', 'glossary', 'kb', 'learn', 'ledger', 'sessions', 'statusline']);
  });

  it('says why and exits 1 when the server cannot start, and 2 for a config option that is blank', { timeout: 60_000 }, async () => {
    const home = tempDir();
    const dir = tempDir();
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const config = join(dir, 'taskmaster.config.json');
    writeFileSync(config, JSON.stringify({ port: (blocker.address() as AddressInfo).port, claudeHome: join(dir, 'claude'), dataDir: join(dir, 'data') }));
    try {
      const bin = fakeClaudeBin(dir);
      const taken = await runShim(['serve', '--config', config], { home, bin });
      const blank = await runShim(['serve', '--config', ' '], { home, bin });

      expect(taken.code).toBe(1);
      expect(taken.out).toBe('');
      expect(taken.err).toMatch(/^taskmaster: .*EADDRINUSE/);
      expect(blank.code).toBe(2);
      expect(blank.err).toContain('--config needs a path');
      // The boot finds the port taken before it asks `claude` for anything (a second instance reads and writes nothing, final minor 6). The
      // fake `claude` is first on the PATH, so that were the order to change it is the fake one that is asked, and it keeps a log.
      expect(existsSync(join(dir, 'claude-calls.log'))).toBe(false);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('installs and uninstalls into the settings file it is given, and never into HOME', { timeout: 30_000 }, async () => {
    const home = tempDir();
    const settings = join(tempDir(), 'settings.json');
    writeFileSync(settings, '{}\n');

    const install = await runShim(['install-hooks', '--settings', settings, '--hook', FAKE_HOOK], { home });
    const afterInstall = readJson(settings);
    const uninstall = await runShim(['uninstall-hooks', '--settings', settings], { home });

    expect(install.code).toBe(0);
    expect(Object.keys(afterInstall.hooks)).toEqual(ALL_EVENTS);
    expect(uninstall.code).toBe(0);
    expect(readJson(settings)).toEqual({});
    expect(readdirSync(home)).toEqual([]);   // no ~/.claude was made under the HOME the shim ran with
  });
  it('installs and uninstalls the statusline into the settings file it is given, and never into HOME', { timeout: 30_000 }, async () => {
    const home = tempDir();
    const settings = join(tempDir(), 'settings.json');
    writeFileSync(settings, `${JSON.stringify({ statusLine: { type: 'command', command: MEETS_STATUSLINE } }, null, 2)}\n`);
    const original = readFileSync(settings, 'utf8');

    const install = await runShim(['install-statusline', '--settings', settings], { home });
    const afterInstall = readJson(settings);
    const uninstall = await runShim(['uninstall-statusline', '--settings', settings], { home });

    expect(install.code).toBe(0);
    expect(afterInstall.statusLine.command).toBe(installedCommand(MEETS_STATUSLINE));
    expect(uninstall.code).toBe(0);
    expect(readFileSync(settings, 'utf8')).toBe(original);
    expect(readdirSync(home)).toEqual([]);   // no ~/.claude was made under the HOME the shim ran with
  });
});
