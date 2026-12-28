import { randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRecord } from './util/values';

// Putting the taskmaster entries into Claude Code's user settings (~/.claude/settings.json) and taking them out again: the relay hook,
// for every event the ledger records, and the statusLine wrapper (hooks/taskmaster_statusline.py), which runs the statusline command that
// was there before it. Everything the user has in that file besides the taskmaster entries is left as it is: the file is read, only the
// taskmaster hook objects (or the statusLine command) are added, changed or removed, and it is written back with two-space indentation.
// A backup of the file goes to <settings dir>/backups/settings.json.taskmaster.<timestamp> before any write, and a run that would change
// nothing writes nothing.
// Every Claude Code that is running watches the settings file, so the file is never written into: the new text goes into a new file
// beside it, which is flushed and then renamed over the old one, and a reader sees the old file or the new one and nothing between.
// The new file and the backup have the mode the settings file had (0o600 for a file that did not exist: it can hold secrets).

/** What marks a hook object as ours: the name of the script in its command. */
export const HOOK_MARKER = 'taskmaster_hook.py';
/** The script name before the rename: hooks installed then are still found, and replaced by the next install. */
const LEGACY_HOOK_MARKER = 'workbus_hook.py';

export interface HookEventSpec {
  event: string;
  matcher?: string;   // only for the tool events, which Claude Code asks to name the tools they apply to
}

// The events the relay listens to, in the order of the plan. Adding an event is one line here. In slice 1 every hook is a relay
// and prints nothing, so PermissionRequest returns no decision and the normal flow is unchanged.
export const HOOK_EVENTS: readonly HookEventSpec[] = [
  // State-bearing: the session store maps these onto sessions (server/src/store/hooks.ts).
  { event: 'SessionStart' },
  { event: 'UserPromptSubmit' },
  { event: 'PreToolUse', matcher: '*' },
  { event: 'PostToolUse', matcher: '*' },
  { event: 'PostToolUseFailure' },
  { event: 'PermissionRequest' },
  { event: 'PermissionDenied' },
  { event: 'SubagentStart' },
  { event: 'SubagentStop' },
  { event: 'Stop' },
  { event: 'Notification' },
  { event: 'SessionEnd' },
  // Ledger-only: written to the ledger and nothing else.
  { event: 'PreCompact' },
  { event: 'PostCompact' },
  { event: 'PreModelSwitch' },
  { event: 'PostModelSwitch' },
  { event: 'UserPromptExpansion' },
  { event: 'TaskCreated' },
  { event: 'TaskCompleted' },
  { event: 'StopFailure' },
  { event: 'Elicitation' },
  { event: 'ElicitationResult' },
  { event: 'InstructionsLoaded' },
  { event: 'ConfigChange' },
  { event: 'CwdChanged' },
];

const HOOK_TIMEOUT_SECONDS = 5;

export interface HookCommand {
  type: 'command';
  command: string;
  timeout: number;
  async: boolean;
}

/** One entry of `settings.hooks.<Event>`: the tools it applies to (tool events only) and the hooks to run. */
export interface HookGroup {
  matcher?: string;
  hooks: HookCommand[];
}

/** A value in the shell's double quotes, with the four characters that are special there (\ " $ and the backtick) after a backslash. */
export function shellQuote(value: string): string {
  return `"${value.replace(/["\\$`]/g, '\\$&')}"`;
}

/** `python3 "<path>" <Event>`, the path in the shell's double quotes, with TASKMASTER_PORT in front when a port is given. */
function commandFor(hookPath: string, event: string, port: number | undefined): string {
  const environment = port === undefined ? '' : `TASKMASTER_PORT=${String(port)} `;
  return `${environment}python3 ${shellQuote(hookPath)} ${event}`;
}

/**
 * The settings fragment for every event in HOOK_EVENTS: `{ <Event>: [ { matcher?, hooks: [ <the hook> ] } ] }`, ready to be merged
 * into `settings.hooks`. Pure: each call builds new objects.
 */
export function buildHookEntries(hookPath: string, port?: number): Record<string, HookGroup[]> {
  return Object.fromEntries(
    HOOK_EVENTS.map(({ event, matcher }) => {
      const hook: HookCommand = { type: 'command', command: commandFor(hookPath, event, port), timeout: HOOK_TIMEOUT_SECONDS, async: true };
      const group: HookGroup = matcher === undefined ? { hooks: [hook] } : { matcher, hooks: [hook] };
      return [event, [group]];
    }),
  );
}

/** ~/.claude/settings.json */
export function defaultSettingsPath(): string {
  return join(homedir(), '.claude', 'settings.json');
}

