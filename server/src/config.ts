import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type Dispatch, NOTIFICATION_DEFAULTS, type NotificationKind, PERMISSION_MODES } from '@taskmaster/shared';
import { isRecord } from './util/values';

// taskmaster.config.json, read once at boot. Meet edits it by hand, so it is read tolerantly: a missing file, text that is not
// JSON, a key with the wrong type and a key nobody knows all leave the built-in default for that key and never throw.
export interface Config {
  workspaceRoot: string;
  port: number;
  staleAfterDays: number;
  staleSkipsWeekends: boolean;  // staleAfterDays then counts Monday to Friday only, local time
  retainEndedHours: number;
  includeOutsideWorkspace: boolean;
  // Context window size in tokens per model id, plus `default` for any model that has no entry of its own. A model id with a
  // trailing release date (claude-haiku-4-5-20251001) uses the entry of the undated id when it has none of its own.
  contextWindow: { default: number } & Record<string, number>;
  claudeHome: string;   // default os.homedir()/.claude; a leading "~" in the file is expanded
  dataDir: string;      // default <directory of the config file>/data
  glossaryDir: string;  // default <dataDir>/glossary
  kbDir: string;        // default <dataDir>/kb
  repoGroupsDir: string;  // default <dataDir>/repo-groups
  repoBasesFile: string;  // default <dataDir>/repo-bases.json
  notifications: Record<NotificationKind, boolean>;   // file values over NOTIFICATION_DEFAULTS; a non-boolean keeps the default
  boardUrl: string;
  decisions: { holdHours: number };
  autopilot: { holdBeforePush: boolean };
  finishedMinMinutes: number;
  glossarySelect: { enabled: boolean; model: string; threshold: number; nearMiss: number; jevTimeoutMs: number };
  dispatch: { settleMs: number; turnProofTimeoutMs: number; permissionMode: Dispatch['permissionMode']; useWorktree: boolean };
  router: { cursorBin: string; cursorModel: string | null; earlyFailureSeconds: number };
  learn: { enabled: boolean; hour: number; model: string; maxOpenProposals: number; batchSize: number };
}

// These match the taskmaster.config.json that Task 1 wrote. The model ids that Amendment 1 seeds live in that file, not here.
const DEFAULT_WORKSPACE_ROOT = '/Users/meet/workspace';
const DEFAULT_PORT = 4242;
const DEFAULT_STALE_AFTER_DAYS = 3;
const DEFAULT_RETAIN_ENDED_HOURS = 24;
const DEFAULT_WINDOW = 200_000;
export const DEFAULT_BOARD_URL = 'http://localhost:5173';
const DEFAULT_HOLD_HOURS = 8;
const MAX_HOLD_HOURS = 24;
const DEFAULT_FINISHED_MIN_MINUTES = 2;

/** taskmaster.config.json in `dir`, or workbus.config.json there when only the old name exists. */
export function resolveConfigPath(dir: string): string {
  const current = join(dir, 'taskmaster.config.json');
  return existsSync(current) ? current : join(dir, 'workbus.config.json');
}

/** The parsed file when it is a JSON object, else {} (missing, unreadable, not JSON, or not an object). */
function readConfigFile(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^﻿/, ''));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function expandHome(value: string): string {
  if (value === '~') return homedir();
  return value.startsWith('~/') ? join(homedir(), value.slice(2)) : value;
}

/** A non-blank string with a leading ~ expanded, made absolute against `baseDir` (the config file's directory). */
function pathSetting(value: unknown, fallback: string, baseDir: string): string {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  return resolve(baseDir, expandHome(value.trim()));
}

function numberSetting(value: unknown, fallback: number, accepts: (n: number) => boolean): number {
  return typeof value === 'number' && Number.isFinite(value) && accepts(value) ? value : fallback;
}

