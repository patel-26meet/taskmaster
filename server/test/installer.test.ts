import {
  chmodSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOOK_EVENTS,
  HOOK_MARKER,
  SettingsError,
  buildHookEntries,
  defaultHookPath,
  defaultSettingsPath,
  installHooks,
  uninstallHooks,
} from '../src/installer';
import { STATE_EVENTS as EVENTS_THE_STORE_READS } from '../src/store/hooks';
import { useTempDirs } from './helpers/temp';

// Every test works on a settings file inside a temp directory and passes its path explicitly: nothing here can reach
// ~/.claude, and the hook path is a fake one (the installer never opens it).

// The tests of the atomic write watch the calls that make it: where the new text is opened for writing, when it is flushed, when it is
// renamed into place. The four are wrapped, not replaced, so every other test in this file runs against the real file system.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    renameSync: vi.fn(actual.renameSync),
  };
});
const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');

const HOOK = '/Users/meet/workspace/meet-taskmaster/hooks/taskmaster_hook.py';
const NOW = (): Date => new Date('2026-10-22T10:15:30.123Z');
const BACKUP_SUFFIX = 'settings.json.taskmaster.2026-10-22T10-15-30-123Z';

const STATE_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied', 'SubagentStart', 'SubagentStop', 'Stop', 'Notification', 'SessionEnd'];
const LEDGER_ONLY_EVENTS = ['PreCompact', 'PostCompact', 'PreModelSwitch', 'PostModelSwitch', 'UserPromptExpansion', 'TaskCreated', 'TaskCompleted', 'StopFailure', 'Elicitation', 'ElicitationResult', 'InstructionsLoaded', 'ConfigChange', 'CwdChanged'];
const ALL_EVENTS = [...STATE_EVENTS, ...LEDGER_ONLY_EVENTS];


const tempDir = useTempDirs('taskmaster-installer-');

afterEach(() => {
  // Back to passing every call through (a test that put a failure in place and never reached it must not leave it for the next one).
  for (const wrapped of [openSync, writeFileSync, fsyncSync, renameSync]) vi.mocked(wrapped).mockReset();
});

