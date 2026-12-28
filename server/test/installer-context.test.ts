import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CONTEXT_EVENTS,
  CONTEXT_MARKER,
  buildContextEntries,
  installContext,
  uninstallContext,
} from '../src/installer-context';
import { HOOK_EVENTS, HOOK_MARKER, buildHookEntries, installHooks, shellQuote } from '../src/installer';
import { useTempDirs } from './helpers/temp';

const tempDir = useTempDirs('taskmaster-installer-context-');

const SCRIPT = '/Users/meet/workspace/meet-taskmaster/hooks/taskmaster_context.py';
const RELAY = '/Users/meet/workspace/meet-taskmaster/hooks/taskmaster_hook.py';
const DIRS = { glossaryDir: '/data/glossary', kbDir: '/data/kb', workspaceRoot: '/Users/meet/workspace' };
const NOW = (): Date => new Date('2026-10-22T10:15:30.123Z');

function settingsFile(content: unknown): string {
  const path = join(tempDir(), 'claude', 'settings.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`);
  return path;
}

function readJson(path: string): Record<string, any> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
}

function install(settingsPath: string, extra: Record<string, unknown> = {}) {
  return installContext({ settingsPath, scriptPath: SCRIPT, ...DIRS, now: NOW, ...extra });
}

function withRelay(): string {
  const path = settingsFile({ theme: 'dark' });
  installHooks({ settingsPath: path, hookPath: RELAY, now: NOW });
  return path;
}

const ours = (hook: any): boolean => String(hook.command).includes(CONTEXT_MARKER);