/** hooks/taskmaster_hook.py of this repo, found from where this file is, never from the working directory. */
export function defaultHookPath(): string {
  return fileURLToPath(new URL('../../hooks/taskmaster_hook.py', import.meta.url));
}

/** A settings file that cannot be read, is read-only, or does not look like settings. The settings file has not been changed when this is thrown. */
export class SettingsError extends Error {}

// Reading, backing up, writing -----------------------------------------------------------------------------------------------

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

// The mode of a settings file that did not exist: nobody but the user reads it.
const NEW_FILE_MODE = 0o600;

export interface Loaded {
  settings: Record<string, unknown>;
  bytes: Buffer | null;   // the file exactly as it is, null when there is no file
  mode: number | null;    // its permission bits (what chmod takes), null when there is no file
}

/** The settings object in the file: `{}` for no file or an empty one, a SettingsError for anything that is not a JSON object. */
export function load(path: string): Loaded {
  let bytes: Buffer;
  let mode: number;
  try {
    bytes = readFileSync(path);
    mode = statSync(path).mode & 0o777;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { settings: {}, bytes: null, mode: null };
    throw new SettingsError(`cannot read ${path}: ${reasonOf(error)}`);
  }
  const body = bytes.toString('utf8').replace(/^\uFEFF/, '');
  if (body.trim() === '') return { settings: {}, bytes, mode };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    throw new SettingsError(`${path} is not valid JSON (${reasonOf(error)}), so it was left alone`);
  }
  if (!isRecord(parsed)) throw new SettingsError(`${path} is not a JSON object, so it was left alone`);
  return { settings: parsed, bytes, mode };
}

/**
 * Makes the file `path`, which must not be there, with this content and exactly this mode (the mode openSync is given is cut by the
 * umask, so it is set again on the file), flushed to disk. A file that was begun and could not be finished is removed again.
 */
function createFile(path: string, content: string | Buffer, mode: number): void {
  const fd = openSync(path, 'wx', mode);   // EEXIST when it is there: that file is not ours to remove
  try {
    try {
      fchmodSync(fd, mode);
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rmSync(path, { force: true });
    throw error;
  }
}

/** The path of a backup made at `now`: the second one made in the same millisecond has `-1` after it, the third `-2`... */
function backupPath(settingsPath: string, now: Date, attempt: number): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return join(dirname(settingsPath), 'backups', `settings.json.taskmaster.${stamp}${attempt === 0 ? '' : `-${String(attempt)}`}`);
}

/** The path the next backup would have, without making it. */
export function nextBackupPath(settingsPath: string, now: Date): string {
  for (let attempt = 0; ; attempt += 1) {
    const path = backupPath(settingsPath, now, attempt);
    if (!existsSync(path)) return path;
  }
}

/** Copies the file, byte for byte and with its mode, to <settings dir>/backups/settings.json.taskmaster.<timestamp>. An earlier backup is never replaced. */
function backUp(settingsPath: string, bytes: Buffer, mode: number, now: Date): string {
  mkdirSync(join(dirname(settingsPath), 'backups'), { recursive: true });
  for (let attempt = 0; ; attempt += 1) {
    const path = backupPath(settingsPath, now, attempt);
    try {
      createFile(path, bytes, mode);
      return path;
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
  }
}

/** The file `path` names, followed through any symlinks: the new file is made beside that one, so that a link stays a link. */
function realTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return path;   // no file yet
    throw error;
  }
}

/**
 * Puts `content` in the file `target` without anyone seeing it half written: it goes into a new file in the same directory (so the
 * rename stays on one file system), which is flushed and then renamed over `target`, in one step. `target` itself is never written to.
 */