function flagSetting(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

const positive = (n: number): boolean => n > 0;
const unit = (n: number): boolean => n >= 0 && n <= 1;

function boardUrlSetting(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_BOARD_URL;
  const url = value.trim();
  return /^https?:\/\/./.test(url) ? url.replace(/\/+$/, '') : DEFAULT_BOARD_URL;
}

function glossarySelectSetting(value: unknown): Config['glossarySelect'] {
  const file = isRecord(value) ? value : {};
  const model = typeof file.model === 'string' && file.model.trim() !== '' ? file.model.trim() : 'jev-latest';
  return {
    enabled: flagSetting(file.enabled, true),
    model,
    threshold: numberSetting(file.threshold, 0.4, unit),
    nearMiss: numberSetting(file.nearMiss, 0.25, unit),
    jevTimeoutMs: numberSetting(file.jevTimeoutMs, 900, positive),
  };
}

function dispatchSetting(value: unknown): Config['dispatch'] {
  const file = isRecord(value) ? value : {};
  const mode = PERMISSION_MODES.find((known) => known === file.permissionMode);
  return {
    settleMs: Math.min(Math.max(numberSetting(file.settleMs, 5000, () => true), 0), 30_000),
    turnProofTimeoutMs: Math.min(Math.max(numberSetting(file.turnProofTimeoutMs, 120_000, () => true), 10_000), 600_000),
    permissionMode: mode ?? 'auto',
    useWorktree: flagSetting(file.useWorktree, true),
  };
}

function routerSetting(value: unknown): Config['router'] {
  const file = isRecord(value) ? value : {};
  const bin = typeof file.cursorBin === 'string' && file.cursorBin.trim() !== '' ? file.cursorBin.trim() : 'cursor-agent';
  const model = typeof file.cursorModel === 'string' && file.cursorModel.trim() !== '' ? file.cursorModel.trim() : null;
  return { cursorBin: bin, cursorModel: model, earlyFailureSeconds: numberSetting(file.earlyFailureSeconds, 120, positive) };
}

function learnSetting(value: unknown): Config['learn'] {
  const file = isRecord(value) ? value : {};
  const whole = (n: number): boolean => Number.isInteger(n) && n > 0;
  return {
    enabled: flagSetting(file.enabled, true),
    hour: numberSetting(file.hour, 6, (n) => Number.isInteger(n) && n >= 0 && n <= 23),
    model: typeof file.model === 'string' && file.model.trim() !== '' ? file.model.trim() : 'claude-sonnet-5-5',
    maxOpenProposals: numberSetting(file.maxOpenProposals, 3, whole),
    batchSize: numberSetting(file.batchSize, 40, whole),
  };
}

/** NOTIFICATION_DEFAULTS with each known kind replaced by the file's value when that is a boolean. */
function booleanMap(value: unknown): Record<NotificationKind, boolean> {
  const map = { ...NOTIFICATION_DEFAULTS };
  if (!isRecord(value)) return map;
  for (const kind of Object.keys(map) as NotificationKind[]) map[kind] = flagSetting(value[kind], map[kind]);
  return map;
}

/** The entries of a contextWindow map whose size is a positive finite number; anything else in it is dropped. */
function windowSizes(value: unknown): Record<string, number> {
  const sizes: Record<string, number> = {};
  if (!isRecord(value)) return sizes;
  for (const [model, size] of Object.entries(value)) {
    if (model === '__proto__') continue;
    if (typeof size === 'number' && Number.isFinite(size) && size > 0) sizes[model] = size;
  }
  return sizes;
}

/**
 * Reads the config file at `path` over the built-in defaults. A missing file gives all defaults, unknown keys are ignored,
 * and bad JSON falls back to the defaults instead of throwing. `contextWindow` is merged key by key, so a file that lists
 * only some models keeps the default window. Path settings expand a leading "~"; a relative one is anchored at the
 * directory of the config file, never at the process cwd.
 */
export function loadConfig(path: string): Config {
  const baseDir = dirname(resolve(path));
  const file = readConfigFile(path);
  const dataDir = pathSetting(file.dataDir, join(baseDir, 'data'), baseDir);
  return {
    workspaceRoot: pathSetting(file.workspaceRoot, DEFAULT_WORKSPACE_ROOT, baseDir),
    port: numberSetting(file.port, DEFAULT_PORT, (n) => Number.isInteger(n) && n >= 0 && n <= 65_535),
    staleAfterDays: numberSetting(file.staleAfterDays, DEFAULT_STALE_AFTER_DAYS, (n) => n >= 0),
    staleSkipsWeekends: flagSetting(file.staleSkipsWeekends, true),
    retainEndedHours: numberSetting(file.retainEndedHours, DEFAULT_RETAIN_ENDED_HOURS, (n) => n >= 0),
    includeOutsideWorkspace: flagSetting(file.includeOutsideWorkspace, false),
    contextWindow: { default: DEFAULT_WINDOW, ...windowSizes(file.contextWindow) },
    claudeHome: pathSetting(file.claudeHome, join(homedir(), '.claude'), baseDir),
    dataDir,
    glossaryDir: pathSetting(file.glossaryDir, join(dataDir, 'glossary'), baseDir),
    kbDir: pathSetting(file.kbDir, join(dataDir, 'kb'), baseDir),
    repoGroupsDir: pathSetting(file.repoGroupsDir, join(dataDir, 'repo-groups'), baseDir),
    repoBasesFile: pathSetting(file.repoBasesFile, join(dataDir, 'repo-bases.json'), baseDir),
    notifications: booleanMap(file.notifications),
    boardUrl: boardUrlSetting(file.boardUrl),
    decisions: { holdHours: Math.min(MAX_HOLD_HOURS, numberSetting(isRecord(file.decisions) ? file.decisions.holdHours : undefined, DEFAULT_HOLD_HOURS, positive)) },
    autopilot: { holdBeforePush: flagSetting(isRecord(file.autopilot) ? file.autopilot.holdBeforePush : undefined, false) },
    finishedMinMinutes: numberSetting(file.finishedMinMinutes, DEFAULT_FINISHED_MIN_MINUTES, positive),
    glossarySelect: glossarySelectSetting(file.glossarySelect),
    dispatch: dispatchSetting(file.dispatch),
    router: routerSetting(file.router),
    learn: learnSetting(file.learn),
  };
}

/**
 * The repo a working directory belongs to: its path relative to the workspace root ("Backend/storefront-server"), "." for
 * the root itself, and the absolute cwd unchanged when it is outside the workspace. An empty or relative cwd is also
 * returned unchanged, since `path.relative` would otherwise resolve it against the process cwd.
 */
export function repoFromCwd(cwd: string, workspaceRoot: string): string {
  if (!isAbsolute(cwd)) return cwd;
  const path = relative(workspaceRoot, cwd);
  if (path === '') return '.';
  if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) return cwd;
  return path;
}