describe('installContext', () => {
  it('writes the exact command form, synchronous, timeout 10, with the matchers of the spec', () => {
    const entries = buildContextEntries({ settingsPath: 'x', scriptPath: SCRIPT, ...DIRS });
    const command = (event: string): string =>
      `python3 -I -S ${shellQuote(SCRIPT)} --glossary ${shellQuote(DIRS.glossaryDir)} --kb ${shellQuote(DIRS.kbDir)} --workspace ${shellQuote(DIRS.workspaceRoot)} ${event}`;
    expect(command('SessionStart')).toBe(
      'python3 -I -S "/Users/meet/workspace/meet-taskmaster/hooks/taskmaster_context.py" --glossary "/data/glossary" --kb "/data/kb" --workspace "/Users/meet/workspace" SessionStart',
    );
    expect(entries).toEqual({
      SessionStart: [{ matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', command: command('SessionStart'), timeout: 10 }] }],
      SubagentStart: [{ matcher: '*', hooks: [{ type: 'command', command: command('SubagentStart'), timeout: 10 }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: command('UserPromptSubmit'), timeout: 10 }] }],
    });
    expect(CONTEXT_EVENTS.map((spec) => spec.event)).toEqual(['SessionStart', 'SubagentStart', 'UserPromptSubmit']);
  });

  it('quotes directories with special characters', () => {
    const entries = buildContextEntries({ settingsPath: 'x', scriptPath: SCRIPT, ...DIRS, kbDir: '/odd "dir"/$kb' });
    expect(entries.UserPromptSubmit?.[0]?.hooks[0]?.command).toContain('--kb "/odd \\"dir\\"/\\$kb"');
  });

  it('adds exactly three hooks beside the relay entries and leaves every relay object byte-identical', () => {
    const path = withRelay();
    const before = readJson(path);
    const relayBefore = JSON.stringify(before.hooks);
    expect(HOOK_EVENTS).toHaveLength(25);

    const result = install(path);

    expect(result.changed).toBe(true);
    expect(result.events).toEqual(CONTEXT_EVENTS.map(({ event }) => ({ event, status: 'added' })));
    const after = readJson(path);
    const all = Object.values<any[]>(after.hooks).flatMap((groups) => groups.flatMap((group) => group.hooks as any[]));
    expect(all.filter(ours)).toHaveLength(3);
    expect(all.filter((hook) => String(hook.command).includes(HOOK_MARKER))).toHaveLength(25);
    for (const hook of all.filter(ours)) expect('async' in hook).toBe(false);
    expect(after.hooks.SessionStart[1].matcher).toBe('startup|resume|clear|compact');
    expect(after.hooks.SubagentStart[1].matcher).toBe('*');
    expect(after.hooks.UserPromptSubmit[1].matcher).toBeUndefined();
    const withoutOurs = Object.fromEntries(
      Object.entries<any[]>(after.hooks).map(([event, groups]) => [event, groups.filter((group) => !group.hooks.every(ours))]),
    );
    expect(JSON.stringify(withoutOurs)).toBe(relayBefore);
    expect(after.theme).toBe('dark');
    expect(readdirSync(join(dirname(path), 'backups'))).toHaveLength(2);
  });

  it('reports unchanged on a second run and writes nothing', () => {
    const path = withRelay();
    install(path);
    const text = readFileSync(path, 'utf8');
    const backups = readdirSync(join(dirname(path), 'backups')).length;

    const again = install(path);

    expect(again.changed).toBe(false);
    expect(again.backupPath).toBeNull();
    expect(again.events.every((entry) => entry.status === 'unchanged')).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(readdirSync(join(dirname(path), 'backups'))).toHaveLength(backups);
  });

  it('resets the matcher of a group that holds only ours, drops an async key and a duplicate', () => {
    const wanted = buildContextEntries({ settingsPath: 'x', scriptPath: SCRIPT, ...DIRS });
    const stale = { ...wanted.SessionStart?.[0]?.hooks[0], async: true };
    const path = settingsFile({
      hooks: { SessionStart: [{ matcher: 'startup', hooks: [stale] }, { matcher: 'resume', hooks: [{ ...stale }] }] },
    });

    const result = install(path);

    expect(result.events[0]).toEqual({ event: 'SessionStart', status: 'updated' });
    const groups = readJson(path).hooks.SessionStart;
    expect(groups).toEqual(wanted.SessionStart);
  });

  it('keeps the matcher of a group shared with the user\'s hooks', () => {
    const path = settingsFile({ hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }, { type: 'command', command: `python3 ${SCRIPT} SessionStart` }] }] } });

    install(path);

    expect(readJson(path).hooks.SessionStart[0].matcher).toBe('startup');
  });

  it('with dryRun writes nothing and returns the block', () => {
    const path = withRelay();
    const text = readFileSync(path, 'utf8');
    const backups = readdirSync(join(dirname(path), 'backups'));

    const result = install(path, { dryRun: true });

    expect(result.changed).toBe(true);
    expect(result.backupPath).not.toBeNull();
    expect(JSON.stringify(result.hooks)).toContain(CONTEXT_MARKER);
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(readdirSync(join(dirname(path), 'backups'))).toEqual(backups);
  });
});

describe('uninstallContext', () => {
  it('removes only the context hooks, leaving the relay and the rest', () => {
    const path = withRelay();
    const relayOnly = readFileSync(path, 'utf8');
    install(path);

    const result = uninstallContext({ settingsPath: path, now: NOW });

    expect(result.changed).toBe(true);
    expect(result.removed.map((entry) => entry.event).sort()).toEqual(['SessionStart', 'SubagentStart', 'UserPromptSubmit']);
    expect(readFileSync(path, 'utf8')).toBe(relayOnly);
    expect(JSON.stringify(readJson(path).hooks)).toBe(JSON.stringify(buildHookEntries(RELAY)));
  });

  it('changes nothing when there are no context hooks', () => {
    const path = withRelay();
    const text = readFileSync(path, 'utf8');

    const result = uninstallContext({ settingsPath: path, now: NOW });

    expect(result).toMatchObject({ changed: false, backupPath: null, removed: [] });
    expect(readFileSync(path, 'utf8')).toBe(text);
  });
});