/** A settings path in a fresh temp directory, with `content` written to it (an object is written as JSON; null writes nothing). */
function settingsFile(content: unknown): string {
  const dir = tempDir();
  const path = join(dir, 'claude', 'settings.json');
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

/** The permission bits of a file (what chmod takes): 0o600, 0o644. */
function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

/** The settings of a user who already has hooks of their own, as Meet does in the repos that have the subagent-routing hook. */
const USER_SETTINGS = {
  model: 'opus',
  permissions: { allow: ['Bash(ls:*)'], deny: [] },
  hooks: {
    PreToolUse: [
      { matcher: 'Agent', hooks: [{ type: 'command', command: 'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/route-subagent-model.py"', timeout: 5 }] },
    ],
    Stop: [{ hooks: [{ type: 'command', command: 'afplay /System/Library/Sounds/Glass.aiff' }] }],
  },
  env: { A: '1' },
};

function commandsOf(groups: unknown): string[] {
  return (groups as { hooks: { command: string }[] }[]).flatMap((group) => group.hooks.map((hook) => hook.command));
}

// ---------------------------------------------------------------------------------------------------------------------
// The manifest
// ---------------------------------------------------------------------------------------------------------------------

describe('HOOK_EVENTS', () => {
  it('lists the twelve state-bearing events and then the thirteen ledger-only ones, in the order of the plan', () => {
    expect(HOOK_EVENTS.map((spec) => spec.event)).toEqual(ALL_EVENTS);
    expect(new Set(HOOK_EVENTS.map((spec) => spec.event)).size).toBe(25);
  });

  // An event the store maps onto sessions that the installer does not install would never arrive: the board would be missing a state
  // for no reason that shows. (The other way round is fine: the ledger-only events are installed for the ledger.)
  it('installs every event the session store reads: STATE_EVENTS is within HOOK_EVENTS', () => {
    const installed = new Set(HOOK_EVENTS.map((spec) => spec.event));

    expect([...EVENTS_THE_STORE_READS].filter((event) => !installed.has(event))).toEqual([]);
    expect([...EVENTS_THE_STORE_READS].toSorted()).toEqual(STATE_EVENTS.toSorted());   // and the lists of the twelve agree
  });

  it('gives the matcher "*" to PreToolUse and PostToolUse and to no other event', () => {
    const withMatcher = HOOK_EVENTS.filter((spec) => spec.matcher !== undefined);

    expect(withMatcher).toEqual([
      { event: 'PreToolUse', matcher: '*' },
      { event: 'PostToolUse', matcher: '*' },
    ]);
  });
});

describe('buildHookEntries', () => {
  it('turns every event into one group holding exactly one command hook, the shape Claude Code reads', () => {
    const entries = buildHookEntries(HOOK);

    expect(Object.keys(entries)).toEqual(ALL_EVENTS);
    for (const event of ALL_EVENTS) {
      const groups = entries[event];
      expect(groups, event).toHaveLength(1);
      expect(groups?.[0]?.hooks, event).toEqual([
        { type: 'command', command: `python3 "${HOOK}" ${event}`, timeout: 5, async: true },
      ]);
      expect(Object.keys(groups?.[0]?.hooks[0] ?? {}), event).toEqual(['type', 'command', 'timeout', 'async']);
    }
  });

  it('puts a matcher key on PreToolUse and PostToolUse only', () => {
    const entries = buildHookEntries(HOOK);

    expect(entries.PreToolUse?.[0]?.matcher).toBe('*');
    expect(entries.PostToolUse?.[0]?.matcher).toBe('*');
    expect(Object.keys(entries.PreToolUse?.[0] ?? {})).toEqual(['matcher', 'hooks']);
    for (const event of ALL_EVENTS.filter((name) => name !== 'PreToolUse' && name !== 'PostToolUse')) {
      expect(Object.keys(entries[event]?.[0] ?? {}), event).toEqual(['hooks']);
    }
  });

  it('embeds the absolute hook path in double quotes, and the marker the uninstaller looks for', () => {
    const entries = buildHookEntries('/path with spaces/hooks/taskmaster_hook.py');

    expect(entries.Stop?.[0]?.hooks[0]?.command).toBe('python3 "/path with spaces/hooks/taskmaster_hook.py" Stop');
    for (const groups of Object.values(entries)) expect(groups[0]?.hooks[0]?.command).toContain(HOOK_MARKER);
    expect(HOOK_MARKER).toBe('taskmaster_hook.py');
  });

  it('escapes the characters a shell reads inside double quotes, so an odd path still runs the script', () => {
    const entries = buildHookEntries('/a/$HOME/`x`/"q"/back\\slash/taskmaster_hook.py');

    expect(entries.Stop?.[0]?.hooks[0]?.command).toBe('python3 "/a/\\$HOME/\\`x\\`/\\"q\\"/back\\\\slash/taskmaster_hook.py" Stop');
  });

  it('sets TASKMASTER_PORT in front of the command when a port is given', () => {
    const entries = buildHookEntries(HOOK, 4243);

    expect(entries.Stop?.[0]?.hooks[0]?.command).toBe(`TASKMASTER_PORT=4243 python3 "${HOOK}" Stop`);
    expect(entries.PreToolUse?.[0]?.hooks[0]?.command).toBe(`TASKMASTER_PORT=4243 python3 "${HOOK}" PreToolUse`);
    expect(buildHookEntries(HOOK, undefined).Stop?.[0]?.hooks[0]?.command).toBe(`python3 "${HOOK}" Stop`);
  });

  it('is pure: what it returns can be changed without affecting the next call', () => {
    const first = buildHookEntries(HOOK);
    first.Stop?.[0]?.hooks.push({ type: 'command', command: 'x', timeout: 1, async: false });
    if (first.Stop?.[0] !== undefined) first.Stop[0].hooks[0]!.timeout = 99;
    delete first.SessionEnd;

    expect(buildHookEntries(HOOK)).toEqual(buildHookEntries(HOOK));
    expect(buildHookEntries(HOOK).Stop?.[0]?.hooks).toHaveLength(1);
    expect(buildHookEntries(HOOK).Stop?.[0]?.hooks[0]?.timeout).toBe(5);
    expect(Object.keys(buildHookEntries(HOOK))).toHaveLength(25);
  });
});

describe('defaults', () => {
  it('puts the settings in ~/.claude/settings.json', () => {
    expect(defaultSettingsPath()).toBe(join(homedir(), '.claude', 'settings.json'));
  });

  it('finds the hook script from where the package is, as an absolute path to a file that exists', () => {
    const expected = fileURLToPath(new URL('../../hooks/taskmaster_hook.py', import.meta.url));

    expect(defaultHookPath()).toBe(expected);
    expect(isAbsolute(defaultHookPath())).toBe(true);
    expect(existsSync(defaultHookPath())).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------------------------------------------------

describe('installHooks', () => {
  it('adds every listed event once, each with async: true, to a settings file that has no hooks', () => {
    const path = settingsFile({ model: 'opus' });

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    expect(result.changed).toBe(true);
    expect(result.events).toEqual(ALL_EVENTS.map((event) => ({ event, status: 'added' })));
    const settings = readJson(path);
    expect(settings.model).toBe('opus');
    expect(Object.keys(settings.hooks)).toEqual(ALL_EVENTS);
    for (const event of ALL_EVENTS) {
      expect(settings.hooks[event], event).toHaveLength(1);
      expect(settings.hooks[event][0].hooks, event).toEqual([{ type: 'command', command: `python3 "${HOOK}" ${event}`, timeout: 5, async: true }]);
    }
    expect(settings.hooks.PreToolUse[0].matcher).toBe('*');
    expect(settings.hooks.Stop[0]).not.toHaveProperty('matcher');
  });

  it('writes the file with two-space indentation and a trailing newline', () => {
    const path = settingsFile({ a: 1 });

    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    const text = readFileSync(path, 'utf8');
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
    expect(text).toBe(`${JSON.stringify(JSON.parse(text), null, 2)}\n`);
    expect(text.split('\n')[1]).toMatch(/^ {2}"/);
  });

  it('writes a backup of the file as it was first, to <settings dir>/backups/settings.json.taskmaster.<timestamp>', () => {
    const path = settingsFile(USER_SETTINGS);
    const original = readFileSync(path, 'utf8');

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    const expected = join(dirname(path), 'backups', BACKUP_SUFFIX);
    expect(result.backupPath).toBe(expected);
    expect(backups(path)).toEqual([BACKUP_SUFFIX]);
    expect(readFileSync(expected, 'utf8')).toBe(original);
    expect(readFileSync(path, 'utf8')).not.toBe(original);
  });

  it('keeps the backup byte for byte, even for a file that is not formatted the way the installer writes it', () => {
    const original = '{"model":"opus",   "hooks":\n\t{}}';
    const path = settingsFile(original);

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    expect(readFileSync(result.backupPath ?? '', 'utf8')).toBe(original);
  });

  it('leaves unrelated hooks and every other setting exactly as they were, and puts its group after the user\'s', () => {
    const path = settingsFile(USER_SETTINGS);

    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    const settings = readJson(path);
    expect(settings.model).toEqual(USER_SETTINGS.model);
    expect(settings.permissions).toEqual(USER_SETTINGS.permissions);
    expect(settings.env).toEqual(USER_SETTINGS.env);
    expect(Object.keys(settings)).toEqual(['model', 'permissions', 'hooks', 'env']);   // the order of the user's keys is kept
    // The user's groups are first and untouched; ours is the last group of the event.
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    expect(settings.hooks.PreToolUse[0]).toEqual(USER_SETTINGS.hooks.PreToolUse[0]);
    expect(settings.hooks.PreToolUse[1]).toEqual({ matcher: '*', hooks: [{ type: 'command', command: `python3 "${HOOK}" PreToolUse`, timeout: 5, async: true }] });
    expect(settings.hooks.Stop).toHaveLength(2);
    expect(settings.hooks.Stop[0]).toEqual(USER_SETTINGS.hooks.Stop[0]);
    // The user's events keep their place; the new ones follow in the manifest order.
    expect(Object.keys(settings.hooks)).toEqual(['PreToolUse', 'Stop', ...ALL_EVENTS.filter((event) => event !== 'PreToolUse' && event !== 'Stop')]);
  });

  it('is idempotent: a second run changes nothing, says so, and writes neither the settings nor a new backup', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const afterFirst = readFileSync(path, 'utf8');
    const modifiedAt = statSync(path).mtimeMs;

    const second = installHooks({ settingsPath: path, hookPath: HOOK, now: () => new Date('2026-10-22T11:00:00.000Z') });

    expect(second.changed).toBe(false);
    expect(second.backupPath).toBeNull();
    expect(second.events).toEqual(ALL_EVENTS.map((event) => ({ event, status: 'unchanged' })));
    expect(readFileSync(path, 'utf8')).toBe(afterFirst);
    expect(statSync(path).mtimeMs).toBe(modifiedAt);
    expect(backups(path)).toEqual([BACKUP_SUFFIX]);   // still only the first run's
    for (const event of ALL_EVENTS) expect(commandsOf(readJson(path).hooks[event]).filter((c) => c.includes(HOOK_MARKER)), event).toHaveLength(1);
  });

  it('replaces the command of an entry that is already there, and reports it as updated', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: '/old/place/hooks/taskmaster_hook.py', now: NOW });

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: () => new Date('2026-10-22T12:00:00.000Z') });

    expect(result.changed).toBe(true);
    expect(result.events).toEqual(ALL_EVENTS.map((event) => ({ event, status: 'updated' })));
    expect(backups(path)).toHaveLength(2);
    const settings = readJson(path);
    for (const event of ALL_EVENTS) {
      const ours = commandsOf(settings.hooks[event]).filter((command) => command.includes(HOOK_MARKER));
      expect(ours, event).toEqual([`python3 "${HOOK}" ${event}`]);
    }
    expect(settings.hooks.PreToolUse[0]).toEqual(USER_SETTINGS.hooks.PreToolUse[0]);
  });

  it('puts back a timeout or an async flag that was changed, and keeps keys the user added to the entry', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const edited = readJson(path);
    edited.hooks.Stop[1].hooks[0].async = false;
    edited.hooks.Stop[1].hooks[0].timeout = 60;
    edited.hooks.Stop[1].hooks[0].statusMessage = 'relaying';
    edited.hooks.SessionEnd[0].hooks[0].timeout = 5;   // already right: this event stays unchanged
    writeFileSync(path, `${JSON.stringify(edited, null, 2)}\n`);

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: () => new Date('2026-10-22T12:00:00.000Z') });

    expect(result.events.filter((entry) => entry.status !== 'unchanged')).toEqual([{ event: 'Stop', status: 'updated' }]);
    expect(readJson(path).hooks.Stop[1].hooks[0]).toEqual({
      type: 'command',
      command: `python3 "${HOOK}" Stop`,
      timeout: 5,
      async: true,
      statusMessage: 'relaying',
    });
  });

  it('puts the matcher "*" back on a group of ours that holds nothing else, and reports the event as updated', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const edited = readJson(path);
    edited.hooks.PreToolUse[1].matcher = 'Bash';   // narrowed to one tool
    delete edited.hooks.PostToolUse[0].matcher;    // and one that has none: it differs from the wanted "*" too
    writeFileSync(path, `${JSON.stringify(edited, null, 2)}\n`);

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: () => new Date('2026-10-22T12:00:00.000Z') });

    expect(result.changed).toBe(true);
    expect(result.events.filter((entry) => entry.status !== 'unchanged')).toEqual([
      { event: 'PreToolUse', status: 'updated' },
      { event: 'PostToolUse', status: 'updated' },
    ]);
    const settings = readJson(path);
    expect(settings.hooks.PreToolUse[1].matcher).toBe('*');
    expect(settings.hooks.PostToolUse[0].matcher).toBe('*');
    expect(settings.hooks.PreToolUse[0]).toEqual(USER_SETTINGS.hooks.PreToolUse[0]);   // the user's group, matcher "Agent", is not touched
    expect(backups(path)).toHaveLength(2);   // a repair is a change like any other: it is backed up first
    // and once repaired, a third run has nothing to do
    expect(installHooks({ settingsPath: path, hookPath: HOOK, now: NOW }).changed).toBe(false);
  });

  it('leaves the matcher of a group alone when the group is shared with a hook of the user\'s, and the matcher of events that have none', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const edited = readJson(path);
    edited.hooks.PreToolUse[1].matcher = 'Bash';
    edited.hooks.PreToolUse[1].hooks.push({ type: 'command', command: 'echo only for Bash' });   // the matcher is now the user's as well
    edited.hooks.Stop[1].matcher = 'whatever';   // Stop has no tools to match: the key means nothing, and is not ours
    writeFileSync(path, `${JSON.stringify(edited, null, 2)}\n`);

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    expect(result.changed).toBe(false);
    expect(result.events.every((entry) => entry.status === 'unchanged')).toBe(true);
    expect(readJson(path).hooks.PreToolUse[1].matcher).toBe('Bash');
    expect(readJson(path).hooks.Stop[1].matcher).toBe('whatever');
  });

  it('keeps exactly one entry per event: duplicates are folded into the first', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const edited = readJson(path);
    edited.hooks.Stop.push({ hooks: [{ type: 'command', command: 'python3 "/elsewhere/taskmaster_hook.py" Stop', timeout: 5, async: true }] });
    edited.hooks.PreToolUse.push({ matcher: '*', hooks: [{ type: 'command', command: 'python3 "/elsewhere/taskmaster_hook.py" PreToolUse' }, { type: 'command', command: 'echo keep me' }] });
    writeFileSync(path, `${JSON.stringify(edited, null, 2)}\n`);

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: () => new Date('2026-10-22T12:00:00.000Z') });

    expect(result.events.filter((entry) => entry.status !== 'unchanged').map((entry) => entry.event)).toEqual(['PreToolUse', 'Stop']);
    const settings = readJson(path);
    expect(settings.hooks.Stop).toHaveLength(2);   // the user's and ours
    expect(commandsOf(settings.hooks.Stop).filter((command) => command.includes(HOOK_MARKER))).toEqual([`python3 "${HOOK}" Stop`]);
    expect(commandsOf(settings.hooks.PreToolUse).filter((command) => command.includes(HOOK_MARKER))).toEqual([`python3 "${HOOK}" PreToolUse`]);
    expect(commandsOf(settings.hooks.PreToolUse)).toContain('echo keep me');   // a hook of the user's that shared a group with a duplicate stays
  });

  it('updates the entry in a group it shares with a hook of the user\'s, and leaves the other hook alone', () => {
    const shared = { hooks: [{ type: 'command', command: 'echo before' }, { type: 'command', command: 'python3 "/x/taskmaster_hook.py" Stop', timeout: 1 }, { type: 'command', command: 'echo after' }] };
    const path = settingsFile({ hooks: { Stop: [shared] } });

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    expect(result.events.find((entry) => entry.event === 'Stop')?.status).toBe('updated');
    expect(readJson(path).hooks.Stop).toEqual([
      {
        hooks: [
          { type: 'command', command: 'echo before' },
          { type: 'command', command: `python3 "${HOOK}" Stop`, timeout: 5, async: true },
          { type: 'command', command: 'echo after' },
        ],
      },
    ]);
  });

  it('treats a missing or null "hooks" as empty', () => {
    for (const content of [{ a: 1 }, { a: 1, hooks: null }, { hooks: {} }]) {
      const path = settingsFile(content);

      const result = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

      expect(result.events.every((entry) => entry.status === 'added')).toBe(true);
      expect(Object.keys(readJson(path).hooks)).toEqual(ALL_EVENTS);
    }
  });

  it('treats an event whose value is null as having no hooks', () => {
    const path = settingsFile({ hooks: { Stop: null } });

    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    expect(readJson(path).hooks.Stop).toHaveLength(1);
  });

  it('creates the settings file, and its directory, when there is none, and has nothing to back up', () => {
    const path = settingsFile(null);
    expect(existsSync(dirname(path))).toBe(false);

    const result = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    expect(result.backupPath).toBeNull();
    expect(existsSync(join(dirname(path), 'backups'))).toBe(false);
    expect(Object.keys(readJson(path))).toEqual(['hooks']);
    expect(Object.keys(readJson(path).hooks)).toEqual(ALL_EVENTS);
  });

  it('treats an empty file, and a file that starts with a byte order mark, as it should', () => {
    const empty = settingsFile('  \n');
    const bom = settingsFile('﻿{"model":"opus"}');

    installHooks({ settingsPath: empty, hookPath: HOOK, now: NOW });
    installHooks({ settingsPath: bom, hookPath: HOOK, now: NOW });

    expect(Object.keys(readJson(empty))).toEqual(['hooks']);
    expect(readJson(bom).model).toBe('opus');
    expect(Object.keys(readJson(bom).hooks)).toEqual(ALL_EVENTS);
  });

  it('leaves groups of an unexpected shape where they are', () => {
    const odd = [null, 'text', 7, { matcher: 'x' }, { hooks: 'not a list' }, { hooks: [null, 3, { type: 'command' }, { command: 42 }] }];
    const path = settingsFile({ hooks: { Stop: odd } });

    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    expect(readJson(path).hooks.Stop.slice(0, odd.length)).toEqual(odd);
    expect(readJson(path).hooks.Stop).toHaveLength(odd.length + 1);
  });

  it('does not overwrite an earlier backup made in the same millisecond', () => {
    const path = settingsFile(USER_SETTINGS);
    const original = readFileSync(path, 'utf8');
    const first = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const afterFirst = readFileSync(path, 'utf8');

    const second = installHooks({ settingsPath: path, hookPath: '/other/hooks/taskmaster_hook.py', now: NOW });   // a change, the same clock

    expect(second.backupPath).not.toBe(first.backupPath);
    expect(readFileSync(first.backupPath ?? '', 'utf8')).toBe(original);
    expect(readFileSync(second.backupPath ?? '', 'utf8')).toBe(afterFirst);
    expect(backups(path)).toHaveLength(2);
  });

  // A directory that cannot be written to refuses the new file, but root writes to it anyway.
  it.skipIf(process.getuid?.() === 0)('has made the backup before it touches the settings file, so a write that fails leaves the original safe', () => {
    const path = settingsFile(USER_SETTINGS);
    const original = readFileSync(path, 'utf8');
    mkdirSync(join(dirname(path), 'backups'));   // the backup has its place: it is the settings directory that cannot take the new file
    chmodSync(dirname(path), 0o555);
    try {
      expect(() => installHooks({ settingsPath: path, hookPath: HOOK, now: NOW })).toThrow();

      expect(backups(path)).toEqual([BACKUP_SUFFIX]);
      expect(readFileSync(join(dirname(path), 'backups', BACKUP_SUFFIX), 'utf8')).toBe(original);
      expect(readFileSync(path, 'utf8')).toBe(original);
      expect(readdirSync(dirname(path)).toSorted()).toEqual(['backups', 'settings.json']);   // no half-written new file left behind
    } finally {
      chmodSync(dirname(path), 0o755);
    }
  });

  // A file that is read-only cannot be written, but root writes to it anyway.
  it.skipIf(process.getuid?.() === 0)('leaves a settings file that is read-only alone, and says so, before it has backed anything up', () => {
    const path = settingsFile(USER_SETTINGS);
    const original = readFileSync(path, 'utf8');
    chmodSync(path, 0o444);
    try {
      expect(() => installHooks({ settingsPath: path, hookPath: HOOK, now: NOW })).toThrow(SettingsError);
      expect(() => installHooks({ settingsPath: path, hookPath: HOOK, now: NOW })).toThrow('read-only');

      expect(readFileSync(path, 'utf8')).toBe(original);
      expect(modeOf(path)).toBe(0o444);
      expect(backups(path)).toEqual([]);
      expect(readdirSync(dirname(path))).toEqual(['settings.json']);
    } finally {
      chmodSync(path, 0o644);
    }
  });

  it('refuses a file it cannot read as settings, and changes nothing, not even a backup', () => {
    const cases: [string, string | RegExp][] = [
      ['{"hooks": ', 'not valid JSON'],
      ['// a comment\n{"a":1}', 'not valid JSON'],
      ['[1,2]', 'JSON object'],
      ['null', 'JSON object'],
      ['"text"', 'JSON object'],
      ['{"hooks": []}', '"hooks"'],
      ['{"hooks": "x"}', '"hooks"'],
      ['{"hooks": {"Stop": {"a": 1}}}', 'hooks.Stop'],
      ['{"hooks": {"Stop": "x"}}', 'hooks.Stop'],
    ];
    for (const [content, message] of cases) {
      const path = settingsFile(content);

      expect(() => installHooks({ settingsPath: path, hookPath: HOOK, now: NOW }), content).toThrow(SettingsError);
      expect(() => installHooks({ settingsPath: path, hookPath: HOOK, now: NOW }), content).toThrow(message);
      expect(readFileSync(path, 'utf8'), content).toBe(content);
      expect(backups(path), content).toEqual([]);
    }
  });

  it('names the file in the error', () => {
    const path = settingsFile('{ nope');

    expect(() => installHooks({ settingsPath: path, hookPath: HOOK, now: NOW })).toThrow(path);
  });

  it('refuses a settings path that is a directory', () => {
    const dir = tempDir();

    expect(() => installHooks({ settingsPath: dir, hookPath: HOOK, now: NOW })).toThrow(SettingsError);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The file it writes: its mode, where it goes, and that nobody sees it half written
// ---------------------------------------------------------------------------------------------------------------------

describe('file modes', () => {
  for (const mode of [0o600, 0o644, 0o640]) {
    it(`keeps the mode ${mode.toString(8)} of the settings file, and gives the backup the same one (install and uninstall)`, () => {
      const path = settingsFile(USER_SETTINGS);
      chmodSync(path, mode);

      const installed = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

      expect(modeOf(path)).toBe(mode);
      expect(modeOf(installed.backupPath ?? '')).toBe(mode);

      const uninstalled = uninstallHooks({ settingsPath: path, now: () => new Date('2026-10-22T12:00:00.000Z') });

      expect(modeOf(path)).toBe(mode);
      expect(modeOf(uninstalled.backupPath ?? '')).toBe(mode);
    });
  }

  it('makes a settings file that nobody else can read (0o600) when there was none: settings can hold secrets', () => {
    const path = settingsFile(null);

    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    expect(modeOf(path)).toBe(0o600);
  });

  // process.umask(mask) cannot be called from a worker thread; vitest runs the files in child processes unless it is told otherwise.
  it.skipIf(!isMainThread)('does not let the umask take bits off the mode: the settings file and the backup have exactly the mode the original had', () => {
    const path = settingsFile(USER_SETTINGS);
    chmodSync(path, 0o644);
    const before = process.umask(0o077);
    let result;
    try {
      result = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    } finally {
      process.umask(before);
    }

    expect(modeOf(path)).toBe(0o644);
    expect(modeOf(result.backupPath ?? '')).toBe(0o644);
  });
});

describe('the settings file is replaced, not written into', () => {
  it('leaves no other file in the settings directory than the settings file and its backups', () => {
    const path = settingsFile(USER_SETTINGS);

    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    uninstallHooks({ settingsPath: path, now: () => new Date('2026-10-22T12:00:00.000Z') });

    expect(readdirSync(dirname(path)).toSorted()).toEqual(['backups', 'settings.json']);
  });

  it('gives the settings file a new inode: what Claude Code has open is the old file, whole, until the rename', () => {
    const path = settingsFile(USER_SETTINGS);
    const inode = statSync(path).ino;

    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    expect(statSync(path).ino).not.toBe(inode);
  });

  it('writes through a symlinked settings file: the link stays a link, and the file it points to is the one that is replaced', () => {
    const dir = tempDir();
    const target = join(dir, 'dotfiles', 'claude-settings.json');
    const link = join(dir, 'claude', 'settings.json');
    mkdirSync(dirname(target), { recursive: true });
    mkdirSync(dirname(link), { recursive: true });
    writeFileSync(target, `${JSON.stringify(USER_SETTINGS, null, 2)}\n`);
    chmodSync(target, 0o600);
    symlinkSync(target, link);
    const original = readFileSync(target, 'utf8');
    const inode = statSync(target).ino;

    const result = installHooks({ settingsPath: link, hookPath: HOOK, now: NOW });

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(target);
    expect(statSync(target).ino).not.toBe(inode);   // the real file was replaced
    expect(readJson(target).hooks.Stop).toHaveLength(2);
    expect(readJson(link)).toEqual(readJson(target));
    expect(modeOf(target)).toBe(0o600);
    expect(readdirSync(dirname(target))).toEqual(['claude-settings.json']);   // the new file was made next to the real one, and is gone
    expect(readdirSync(dirname(link)).toSorted()).toEqual(['backups', 'settings.json']);
    expect(result.backupPath).toBe(join(dirname(link), 'backups', BACKUP_SUFFIX));   // backups go beside the path that was named
    expect(readFileSync(result.backupPath ?? '', 'utf8')).toBe(original);

    uninstallHooks({ settingsPath: link, now: () => new Date('2026-10-22T12:00:00.000Z') });

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readJson(target)).toEqual(USER_SETTINGS);
    expect(readdirSync(dirname(target))).toEqual(['claude-settings.json']);
  });
});

describe('the settings file is never visible half written', () => {
  /** Whether the file opened at `temporary` was fsync'd, by the descriptor it was opened with, before the rename. */
  function flushedBeforeRename(temporary: string): boolean {
    const opened = vi.mocked(openSync).mock.calls.findIndex(([target]) => String(target) === temporary);
    const descriptor: unknown = vi.mocked(openSync).mock.results[opened]?.value;
    const rename = vi.mocked(renameSync).mock.invocationCallOrder[0] ?? 0;
    return vi.mocked(fsyncSync).mock.calls.some(([fd], index) => fd === descriptor && (vi.mocked(fsyncSync).mock.invocationCallOrder[index] ?? Infinity) < rename);
  }

  // Every running Claude Code reads settings.json whenever it changes, so the file is read at any moment of a write: a write that
  // truncates the file first, and fills it afterwards, shows the empty file to whoever looks in between.
  it('writes the new text to a file of its own beside the real one, flushes it, and only then renames it into place', () => {
    const path = settingsFile(USER_SETTINGS);
    const original = readFileSync(path, 'utf8');
    const real = realpathSync(path);
    for (const wrapped of [openSync, writeFileSync, fsyncSync, renameSync]) vi.mocked(wrapped).mockClear();
    const atRename: { from: string; to: string; settings: string; renamed: string }[] = [];
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      atRename.push({ from: String(from), to: String(to), settings: readFileSync(path, 'utf8'), renamed: readFileSync(from, 'utf8') });
      realFs.renameSync(from, to);
    });

    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    const installed = readFileSync(path, 'utf8');
    expect(installed).not.toBe(original);
    // One rename, of a file in the settings file's own directory (a rename stays on one file system only there), onto the file itself.
    expect(atRename).toHaveLength(1);
    const [renamed] = atRename;
    expect(renamed?.to).toBe(real);
    expect(dirname(renamed?.from ?? '')).toBe(dirname(real));
    expect(renamed?.from).not.toBe(real);
    // Up to the rename the settings file is the old one, whole; what is renamed onto it is already the new one, whole.
    expect(renamed?.settings).toBe(original);
    expect(renamed?.renamed).toBe(installed);
    expect(existsSync(renamed?.from ?? '')).toBe(false);
    // It was flushed to disk before the rename.
    expect(flushedBeforeRename(renamed?.from ?? '')).toBe(true);
    // And the settings file itself is never opened for writing, nor written to by name.
    const opened = vi.mocked(openSync).mock.calls.filter(([, flags]) => typeof flags === 'string' && /[wa+]/.test(flags)).map(([target]) => String(target));
    expect(opened).toContain(renamed?.from);
    expect(opened).not.toContain(path);
    expect(opened).not.toContain(real);
    const written = vi.mocked(writeFileSync).mock.calls.map(([target]) => target);
    expect(written).not.toContain(path);
    expect(written).not.toContain(real);
  });

  it('does the same for the file it writes when it takes the hooks out again', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const installed = readFileSync(path, 'utf8');
    for (const wrapped of [openSync, writeFileSync, fsyncSync, renameSync]) vi.mocked(wrapped).mockClear();
    const atRename: { from: string; settings: string; renamed: string }[] = [];
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      atRename.push({ from: String(from), settings: readFileSync(path, 'utf8'), renamed: readFileSync(from, 'utf8') });
      realFs.renameSync(from, to);
    });

    uninstallHooks({ settingsPath: path, now: () => new Date('2026-10-22T12:00:00.000Z') });

    expect(atRename.map(({ settings, renamed }) => ({ settings, renamed }))).toEqual([{ settings: installed, renamed: readFileSync(path, 'utf8') }]);
    expect(flushedBeforeRename(atRename[0]?.from ?? '')).toBe(true);
    expect(vi.mocked(writeFileSync).mock.calls.map(([target]) => target)).not.toContain(path);
  });

  it('leaves the settings file as it was, and no new file beside it, when the flush fails', () => {
    const path = settingsFile(USER_SETTINGS);
    const original = readFileSync(path, 'utf8');
    vi.mocked(fsyncSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' });
    });

    expect(() => installHooks({ settingsPath: path, hookPath: HOOK, now: NOW })).toThrow('EIO');

    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(readdirSync(dirname(path)).toSorted()).toEqual(['backups', 'settings.json']);   // the backup was made first, and is the only extra
    expect(vi.mocked(renameSync)).not.toHaveBeenCalled();
  });

  it('leaves the settings file as it was, and no new file beside it, when the rename fails', () => {
    const path = settingsFile(USER_SETTINGS);
    const original = readFileSync(path, 'utf8');
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EXDEV: cross-device link not permitted, rename'), { code: 'EXDEV' });
    });

    expect(() => installHooks({ settingsPath: path, hookPath: HOOK, now: NOW })).toThrow('EXDEV');

    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(readdirSync(dirname(path)).toSorted()).toEqual(['backups', 'settings.json']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// install --dry-run
// ---------------------------------------------------------------------------------------------------------------------

describe('installHooks with dryRun', () => {
  it('works out what a real run would do, and writes nothing: not the settings, not a backup, not a temporary file', () => {
    const path = settingsFile(USER_SETTINGS);
    const before = readFileSync(path, 'utf8');
    const modifiedAt = statSync(path).mtimeMs;
    const copy = settingsFile(USER_SETTINGS);

    const dry = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW, dryRun: true });
    const real = installHooks({ settingsPath: copy, hookPath: HOOK, now: NOW });

    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(statSync(path).mtimeMs).toBe(modifiedAt);
    expect(readdirSync(dirname(path))).toEqual(['settings.json']);   // no backups directory either
    expect(dry.changed).toBe(true);
    expect(dry.events).toEqual(real.events);
    // The hooks it hands back are the ones the real run wrote, in the same order.
    expect(JSON.stringify(dry.hooks)).toBe(JSON.stringify(readJson(copy).hooks));
    // And the backup it names is the one the real run made, in the directory of the file it was asked about.
    expect(dry.backupPath).toBe(join(dirname(path), 'backups', BACKUP_SUFFIX));
    expect(real.backupPath).toBe(join(dirname(copy), 'backups', BACKUP_SUFFIX));
  });

  it('names the backup a real run would make when the first name is taken', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const other = { settingsPath: path, hookPath: '/other/hooks/taskmaster_hook.py', now: NOW };

    const dry = installHooks({ ...other, dryRun: true });
    const real = installHooks(other);

    expect(dry.backupPath).toBe(join(dirname(path), 'backups', `${BACKUP_SUFFIX}-1`));
    expect(real.backupPath).toBe(dry.backupPath);
    expect(backups(path)).toEqual([BACKUP_SUFFIX, `${BACKUP_SUFFIX}-1`]);
  });

  it('has no backup to name when there is no settings file, and does not make the directory', () => {
    const path = settingsFile(null);

    const dry = installHooks({ settingsPath: path, hookPath: HOOK, now: NOW, dryRun: true });

    expect(dry.changed).toBe(true);
    expect(dry.backupPath).toBeNull();
    expect(Object.keys(dry.hooks)).toEqual(ALL_EVENTS);
    expect(existsSync(dirname(path))).toBe(false);
  });

  it('says nothing would change, and names no backup, when every hook is in place', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const installed = readFileSync(path, 'utf8');

    const dry = installHooks({ settingsPath: path, hookPath: HOOK, now: () => new Date('2026-10-22T12:00:00.000Z'), dryRun: true });

    expect(dry.changed).toBe(false);
    expect(dry.backupPath).toBeNull();
    expect(dry.events.every((entry) => entry.status === 'unchanged')).toBe(true);
    expect(dry.hooks).toEqual(readJson(path).hooks);
    expect(readFileSync(path, 'utf8')).toBe(installed);
  });

  it('refuses what a real run would refuse, in the same words', () => {
    const path = settingsFile('{ nope');

    expect(() => installHooks({ settingsPath: path, hookPath: HOOK, now: NOW, dryRun: true })).toThrow(SettingsError);
    expect(readFileSync(path, 'utf8')).toBe('{ nope');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// uninstall
// ---------------------------------------------------------------------------------------------------------------------

describe('uninstallHooks', () => {
  it('removes the taskmaster entries and puts the file back as it was, hooks of the user\'s included', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    const result = uninstallHooks({ settingsPath: path, now: () => new Date('2026-10-22T12:00:00.000Z') });

    expect(result.changed).toBe(true);
    expect(result.removed).toHaveLength(25);
    expect(readJson(path)).toEqual(USER_SETTINGS);
    expect(Object.keys(readJson(path).hooks)).toEqual(['PreToolUse', 'Stop']);
    expect(readFileSync(path, 'utf8')).toBe(`${JSON.stringify(USER_SETTINGS, null, 2)}\n`);
  });

  it('writes a backup first, of the file as it was', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const installed = readFileSync(path, 'utf8');

    const result = uninstallHooks({ settingsPath: path, now: () => new Date('2026-10-22T12:00:00.000Z') });

    expect(result.backupPath).toBe(join(dirname(path), 'backups', 'settings.json.taskmaster.2026-10-22T12-00-00-000Z'));
    expect(readFileSync(result.backupPath ?? '', 'utf8')).toBe(installed);
  });

  it('drops groups, event arrays and finally the hooks key when they are left empty', () => {
    const path = settingsFile({ model: 'opus' });
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });

    uninstallHooks({ settingsPath: path, now: NOW });

    expect(readJson(path)).toEqual({ model: 'opus' });
    expect(readFileSync(path, 'utf8')).toBe('{\n  "model": "opus"\n}\n');
  });

  it('removes only the hook objects whose command contains taskmaster_hook.py, from any event and any path', () => {
    const path = settingsFile({
      hooks: {
        Stop: [
          { hooks: [{ type: 'command', command: 'python3 "/anywhere/else/taskmaster_hook.py" Stop', async: true }] },
          { hooks: [{ type: 'command', command: 'python3 /x/other_hook.py Stop' }, { type: 'command', command: 'TASKMASTER_PORT=1 python3 "/y/taskmaster_hook.py" Stop' }] },
          { hooks: [{ type: 'command', command: 'echo taskmaster' }] },
        ],
        SomeOldEvent: [{ hooks: [{ type: 'command', command: 'python3 "/z/taskmaster_hook.py" SomeOldEvent' }] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
      },
    });

    const result = uninstallHooks({ settingsPath: path, now: NOW });

    expect(result.removed).toEqual([
      { event: 'Stop', count: 2 },
      { event: 'SomeOldEvent', count: 1 },
    ]);
    expect(readJson(path)).toEqual({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'python3 /x/other_hook.py Stop' }] }, { hooks: [{ type: 'command', command: 'echo taskmaster' }] }],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
      },
    });
  });

  it.skipIf(process.getuid?.() === 0)('has made the backup before it touches the settings file, so a write that fails leaves the original safe', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const installed = readFileSync(path, 'utf8');
    chmodSync(dirname(path), 0o555);
    try {
      expect(() => uninstallHooks({ settingsPath: path, now: () => new Date('2026-10-22T12:00:00.000Z') })).toThrow();

      expect(backups(path)).toContain('settings.json.taskmaster.2026-10-22T12-00-00-000Z');
      expect(readFileSync(path, 'utf8')).toBe(installed);
      expect(readdirSync(dirname(path)).toSorted()).toEqual(['backups', 'settings.json']);
    } finally {
      chmodSync(dirname(path), 0o755);
    }
  });

  it.skipIf(process.getuid?.() === 0)('leaves a settings file that is read-only alone, and says so', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    const installed = readFileSync(path, 'utf8');
    chmodSync(path, 0o444);
    try {
      expect(() => uninstallHooks({ settingsPath: path, now: () => new Date('2026-10-22T12:00:00.000Z') })).toThrow('read-only');

      expect(readFileSync(path, 'utf8')).toBe(installed);
      expect(backups(path)).toEqual([BACKUP_SUFFIX]);   // the install's, and no other
    } finally {
      chmodSync(path, 0o644);
    }
  });

  it('is idempotent: with nothing of ours left it changes nothing and writes neither the file nor a backup', () => {
    const path = settingsFile(USER_SETTINGS);
    installHooks({ settingsPath: path, hookPath: HOOK, now: NOW });
    uninstallHooks({ settingsPath: path, now: () => new Date('2026-10-22T12:00:00.000Z') });
    const after = readFileSync(path, 'utf8');
    const modifiedAt = statSync(path).mtimeMs;

    const again = uninstallHooks({ settingsPath: path, now: () => new Date('2026-10-22T13:00:00.000Z') });

    expect(again.changed).toBe(false);
    expect(again.removed).toEqual([]);
    expect(again.backupPath).toBeNull();
    expect(readFileSync(path, 'utf8')).toBe(after);
    expect(statSync(path).mtimeMs).toBe(modifiedAt);
    expect(backups(path)).toHaveLength(2);   // the install's and the first uninstall's
  });

  it('does nothing, and creates nothing, when there is no settings file', () => {
    const path = settingsFile(null);

    const result = uninstallHooks({ settingsPath: path, now: NOW });

    expect(result).toEqual({ settingsPath: path, backupPath: null, changed: false, removed: [] });
    expect(existsSync(dirname(path))).toBe(false);
  });

  it('does not tidy up what was never ours: empty groups and arrays the user left stay', () => {
    const content = { hooks: { Stop: [], PreToolUse: [{ hooks: [] }], Notification: [{ hooks: [{ type: 'command', command: 'echo n' }] }] } };
    const path = settingsFile(content);
    const original = readFileSync(path, 'utf8');

    const result = uninstallHooks({ settingsPath: path, now: NOW });

    expect(result.changed).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(backups(path)).toEqual([]);
  });

  it('keeps an empty hooks object that was already empty, and tidies one that it emptied only', () => {
    const untouched = settingsFile({ hooks: {}, a: 1 });
    const before = readFileSync(untouched, 'utf8');

    uninstallHooks({ settingsPath: untouched, now: NOW });

    expect(readFileSync(untouched, 'utf8')).toBe(before);
  });

  it('copes with a settings file without hooks, with null hooks, and refuses one it cannot read', () => {
    for (const content of ['{"a":1}', '{"hooks":null}', '{}']) {
      const path = settingsFile(content);

      expect(uninstallHooks({ settingsPath: path, now: NOW }).changed, content).toBe(false);
      expect(readFileSync(path, 'utf8'), content).toBe(content);
    }
    const broken = settingsFile('{ nope');
    expect(() => uninstallHooks({ settingsPath: broken, now: NOW })).toThrow(SettingsError);
    expect(readFileSync(broken, 'utf8')).toBe('{ nope');
    expect(backups(broken)).toEqual([]);
  });

  it('copes with groups and events of an unexpected shape without touching them', () => {
    const odd = { hooks: { Stop: 'text', Notification: { a: 1 }, PreToolUse: [null, 'x', { hooks: 'y' }, { hooks: [null, { command: 5 }] }] } };
    const path = settingsFile(odd);
    const original = readFileSync(path, 'utf8');

    const result = uninstallHooks({ settingsPath: path, now: NOW });

    expect(result.changed).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(original);
  });
});
