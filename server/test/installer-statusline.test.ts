import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  STATUSLINE_MARKER,
  SettingsError,
  defaultStatuslineScriptPath,
  installStatusline,
  readStatuslineCommand,
  shellQuote,
  shellUnquote,
  statuslineCommand,
  uninstallStatusline,
} from '../src/installer';
import { useTempDirs } from './helpers/temp';

// The statusLine half of the installer: Claude Code's statusLine command becomes hooks/taskmaster_statusline.py, which runs the command
// that was there after it (--then), and uninstalling puts that command back. Every test works on a settings file inside a temp
// directory and passes its path explicitly: nothing here can reach ~/.claude. The settings I/O (backup, atomic write, modes) is the
// one install-hooks uses, which installer.test.ts covers in depth; here it is checked once for each of the two commands.

const SCRIPT = '/Users/meet/workspace/meet-taskmaster/hooks/taskmaster_statusline.py';
const DATA = '/Users/meet/workspace/meet-taskmaster/data/statusline';
const MEETS_COMMAND = 'bash /Users/meet/.claude/statusline-command.sh';
const NOW = (): Date => new Date('2026-10-23T10:15:30.123Z');
const LATER = (): Date => new Date('2026-10-23T11:00:00.000Z');
const BACKUP_SUFFIX = 'settings.json.taskmaster.2026-10-23T10-15-30-123Z';
// A command with each of the characters the shell reads inside double quotes: a double quote, a dollar sign, a backslash and a backtick.
const TRICKY = String.raw`printf '%s %s\n' "say \"hi\"" '$HOME'; echo "$((6 * 7)) ` + '`echo tick`' + String.raw` back\\slash"`;

const tempDir = useTempDirs('taskmaster-installer-statusline-');

/** A settings path in a fresh temp directory, with `content` written to it (an object is written as JSON; null writes nothing). */
function settingsFile(content: unknown): string {
  const path = join(tempDir(), 'claude', 'settings.json');
  if (content !== null) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
  return path;
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
}