function replaceFile(target: string, content: string, mode: number): void {
  const temporary = join(dirname(target), `.${basename(target)}.taskmaster-${String(process.pid)}-${randomBytes(4).toString('hex')}.tmp`);
  createFile(temporary, content, mode);
  try {
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Backs the file up when there is one, then writes the settings (see `replaceFile`). Returns the backup's path, null when there was
 * nothing to back up. A file the user has made read-only is left alone: renaming a new file over it would not respect that.
 */
export function save(settingsPath: string, loaded: Loaded, now: Date): string | null {
  const mode = loaded.mode ?? NEW_FILE_MODE;
  if (loaded.bytes !== null) {
    try {
      accessSync(settingsPath, constants.W_OK);
    } catch {
      throw new SettingsError(`${settingsPath} is read-only, so it was left alone`);
    }
  }
  const backup = loaded.bytes === null ? null : backUp(settingsPath, loaded.bytes, mode, now);
  mkdirSync(dirname(settingsPath), { recursive: true });
  replaceFile(realTarget(settingsPath), `${JSON.stringify(loaded.settings, null, 2)}\n`, mode);
  return backup;
}

/** True for a hook object whose command runs the relay script. */
function isOurs(hook: unknown): hook is Record<string, unknown> {
  return isRecord(hook) && typeof hook.command === 'string' && (hook.command.includes(HOOK_MARKER) || hook.command.includes(LEGACY_HOOK_MARKER));
}

// install ---------------------------------------------------------------------------------------------------------------------

export type HookStatus = 'added' | 'updated' | 'unchanged' | 'removed';

export interface InstallOptions {
  settingsPath: string;
  hookPath: string;
  port?: number;
  now?: () => Date;
  /** Work out the result and write nothing: no backup, no settings file, no directory. */
  dryRun?: boolean;
}

export interface InstallResult {
  settingsPath: string;
  /** The backup that was made (that would be made, for a dry run); null when nothing is written, or there was no settings file to back up. */
  backupPath: string | null;
  changed: boolean;
  events: { event: string; status: HookStatus }[];
  /** `settings.hooks` as it is after the merge: what was written (what would be written, for a dry run), in the order it has in the file. */
  hooks: Record<string, unknown>;
}

/** Every hook object of ours among the groups of one event, with the list it is in and the group that holds that list. */
function ourHooks(groups: unknown[]): { group: Record<string, unknown>; list: unknown[]; hook: Record<string, unknown> }[] {
  const found: { group: Record<string, unknown>; list: unknown[]; hook: Record<string, unknown> }[] = [];
  for (const group of groups) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) continue;
    const list: unknown[] = group.hooks;
    for (const hook of list) if (isOurs(hook)) found.push({ group, list, hook });
  }
  return found;
}

/**
 * Makes sure the event has exactly one hook of ours and that it is the wanted one. Missing: the wanted group is added after the
 * user's. Present: its command, timeout and async are set to the wanted values (any other key on it is the user's and stays); a
 * second one is removed, with its group if that leaves it empty. A tool event (PreToolUse, PostToolUse) is wanted for every tool:
 * when our hook is alone in its group, the group's matcher is set to the wanted one if it is anything else (a matcher that was
 * narrowed to "Bash" would have the hook miss every other tool). A group that holds hooks of the user's as well has a matcher
 * that is theirs, and it stays.
 */
function mergeEvent(table: Record<string, unknown>, event: string, wanted: HookGroup, settingsPath: string): HookStatus {
  const current = table[event];
  if (current === undefined || current === null) {
    table[event] = [wanted];
    return 'added';
  }
  if (!Array.isArray(current)) throw new SettingsError(`"hooks.${event}" in ${settingsPath} is not a list, so it was left alone`);
  const [keep, ...duplicates] = ourHooks(current);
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

/**
 * Adds the relay hook for every event in HOOK_EVENTS to the settings file, or brings an entry already there up to date. With
 * `dryRun` nothing is written, and the result says what a run would have done.
 */
export function installHooks(options: InstallOptions): InstallResult {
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

  const events = Object.entries(buildHookEntries(options.hookPath, options.port)).map(([event, [group]]) => ({
    event,
    status: mergeEvent(table, event, group, settingsPath),
  }));
  const changed = events.some((entry) => entry.status !== 'unchanged');
  if (options.dryRun === true) {
    const planned = changed && loaded.bytes !== null ? nextBackupPath(settingsPath, now()) : null;
    return { settingsPath, backupPath: planned, changed, events, hooks: table };
  }
  const backupPath = changed ? save(settingsPath, loaded, now()) : null;
  return { settingsPath, backupPath, changed, events, hooks: table };
}

// uninstall -------------------------------------------------------------------------------------------------------------------

export interface UninstallOptions {
  settingsPath: string;
  now?: () => Date;
}

export interface UninstallResult {
  settingsPath: string;
  backupPath: string | null;
  changed: boolean;
  removed: { event: string; count: number }[];   // the events that lost hooks, and how many
}

/** Takes our hook objects out of every event, dropping the groups and the event arrays that this leaves empty. */
export function stripOurs(table: Record<string, unknown>, matches: (hook: unknown) => boolean = isOurs): { event: string; count: number }[] {
  const removed: { event: string; count: number }[] = [];
  for (const [event, groups] of Object.entries(table)) {
    if (!Array.isArray(groups)) continue;
    let count = 0;
    const kept: unknown[] = [];
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const remaining: unknown[] = group.hooks.filter((hook: unknown) => !matches(hook));
      const dropped = group.hooks.length - remaining.length;
      count += dropped;
      if (dropped === 0) {
        kept.push(group);
      } else if (remaining.length > 0) {
        group.hooks = remaining;
        kept.push(group);
      }
    }
    if (count === 0) continue;   // nothing of ours here: empty groups or arrays that the user left are not tidied up
    removed.push({ event, count });
    if (kept.length > 0) table[event] = kept;
    else delete table[event];
  }
  return removed;
}

