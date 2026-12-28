import { fileURLToPath } from 'node:url';
import {
  SettingsError,
  load,
  nextBackupPath,
  save,
  shellQuote,
  stripOurs,
  type HookStatus,
  type InstallResult,
  type UninstallOptions,
  type UninstallResult,
} from './installer';
import { isRecord } from './util/values';

// The three synchronous hooks that run hooks/taskmaster_context.py and hand the glossary and the knowledge base to a session. They sit
// beside the relay's async entries in the same events; the two kinds are told apart by the script name in the command.

/** What marks a hook object as ours: the name of the script in its command. */
export const CONTEXT_MARKER = 'taskmaster_context.py';
const LEGACY_CONTEXT_MARKER = 'workbus_context.py';

export interface ContextEventSpec {
  event: 'SessionStart' | 'SubagentStart' | 'UserPromptSubmit';
  matcher?: string;
}

export const CONTEXT_EVENTS: readonly ContextEventSpec[] = [
  { event: 'SessionStart', matcher: 'startup|resume|clear|compact' },
  { event: 'SubagentStart', matcher: '*' },
  { event: 'UserPromptSubmit' },
];

const CONTEXT_TIMEOUT_SECONDS = 10;

export interface ContextHook {
  type: 'command';
  command: string;
  timeout: number;
}

export interface ContextGroup {
  matcher?: string;
  hooks: ContextHook[];
}

export interface ContextInstallOptions {
  settingsPath: string;
  glossaryDir: string;
  kbDir: string;
  workspaceRoot: string;
  /** Default: hooks/taskmaster_context.py of this repo. */
  scriptPath?: string;
  now?: () => Date;
  dryRun?: boolean;
}

/** hooks/taskmaster_context.py of this repo, found from where this file is, never from the working directory. */
export function defaultContextScriptPath(): string {
  return fileURLToPath(new URL('../../hooks/taskmaster_context.py', import.meta.url));
}

function commandFor(options: ContextInstallOptions, event: string): string {
  const script = options.scriptPath ?? defaultContextScriptPath();
  return `python3 -I -S ${shellQuote(script)} --glossary ${shellQuote(options.glossaryDir)} --kb ${shellQuote(options.kbDir)} --workspace ${shellQuote(options.workspaceRoot)} ${event}`;
}

/** The settings fragment for the three events: `{ <Event>: [ { matcher?, hooks: [ <the hook> ] } ] }`. Pure. */
export function buildContextEntries(options: ContextInstallOptions): Record<string, ContextGroup[]> {
  return Object.fromEntries(
    CONTEXT_EVENTS.map(({ event, matcher }) => {
      const hook: ContextHook = { type: 'command', command: commandFor(options, event), timeout: CONTEXT_TIMEOUT_SECONDS };
      return [event, [matcher === undefined ? { hooks: [hook] } : { matcher, hooks: [hook] }]];
    }),
  );
}

function isContext(hook: unknown): boolean {
  return isRecord(hook) && typeof hook.command === 'string' && (hook.command.includes(CONTEXT_MARKER) || hook.command.includes(LEGACY_CONTEXT_MARKER));
}

/**
 * One hook of ours per event, equal to the wanted one: a missing one is added after the user's, a present one gets the wanted
 * command and timeout and loses any `async`, and a second one is removed. The matcher is reset only when our hook is alone in its group.
 */
export function mergeEvent(
  table: Record<string, unknown>,
  event: string,
  wanted: ContextGroup,
  settingsPath: string,
  isMine: (hook: unknown) => boolean = isContext,
): HookStatus {
  const current = table[event];
  if (current === undefined || current === null) {
    table[event] = [wanted];
    return 'added';
  }
  if (!Array.isArray(current)) throw new SettingsError(`"hooks.${event}" in ${settingsPath} is not a list, so it was left alone`);
  const found: { group: Record<string, unknown>; list: unknown[]; hook: Record<string, unknown> }[] = [];
  for (const group of current) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    const list: unknown[] = group.hooks;
    for (const hook of list) if (isRecord(hook) && isMine(hook)) found.push({ group, list, hook });
  }
  const [keep, ...duplicates] = found;
  if (keep === undefined) {
    current.push(wanted);
    return 'added';
  }
  let changed = false;
  for (const [key, value] of Object.entries(wanted.hooks[0] ?? {})) {
    if (keep.hook[key] !== value) {
      keep.hook[key] = value;
      changed = true;
    }
  }
  if ('async' in keep.hook) {
    delete keep.hook.async;
    changed = true;
  }
  for (const duplicate of duplicates) {
    duplicate.list.splice(duplicate.list.indexOf(duplicate.hook), 1);
    if (duplicate.list.length === 0) current.splice(current.indexOf(duplicate.group), 1);
    changed = true;
  }
  if (wanted.matcher !== undefined && keep.list.length === 1 && keep.group.matcher !== wanted.matcher) {
    keep.group.matcher = wanted.matcher;
    changed = true;
  }
  return changed ? 'updated' : 'unchanged';
}

/** Adds the three context hooks to the settings file, or brings ones already there up to date; the relay's hooks are not touched. */
export function installContext(options: ContextInstallOptions): InstallResult {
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
  const events = Object.entries(buildContextEntries(options)).map(([event, [group]]) => ({
    event,
    status: mergeEvent(table, event, group as ContextGroup, settingsPath),
  }));
  const changed = events.some((entry) => entry.status !== 'unchanged');
  if (options.dryRun === true) {
    const planned = changed && loaded.bytes !== null ? nextBackupPath(settingsPath, now()) : null;
    return { settingsPath, backupPath: planned, changed, events, hooks: table };
  }
  const backupPath = changed ? save(settingsPath, loaded, now()) : null;
  return { settingsPath, backupPath, changed, events, hooks: table };
}

/** Removes every hook object whose command contains taskmaster_context.py, and nothing else. */
export function uninstallContext(options: UninstallOptions): UninstallResult {
  const { settingsPath } = options;
  const now = options.now ?? ((): Date => new Date());
  const loaded = load(settingsPath);
  const { settings } = loaded;
  const table = settings.hooks;
  const removed = isRecord(table) ? stripOurs(table, isContext) : [];
  if (removed.length === 0) return { settingsPath, backupPath: null, changed: false, removed };
  if (isRecord(table) && Object.keys(table).length === 0) delete settings.hooks;
  const backupPath = save(settingsPath, loaded, now());
  return { settingsPath, backupPath, changed: true, removed };
}