function backups(settingsPath: string): string[] {
  const dir = join(dirname(settingsPath), 'backups');
  return existsSync(dir) ? readdirSync(dir).toSorted() : [];
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

/** Settings shaped like Meet's: a statusLine command of his own, the taskmaster hooks, and keys the installer must not touch. */
const MEETS_SETTINGS = {
  model: 'opus',
  env: { A: '1' },
  hooks: { Stop: [{ hooks: [{ type: 'command', command: 'python3 "/Users/meet/workspace/meet-taskmaster/hooks/taskmaster_hook.py" Stop', timeout: 5, async: true }] }] },
  statusLine: { type: 'command', command: MEETS_COMMAND },
  permissions: { allow: ['Bash(ls:*)'] },
};

const install = (settingsPath: string, over: Partial<Parameters<typeof installStatusline>[0]> = {}): ReturnType<typeof installStatusline> =>
  installStatusline({ settingsPath, scriptPath: SCRIPT, statuslineDir: DATA, now: NOW, ...over });

// ---------------------------------------------------------------------------------------------------------------------
// The command it writes, and reading it back
// ---------------------------------------------------------------------------------------------------------------------

describe('shellQuote and shellUnquote', () => {
  const values = ['', 'plain', 'with spaces', 'say "hi"', '$HOME and ${PATH}', 'back\\slash', 'a `tick`', "single 'quotes'", 'line\nbreak', '\\"$`', 'naïve 😀', TRICKY, MEETS_COMMAND];

  it('puts a value in double quotes with the four characters a shell reads there escaped: \\ " $ and the backtick', () => {
    expect(shellQuote(MEETS_COMMAND)).toBe('"bash /Users/meet/.claude/statusline-command.sh"');
    expect(shellQuote('a"b$c\\d`e')).toBe('"a\\"b\\$c\\\\d\\`e"');
    expect(shellQuote('')).toBe('""');
  });

  it('reads back exactly what it wrote, whatever is in the value', () => {
    for (const value of values) expect(shellUnquote(shellQuote(value)), value).toBe(value);
  });

  it('reads nothing that it would not have written', () => {
    for (const word of ['plain', '"open', 'closed"', '"a"b"', '"a\\nb"', '"a$b"', '"a`b`"', '"a\\"', "'single'", '"a" "b"', '"\\x"']) {
      expect(shellUnquote(word), word).toBeNull();
    }
  });
});

describe('statuslineCommand', () => {
  it('runs the wrapper with python3 -I -S, the script and the statusline directory quoted, and the command it wraps after --then', () => {
    expect(statuslineCommand(SCRIPT, DATA, MEETS_COMMAND)).toBe(`python3 -I -S "${SCRIPT}" --data "${DATA}" --then "${MEETS_COMMAND}"`);
    expect(statuslineCommand(SCRIPT, DATA, MEETS_COMMAND)).toContain(STATUSLINE_MARKER);
    expect(STATUSLINE_MARKER).toBe('taskmaster_statusline.py');
  });

  it('has no --then when there was no statusline command before it', () => {
    expect(statuslineCommand(SCRIPT, DATA, null)).toBe(`python3 -I -S "${SCRIPT}" --data "${DATA}"`);
  });

  it('escapes what a shell reads inside double quotes, in every value', () => {
    expect(statuslineCommand('/a/$HOME/"q"/taskmaster_statusline.py', '/d/`x`/back\\slash', 'echo "$1"')).toBe(
      'python3 -I -S "/a/\\$HOME/\\"q\\"/taskmaster_statusline.py" --data "/d/\\`x\\`/back\\\\slash" --then "echo \\"\\$1\\""',
    );
  });
});

describe('readStatuslineCommand', () => {
  it('reads the script, the directory and the wrapped command back from a command statuslineCommand made', () => {
    const odd = { script: '/p ath/$HOME/"q"/taskmaster_statusline.py', dir: '/d/`x`/back\\slash/ --then "y"' };
    for (const previous of [MEETS_COMMAND, TRICKY, '', 'a" --then "b', null]) {
      expect(readStatuslineCommand(statuslineCommand(odd.script, odd.dir, previous)), String(previous)).toEqual({ scriptPath: odd.script, statuslineDir: odd.dir, previous });
    }
  });

  it('reads nothing from a command that is not exactly of that form', () => {
    const ours = statuslineCommand(SCRIPT, DATA, MEETS_COMMAND);
    const others = [
      MEETS_COMMAND,
      '',
      `${ours} --extra`,
      `FOO=1 ${ours}`,
      ours.replace('python3 -I -S', 'python3'),
      `python3 -I -S "${SCRIPT}" --then "${MEETS_COMMAND}"`,
      `python3 -I -S "${SCRIPT}" --data "${DATA}" --then ${MEETS_COMMAND}`,
      `python3 -I -S "${SCRIPT}" --data "${DATA}" --then "echo $HOME"`,   // a $ the shell would have expanded: not what was written
    ];
    for (const command of others) expect(readStatuslineCommand(command), command).toBeNull();
  });
});

describe('defaultStatuslineScriptPath', () => {
  it('is hooks/taskmaster_statusline.py of this repository, an absolute path to a file that exists', () => {
    expect(defaultStatuslineScriptPath()).toBe(fileURLToPath(new URL('../../hooks/taskmaster_statusline.py', import.meta.url)));
    expect(isAbsolute(defaultStatuslineScriptPath())).toBe(true);
    expect(existsSync(defaultStatuslineScriptPath())).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------------------------------------------------

describe('installStatusline', () => {
  it('wraps the statusline command that is there, and leaves every other setting as it was', () => {
    const path = settingsFile(MEETS_SETTINGS);

    const result = install(path);

    expect(result).toMatchObject({ settingsPath: path, status: 'added', changed: true, previous: MEETS_COMMAND });
    const settings = readJson(path);
    expect(settings.statusLine).toEqual({ type: 'command', command: statuslineCommand(SCRIPT, DATA, MEETS_COMMAND) });
    expect(result.statusLine).toEqual(settings.statusLine);
    expect({ ...settings, statusLine: MEETS_SETTINGS.statusLine }).toEqual(MEETS_SETTINGS);
    expect(Object.keys(settings)).toEqual(Object.keys(MEETS_SETTINGS));   // statusLine keeps its place among the keys
  });

  it('keeps the other keys of the statusLine object where they are', () => {
    const path = settingsFile({ statusLine: { type: 'command', command: MEETS_COMMAND, padding: 0 } });

    install(path);

    expect(readJson(path).statusLine).toEqual({ type: 'command', command: statuslineCommand(SCRIPT, DATA, MEETS_COMMAND), padding: 0 });
    expect(Object.keys(readJson(path).statusLine)).toEqual(['type', 'command', 'padding']);
  });

  it('adds a statusLine of its own, with no --then, when there is none', () => {
    for (const content of [{ model: 'opus' }, { model: 'opus', statusLine: null }, {}]) {
      const path = settingsFile(content);

      const result = install(path);

      expect(result, JSON.stringify(content)).toMatchObject({ status: 'added', changed: true, previous: null });
      expect(readJson(path).statusLine).toEqual({ type: 'command', command: statuslineCommand(SCRIPT, DATA, null) });
      expect(readJson(path).model).toBe(content.model);
    }
  });

  it('backs the file up first and replaces it in one step, with the mode it had', () => {
    const path = settingsFile(MEETS_SETTINGS);
    chmodSync(path, 0o640);
    const original = readFileSync(path, 'utf8');
    const inode = statSync(path).ino;

    const result = install(path);

    expect(result.backupPath).toBe(join(dirname(path), 'backups', BACKUP_SUFFIX));
    expect(readFileSync(result.backupPath ?? '', 'utf8')).toBe(original);
    expect(statSync(path).ino).not.toBe(inode);   // a new file renamed over the old one: a reader sees one or the other, whole
    expect(modeOf(path)).toBe(0o640);
    expect(modeOf(result.backupPath ?? '')).toBe(0o640);
    expect(readdirSync(dirname(path)).toSorted()).toEqual(['backups', 'settings.json']);
    expect(readFileSync(path, 'utf8')).toBe(`${JSON.stringify(readJson(path), null, 2)}\n`);
  });

  it('creates the settings file when there is none, readable by its owner only, with nothing to back up', () => {
    const path = settingsFile(null);

    const result = install(path);

    expect(result).toMatchObject({ status: 'added', previous: null, backupPath: null });
    expect(readJson(path)).toEqual({ statusLine: { type: 'command', command: statuslineCommand(SCRIPT, DATA, null) } });
    expect(modeOf(path)).toBe(0o600);
  });

  it('is idempotent: a second run reports unchanged and writes neither the settings nor a backup', () => {
    const path = settingsFile(MEETS_SETTINGS);
    install(path);
    const installed = readFileSync(path, 'utf8');
    const modifiedAt = statSync(path).mtimeMs;

    const second = install(path, { now: LATER });

    expect(second).toMatchObject({ status: 'unchanged', changed: false, backupPath: null, previous: MEETS_COMMAND });
    expect(second.statusLine).toEqual(readJson(path).statusLine);
    expect(readFileSync(path, 'utf8')).toBe(installed);
    expect(statSync(path).mtimeMs).toBe(modifiedAt);
    expect(backups(path)).toEqual([BACKUP_SUFFIX]);
  });

  it('never wraps its own command: it reports updated, and wraps the same command, when the script or the directory has moved', () => {
    const path = settingsFile(MEETS_SETTINGS);
    install(path, { scriptPath: '/old/place/hooks/taskmaster_statusline.py', statuslineDir: '/old/place/data/statusline' });

    const moved = install(path, { now: LATER });

    expect(moved).toMatchObject({ status: 'updated', changed: true, previous: MEETS_COMMAND });
    expect(readJson(path).statusLine.command).toBe(statuslineCommand(SCRIPT, DATA, MEETS_COMMAND));
    expect(backups(path)).toHaveLength(2);
  });

  it('keeps a wrapped command that holds quotes, dollar signs and backslashes exactly as it was', () => {
    const path = settingsFile({ statusLine: { type: 'command', command: TRICKY } });

    const first = install(path);
    const second = install(path, { now: LATER });

    expect(first.previous).toBe(TRICKY);
    expect(second).toMatchObject({ status: 'unchanged', previous: TRICKY });
  });

  it('refuses a statusLine that is not a command statusLine, and changes nothing, not even a backup', () => {
    const odd: unknown[] = ['text', 7, [], { type: 'static', text: 'x' }, { type: 'command' }, { type: 'command', command: 5 }, { command: MEETS_COMMAND }];
    for (const statusLine of odd) {
      const path = settingsFile({ statusLine });
      const before = readFileSync(path, 'utf8');

      expect(() => install(path), JSON.stringify(statusLine)).toThrow(SettingsError);
      expect(() => install(path), JSON.stringify(statusLine)).toThrow('"statusLine"');
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect(backups(path)).toEqual([]);
    }
  });

  it('refuses a statusLine of its own that it cannot read back, rather than lose the command it wraps', () => {
    const edited = `FOO=1 ${statuslineCommand(SCRIPT, DATA, MEETS_COMMAND)}`;
    const path = settingsFile({ statusLine: { type: 'command', command: edited } });

    expect(() => install(path)).toThrow(SettingsError);
    expect(() => install(path)).toThrow(STATUSLINE_MARKER);
    expect(readJson(path).statusLine.command).toBe(edited);
    expect(backups(path)).toEqual([]);
  });

  it('refuses a settings file it cannot read as settings, in the words install-hooks uses', () => {
    for (const [content, message] of [['{ nope', 'not valid JSON'], ['[1]', 'JSON object']] as const) {
      const path = settingsFile(content);

      expect(() => install(path), content).toThrow(SettingsError);
      expect(() => install(path), content).toThrow(message);
      expect(readFileSync(path, 'utf8')).toBe(content);
    }
  });

  // A file that is read-only cannot be written, but root writes to it anyway.
  it.skipIf(process.getuid?.() === 0)('leaves a settings file that is read-only alone, before it has backed anything up', () => {
    const path = settingsFile(MEETS_SETTINGS);
    chmodSync(path, 0o444);
    try {
      expect(() => install(path)).toThrow('read-only');
      expect(backups(path)).toEqual([]);
      expect(readJson(path)).toEqual(MEETS_SETTINGS);
    } finally {
      chmodSync(path, 0o644);
    }
  });
});

describe('installStatusline with dryRun', () => {
  it('works out what a real run would do, and writes nothing: not the settings, not a backup, not a temporary file', () => {
    const path = settingsFile(MEETS_SETTINGS);
    const copy = settingsFile(MEETS_SETTINGS);
    const before = readFileSync(path, 'utf8');
    const modifiedAt = statSync(path).mtimeMs;

    const dry = install(path, { dryRun: true });
    const real = install(copy);

    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(statSync(path).mtimeMs).toBe(modifiedAt);
    expect(readdirSync(dirname(path))).toEqual(['settings.json']);
    expect({ ...dry, settingsPath: copy, backupPath: null }).toEqual({ ...real, backupPath: null });
    expect(JSON.stringify(dry.statusLine)).toBe(JSON.stringify(readJson(copy).statusLine));   // the object, key order and all
    expect(dry.backupPath).toBe(join(dirname(path), 'backups', BACKUP_SUFFIX));
    expect(real.backupPath).toBe(join(dirname(copy), 'backups', BACKUP_SUFFIX));
  });

  it('names no backup, and makes no directory, when there is no settings file or nothing would change', () => {
    const missing = settingsFile(null);
    const installed = settingsFile(MEETS_SETTINGS);
    install(installed);

    const fresh = install(missing, { dryRun: true });
    const again = install(installed, { dryRun: true, now: LATER });

    expect(fresh).toMatchObject({ status: 'added', changed: true, backupPath: null });
    expect(existsSync(dirname(missing))).toBe(false);
    expect(again).toMatchObject({ status: 'unchanged', changed: false, backupPath: null });
    expect(backups(installed)).toEqual([BACKUP_SUFFIX]);
  });

  it('refuses what a real run would refuse', () => {
    const path = settingsFile({ statusLine: 'text' });

    expect(() => install(path, { dryRun: true })).toThrow(SettingsError);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// uninstall
// ---------------------------------------------------------------------------------------------------------------------

describe('uninstallStatusline', () => {
  it('puts the statusline command back as it was before the install: the settings file is the one from before, byte for byte', () => {
    const path = settingsFile(MEETS_SETTINGS);
    const original = readFileSync(path, 'utf8');
    install(path);

    const result = uninstallStatusline({ settingsPath: path, now: LATER });

    expect(result).toMatchObject({ settingsPath: path, changed: true, restored: MEETS_COMMAND });
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('restores a wrapped command with a double quote, a dollar sign and a backslash in it, exactly', () => {
    const previous = String.raw`printf "%s\n" "a \"quoted\" word" '$HOME' "C:\\path\\to" ; echo $((1 + 1))`;
    const path = settingsFile({ statusLine: { type: 'command', command: previous, padding: 2 } });
    const original = readFileSync(path, 'utf8');
    install(path);
    expect(readJson(path).statusLine.command).toContain('\\"');   // it went through the quoting

    const result = uninstallStatusline({ settingsPath: path, now: LATER });

    expect(result.restored).toBe(previous);
    expect(readJson(path).statusLine).toEqual({ type: 'command', command: previous, padding: 2 });
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('removes the statusLine when there was none before the install', () => {
    const path = settingsFile({ model: 'opus', env: { A: '1' } });
    const original = readFileSync(path, 'utf8');
    install(path);

    const result = uninstallStatusline({ settingsPath: path, now: LATER });

    expect(result).toMatchObject({ changed: true, restored: null });
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('backs the file up first, as it was', () => {
    const path = settingsFile(MEETS_SETTINGS);
    install(path);
    const installed = readFileSync(path, 'utf8');

    const result = uninstallStatusline({ settingsPath: path, now: LATER });

    expect(result.backupPath).toBe(join(dirname(path), 'backups', 'settings.json.taskmaster.2026-10-23T11-00-00-000Z'));
    expect(readFileSync(result.backupPath ?? '', 'utf8')).toBe(installed);
  });

  it('does nothing, and writes nothing, when there is no statusLine of its own', () => {
    const cases: unknown[] = [MEETS_SETTINGS, { model: 'opus' }, { statusLine: null }, { statusLine: 'text' }, { statusLine: { type: 'command', command: 5 } }];
    for (const content of cases) {
      const path = settingsFile(content);
      const before = readFileSync(path, 'utf8');

      expect(uninstallStatusline({ settingsPath: path, now: NOW }), JSON.stringify(content)).toEqual({ settingsPath: path, backupPath: null, changed: false, restored: null });
      expect(readFileSync(path, 'utf8')).toBe(before);
      expect(backups(path)).toEqual([]);
    }
    const missing = settingsFile(null);
    expect(uninstallStatusline({ settingsPath: missing, now: NOW }).changed).toBe(false);
    expect(existsSync(dirname(missing))).toBe(false);
  });

  it('is idempotent: once the command is back, a second run changes nothing', () => {
    const path = settingsFile(MEETS_SETTINGS);
    install(path);
    uninstallStatusline({ settingsPath: path, now: LATER });
    const after = readFileSync(path, 'utf8');

    const again = uninstallStatusline({ settingsPath: path, now: LATER });

    expect(again.changed).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(after);
    expect(backups(path)).toHaveLength(2);   // the install's and the first uninstall's
  });

  it('refuses a statusLine of its own that it cannot read back, and changes nothing', () => {
    const edited = statuslineCommand(SCRIPT, DATA, MEETS_COMMAND).replace(' --then "', ' --then  "');
    const path = settingsFile({ statusLine: { type: 'command', command: edited } });

    expect(() => uninstallStatusline({ settingsPath: path, now: NOW })).toThrow(SettingsError);
    expect(readJson(path).statusLine.command).toBe(edited);
    expect(backups(path)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The installed command, run by a shell as Claude Code runs a statusLine command
// ---------------------------------------------------------------------------------------------------------------------

async function runShell(command: string, stdin: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn('/bin/sh', ['-c', command], { stdio: 'pipe' });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  child.stdin.on('error', () => undefined);
  child.stdin.end(stdin);
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stdout, stderr };
}

describe('the installed statusLine command, run by a shell', () => {
  const SID = '3f0c8a52-6d1e-4b7a-9c35-0e2f7a1b8d44';
  const status = JSON.stringify({ session_id: SID, model: { id: 'claude-opus-5-5' }, context_window: { context_window_size: 1_000_000 } });

  it('writes the status JSON for the board and prints what the wrapped command prints, quotes, dollar signs and backslashes and all', async () => {
    const dir = join(tempDir(), 'statusline');
    const path = settingsFile({ statusLine: { type: 'command', command: TRICKY } });
    install(path, { scriptPath: defaultStatuslineScriptPath(), statuslineDir: dir });

    const wrapped = await runShell(readJson(path).statusLine.command, status);
    const alone = await runShell(TRICKY, status);

    expect(alone.stdout).toBe('say "hi" $HOME\n42 tick back\\slash\n');
    expect(wrapped).toEqual(alone);
    expect(readFileSync(join(dir, `${SID}.json`), 'utf8')).toBe(status);
  });

  it('prints nothing and exits 0 when it wraps no command, and still writes the file', async () => {
    const dir = join(tempDir(), 'statusline');
    const path = settingsFile({});
    install(path, { scriptPath: defaultStatuslineScriptPath(), statuslineDir: dir });

    const run = await runShell(readJson(path).statusLine.command, status);

    expect(run).toEqual({ code: 0, stdout: '', stderr: '' });
    expect(readFileSync(join(dir, `${SID}.json`), 'utf8')).toBe(status);
  });
});
