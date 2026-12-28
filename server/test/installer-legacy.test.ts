import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installHooks, installStatusline, uninstallHooks } from '../src/installer';
import { installContext } from '../src/installer-context';
import { installDecide } from '../src/installer-decide';
import { useTempDirs } from './helpers/temp';

const tempDir = useTempDirs('taskmaster-installer-legacy-');

const OLD = '/old/meet-workbus/hooks';
const NEW = '/new/meet-taskmaster/hooks';
const NOW = (): Date => new Date('2026-10-22T10:15:30.123Z');

function oldSettings(): string {
  const path = join(tempDir(), 'claude', 'settings.json');
  mkdirSync(dirname(path), { recursive: true });
  const hook = (script: string, event: string) => ({ hooks: [{ type: 'command', command: `python3 "${OLD}/${script}" ${event}` }] });
  const settings = {
    hooks: {
      Stop: [hook('workbus_hook.py', 'Stop')],
      SessionStart: [hook('workbus_context.py', 'SessionStart')],
      PermissionRequest: [hook('workbus_decide.py', 'PermissionRequest')],
    },
    statusLine: { type: 'command', command: `python3 -I -S "${OLD}/workbus_statusline.py" --data "/d" --then "echo prev"` },
  };
  writeFileSync(path, JSON.stringify(settings));
  return path;
}

const commands = (path: string): string[] => {
  const { hooks } = JSON.parse(readFileSync(path, 'utf8')) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  return Object.values(hooks).flatMap((groups) => groups.flatMap((group) => group.hooks.map((hook) => hook.command)));
};

describe('hooks installed under the old workbus names', () => {
  it('are replaced by the next installs, never left beside the new ones', () => {
    const path = oldSettings();
    installHooks({ settingsPath: path, hookPath: `${NEW}/taskmaster_hook.py`, now: NOW });
    installContext({ settingsPath: path, scriptPath: `${NEW}/taskmaster_context.py`, glossaryDir: '/g', kbDir: '/k', workspaceRoot: '/w', now: NOW });
    installDecide({ settingsPath: path, scriptPath: `${NEW}/taskmaster_decide.py`, now: NOW });
    const all = commands(path);
    expect(all.some((command) => command.includes('workbus_'))).toBe(false);
    expect(all.some((command) => command.includes('taskmaster_hook.py'))).toBe(true);
    expect(all.some((command) => command.includes('taskmaster_context.py'))).toBe(true);
    expect(all.some((command) => command.includes('taskmaster_decide.py'))).toBe(true);
  });

  it('keeps the statusline command it wrapped when the wrapper is replaced', () => {
    const path = oldSettings();
    const result = installStatusline({ settingsPath: path, scriptPath: `${NEW}/taskmaster_statusline.py`, statuslineDir: '/d', now: NOW });
    expect(result.status).toBe('updated');
    expect(result.previous).toBe('echo prev');
    expect(result.statusLine.command).toContain('taskmaster_statusline.py');
  });

  it('are removed by uninstall-hooks', () => {
    const path = oldSettings();
    uninstallHooks({ settingsPath: path, now: NOW });
    expect(commands(path).some((command) => command.includes('workbus_hook.py'))).toBe(false);
  });
});
