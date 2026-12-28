import { fileURLToPath } from 'node:url';
import {
  SettingsError,
  load,
  nextBackupPath,
  save,
  shellQuote,
  stripOurs,
  type InstallResult,
  type UninstallOptions,
  type UninstallResult,
} from './installer';
import { mergeEvent, type ContextGroup } from './installer-context';
import { isRecord } from './util/values';

// The synchronous hook that runs hooks/taskmaster_decide.py, which waits for Meet's answer in the taskmaster inbox.
// PermissionRequest carries permissions, plans (ExitPlanMode) and questions (AskUserQuestion); its timeout covers the hold.

/** What marks a hook object as ours: the name of the script in its command. */
export const DECIDE_MARKER = 'taskmaster_decide.py';
const LEGACY_DECIDE_MARKER = 'workbus_decide.py';

const DECIDE_EVENTS: readonly { event: string; matcher?: string }[] = [{ event: 'PermissionRequest' }];
const DEFAULT_HOLD_HOURS = 8;
const TIMEOUT_MARGIN_SECONDS = 300;   // the hook gives up at the server's expiry; Claude Code must not kill it first

export interface DecideInstallOptions {
  settingsPath: string;
  /** Default: hooks/taskmaster_decide.py of this repo. */
  scriptPath?: string;
  /** `decisions.holdHours` of the config: the hook's timeout is this plus a margin. Default 8. */
  holdHours?: number;
  now?: () => Date;
  dryRun?: boolean;
}

export function defaultDecideScriptPath(): string {
  return fileURLToPath(new URL('../../hooks/taskmaster_decide.py', import.meta.url));
}

export function buildDecideEntries(options: DecideInstallOptions): Record<string, ContextGroup[]> {
  const script = options.scriptPath ?? defaultDecideScriptPath();
  const timeout = Math.round((options.holdHours ?? DEFAULT_HOLD_HOURS) * 3600) + TIMEOUT_MARGIN_SECONDS;
  return Object.fromEntries(
    DECIDE_EVENTS.map(({ event, matcher }) => {
      const hook = { type: 'command' as const, command: `python3 -I -S ${shellQuote(script)} ${event}`, timeout };
      return [event, [matcher === undefined ? { hooks: [hook] } : { matcher, hooks: [hook] }]];
    }),
  );
}

function isDecide(hook: unknown): boolean {
  return isRecord(hook) && typeof hook.command === 'string' && (hook.command.includes(DECIDE_MARKER) || hook.command.includes(LEGACY_DECIDE_MARKER));
}

/** Adds the decide hook, or brings it up to date, and removes ours from events it no longer uses; other hooks are not touched. */
export function installDecide(options: DecideInstallOptions): InstallResult {
  const { settingsPath } = options;
  const now = options.now ?? ((): Date => new Date());
  const loaded = load(settingsPath);
  const { settings } = loaded;
  let table: Record<string, unknown>;
  if (settings.hooks === undefined || settings.hooks === null) {
    table = {};
    settings.hooks = table;
  } else if (isRecord(settings.hooks)) {
    table = settings.hooks;
  } else {
    throw new SettingsError(`"hooks" in ${settingsPath} is not an object, so it was left alone`);
  }
  const wanted = buildDecideEntries(options);
  const events: InstallResult['events'] = Object.entries(wanted).map(([event, [group]]) => ({
    event,
    status: mergeEvent(table, event, group as ContextGroup, settingsPath, isDecide),
  }));
  // An older install also put the hook on PreToolUse for questions, where it would hide the dialog.
  const others = Object.fromEntries(Object.entries(table).filter(([event]) => !(event in wanted)));
  for (const { event } of stripOurs(others, isDecide)) {
    if (event in others) table[event] = others[event];
    else delete table[event];
    events.push({ event, status: 'removed' });
  }
  const changed = events.some((entry) => entry.status !== 'unchanged');
  if (options.dryRun === true) {
    const planned = changed && loaded.bytes !== null ? nextBackupPath(settingsPath, now()) : null;
    return { settingsPath, backupPath: planned, changed, events, hooks: table };
  }
  const backupPath = changed ? save(settingsPath, loaded, now()) : null;
  return { settingsPath, backupPath, changed, events, hooks: table };
}

/** Removes every hook object whose command contains taskmaster_decide.py, and nothing else. */
export function uninstallDecide(options: UninstallOptions): UninstallResult {
  const { settingsPath } = options;
  const now = options.now ?? ((): Date => new Date());
  const loaded = load(settingsPath);
  const { settings } = loaded;
  const table = settings.hooks;
  const removed = isRecord(table) ? stripOurs(table, isDecide) : [];
  if (removed.length === 0) return { settingsPath, backupPath: null, changed: false, removed };
  if (isRecord(table) && Object.keys(table).length === 0) delete settings.hooks;
  const backupPath = save(settingsPath, loaded, now());
  return { settingsPath, backupPath, changed: true, removed };
}