/** Removes every hook object whose command contains taskmaster_hook.py, and nothing else. */
export function uninstallHooks(options: UninstallOptions): UninstallResult {
  const { settingsPath } = options;
  const now = options.now ?? ((): Date => new Date());
  const loaded = load(settingsPath);
  const { settings } = loaded;
  const table = settings.hooks;
  const removed = isRecord(table) ? stripOurs(table) : [];
  if (removed.length === 0) return { settingsPath, backupPath: null, changed: false, removed };
  if (isRecord(table) && Object.keys(table).length === 0) delete settings.hooks;
  const backupPath = save(settingsPath, loaded, now());
  return { settingsPath, backupPath, changed: true, removed };
}

// statusLine ------------------------------------------------------------------------------------------------------------------

/** What marks the statusLine command as ours: the name of the wrapper script in it. */
export const STATUSLINE_MARKER = 'taskmaster_statusline.py';
const LEGACY_STATUSLINE_MARKER = 'workbus_statusline.py';

function runsStatuslineWrapper(command: string): boolean {
  return command.includes(STATUSLINE_MARKER) || command.includes(LEGACY_STATUSLINE_MARKER);
}

/** hooks/taskmaster_statusline.py of this repo, found from where this file is, never from the working directory. */
export function defaultStatuslineScriptPath(): string {
  return fileURLToPath(new URL('../../hooks/taskmaster_statusline.py', import.meta.url));
}

// A word as shellQuote writes it: double quotes around characters that are not special inside them, or are one of the four after a
// backslash. The command it writes is read back by this pattern and no other, so that a command that was edited is never misread.
const QUOTED = String.raw`"(?:[^"\\$\x60]|\\["\\$\x60])*"`;
const QUOTED_WORD = new RegExp(`^${QUOTED}$`);
const STATUSLINE_COMMAND = new RegExp(`^python3 -I -S (${QUOTED}) --data (${QUOTED})(?: --then (${QUOTED}))?$`);

/** The value of a word that matches QUOTED. */
function unquoted(word: string): string {
  return word.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
}

/** The value of a word that shellQuote wrote, or null for any other text. */
export function shellUnquote(word: string): string | null {
  return QUOTED_WORD.test(word) ? unquoted(word) : null;
}

/**
 * The statusLine command that runs the wrapper: `python3 -I -S "<script>" --data "<dir>" --then "<previous>"`, or without --then when
 * there was no statusline command before it. Python starts faster without site-packages and the PYTHON* variables (-I -S), and the
 * wrapper needs neither: Claude Code runs the command on every refresh of the status line.
 */
export function statuslineCommand(scriptPath: string, statuslineDir: string, previous: string | null): string {
  const command = `python3 -I -S ${shellQuote(scriptPath)} --data ${shellQuote(statuslineDir)}`;
  return previous === null ? command : `${command} --then ${shellQuote(previous)}`;
}

export interface StatuslineCommandParts {
  scriptPath: string;
  statuslineDir: string;
  previous: string | null;
}

/** What `statuslineCommand` was given, read back from the command it made; null for any other command, one of its own that was edited included. */
export function readStatuslineCommand(command: string): StatuslineCommandParts | null {
  const match = STATUSLINE_COMMAND.exec(command);
  if (match === null) return null;
  const [, script, dir, previous] = match;
  if (script === undefined || dir === undefined) return null;   // both groups take part in every match
  return { scriptPath: unquoted(script), statuslineDir: unquoted(dir), previous: previous === undefined ? null : unquoted(previous) };
}

/** A statusLine that Claude Code runs a command for: `{ "type": "command", "command": "...", ... }`. */
function isCommandStatusline(value: unknown): value is Record<string, unknown> & { command: string } {
  return isRecord(value) && value.type === 'command' && typeof value.command === 'string';
}

/** The statusline command that a command of ours runs after it (null when it runs none). A SettingsError when it cannot be read back. */
function wrappedBy(command: string, settingsPath: string): string | null {
  const parts = readStatuslineCommand(command);
  if (parts === null) {
    throw new SettingsError(
      `the statusLine command in ${settingsPath} runs ${STATUSLINE_MARKER} but is not the command taskmaster writes, so the command it runs after it cannot be read back; it was left alone`,
    );
  }
  return parts.previous;
}

