import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DECIDE_MARKER, buildDecideEntries, installDecide, uninstallDecide } from '../src/installer-decide';
import { installContext } from '../src/installer-context';
import { installHooks } from '../src/installer';
import { useTempDirs } from './helpers/temp';

const tempDir = useTempDirs('taskmaster-installer-decide-');
const SCRIPT = '/Users/meet/workspace/meet-taskmaster/hooks/taskmaster_decide.py';
const NOW = (): Date => new Date('2026-10-22T10:15:30.123Z');
const command = (event: string): string => `python3 -I -S "${SCRIPT}" ${event}`;

function settingsFile(content: unknown): string {
  const path = join(tempDir(), 'claude', 'settings.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`);
  return path;
}
const readJson = (path: string): Record<string, any> => JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
const install = (settingsPath: string, extra: Record<string, unknown> = {}) => installDecide({ settingsPath, scriptPath: SCRIPT, now: NOW, ...extra });

describe('installDecide', () => {
  it('builds one entry: PermissionRequest with no matcher, a timeout of the hold plus 300 s, no async', () => {
    expect(buildDecideEntries({ settingsPath: 'x', scriptPath: SCRIPT })).toEqual({
      PermissionRequest: [{ hooks: [{ type: 'command', command: command('PermissionRequest'), timeout: 29_100 }] }],
    });
    expect(buildDecideEntries({ settingsPath: 'x', scriptPath: SCRIPT, holdHours: 0.5 }).PermissionRequest?.[0]?.hooks[0]?.timeout).toBe(2100);
  });

  it('dry run lists one added and writes nothing', () => {
    const path = settingsFile({ theme: 'dark' });
    const before = readFileSync(path, 'utf8');
    const result = install(path, { dryRun: true });
    expect(result.events).toEqual([{ event: 'PermissionRequest', status: 'added' }]);
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(existsSync(join(dirname(path), 'backups'))).toBe(false);
  });

  it('a real run adds it, a second run is unchanged, another hold updates the timeout', () => {
    const path = settingsFile({ theme: 'dark' });
    expect(install(path).changed).toBe(true);
    expect(readJson(path).hooks.PreToolUse).toBeUndefined();
    const again = install(path);
    expect(again.changed).toBe(false);
    expect(again.events.map((e) => e.status)).toEqual(['unchanged']);
    expect(again.backupPath).toBeNull();
    expect(install(path, { holdHours: 2 }).events).toEqual([{ event: 'PermissionRequest', status: 'updated' }]);
    expect(readJson(path).hooks.PermissionRequest[0].hooks[0].timeout).toBe(7500);
  });

  it('an older install is brought up to date: timeout raised, the PreToolUse decide hook removed, its neighbours kept', () => {
    const old = (event: string) => ({ type: 'command', command: command(event), timeout: 600 });
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] };
    const path = settingsFile({ hooks: { PermissionRequest: [{ hooks: [old('PermissionRequest')] }], PreToolUse: [mine, { matcher: 'AskUserQuestion', hooks: [old('PreToolUse')] }] } });
    const result = install(path);
    expect(result.events).toEqual([{ event: 'PermissionRequest', status: 'updated' }, { event: 'PreToolUse', status: 'removed' }]);
    expect(readJson(path).hooks).toEqual({ PermissionRequest: [{ hooks: [{ ...old('PermissionRequest'), timeout: 29_100 }] }], PreToolUse: [mine] });
    expect(install(path).changed).toBe(false);
  });

  it('removes the PreToolUse event when the old decide hook was all it held', () => {
    const path = settingsFile({ hooks: { PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: command('PreToolUse'), timeout: 600 }] }] } });
    install(path);
    expect(Object.keys(readJson(path).hooks)).toEqual(['PermissionRequest']);
  });

  it('keeps unknown keys and other hooks, and uninstall removes exactly ours', () => {
    const path = settingsFile({ theme: 'dark', custom: { a: [1, 2] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } });
    installHooks({ settingsPath: path, hookPath: '/x/hooks/taskmaster_hook.py', now: NOW });
    installContext({ settingsPath: path, scriptPath: '/x/hooks/taskmaster_context.py', glossaryDir: '/g', kbDir: '/k', workspaceRoot: '/w', now: NOW });
    const untouched = readJson(path);
    install(path);
    const mid = readJson(path);
    expect(mid.custom).toEqual({ a: [1, 2] });
    expect(mid.hooks.PreToolUse).toEqual(untouched.hooks.PreToolUse);
    const result = uninstallDecide({ settingsPath: path, now: NOW });
    expect(result.removed).toEqual([{ event: 'PermissionRequest', count: 1 }]);
    expect(readJson(path)).toEqual(untouched);
    expect(JSON.stringify(readJson(path))).not.toContain(DECIDE_MARKER);
  });
});