export type StatuslineStatus = 'added' | 'updated' | 'unchanged';

export interface StatuslineInstallOptions {
  settingsPath: string;
  /** The absolute path of taskmaster_statusline.py. */
  scriptPath: string;
  /** <dataDir>/statusline, absolute: where the wrapper writes the status JSON and the server reads it. */
  statuslineDir: string;
  now?: () => Date;
  /** Work out the result and write nothing: no backup, no settings file, no directory. */
  dryRun?: boolean;
}

export interface StatuslineInstallResult {
  settingsPath: string;
  /** The backup that was made (that would be made, for a dry run); null when nothing is written, or there was no settings file to back up. */
  backupPath: string | null;
  /** added: the statusLine was not ours, or there was none; updated: ours, with another script or directory; unchanged: ours, as it should be. */
  status: StatuslineStatus;
  changed: boolean;
  /** The statusline command the wrapper runs after it: the one that was there before the install, null when there was none. */
  previous: string | null;
  /** `settings.statusLine` after the install: what was written (what would be written, for a dry run). */
  statusLine: Record<string, unknown>;
}

/**
 * Makes the wrapper the statusLine command. The command that was there is kept, to be run by the wrapper after it (--then); a statusLine
 * that is ours already keeps the one it wraps, so the wrapper never wraps itself. The other keys of the statusLine object, and everything
 * else in the file, stay as they are. A statusLine that is not a command statusLine, and one of ours that cannot be read back, are refused
 * with a SettingsError. With `dryRun` nothing is written, and the result says what a run would have done.
 */
export function installStatusline(options: StatuslineInstallOptions): StatuslineInstallResult {
  const { settingsPath } = options;
  const now = options.now ?? ((): Date => new Date());
  const loaded = load(settingsPath);
  const { settings } = loaded;
  const current: unknown = settings.statusLine;
  let statusLine: Record<string, unknown>;
  let previous: string | null;
  let status: StatuslineStatus;
  if (current === undefined || current === null) {
    previous = null;
    status = 'added';
    statusLine = { type: 'command', command: statuslineCommand(options.scriptPath, options.statuslineDir, null) };
  } else if (isCommandStatusline(current)) {
    const ours = runsStatuslineWrapper(current.command);
    previous = ours ? wrappedBy(current.command, settingsPath) : current.command;
    const command = statuslineCommand(options.scriptPath, options.statuslineDir, previous);
    status = !ours ? 'added' : current.command === command ? 'unchanged' : 'updated';
    current.command = command;   // in place: the object keeps its other keys, and its place in the file
    statusLine = current;
  } else {
    throw new SettingsError(`"statusLine" in ${settingsPath} is not a command statusLine ({ "type": "command", "command": ... }), so it was left alone`);
  }
  settings.statusLine = statusLine;

  const changed = status !== 'unchanged';
  if (options.dryRun === true) {
    const planned = changed && loaded.bytes !== null ? nextBackupPath(settingsPath, now()) : null;
    return { settingsPath, backupPath: planned, status, changed, previous, statusLine };
  }
  const backupPath = changed ? save(settingsPath, loaded, now()) : null;
  return { settingsPath, backupPath, status, changed, previous, statusLine };
}

export interface StatuslineUninstallResult {
  settingsPath: string;
  backupPath: string | null;
  changed: boolean;
  /** The command that is the statusLine command again; null when the statusLine was removed (there was none before), or nothing changed. */
  restored: string | null;
}

/**
 * Puts the statusline command that the wrapper runs after it back as the statusLine command, read back from the wrapper's --then, or
 * removes the statusLine when it runs none (there was none before the install). A statusLine that is not ours is left alone; one of ours
 * that cannot be read back is refused with a SettingsError.
 */
export function uninstallStatusline(options: UninstallOptions): StatuslineUninstallResult {
  const { settingsPath } = options;
  const now = options.now ?? ((): Date => new Date());
  const loaded = load(settingsPath);
  const { settings } = loaded;
  const current: unknown = settings.statusLine;
  if (!isRecord(current) || typeof current.command !== 'string' || !runsStatuslineWrapper(current.command)) {
    return { settingsPath, backupPath: null, changed: false, restored: null };
  }
  const previous = wrappedBy(current.command, settingsPath);
  if (previous === null) delete settings.statusLine;
  else current.command = previous;
  const backupPath = save(settingsPath, loaded, now());
  return { settingsPath, backupPath, changed: true, restored: previous };
}
