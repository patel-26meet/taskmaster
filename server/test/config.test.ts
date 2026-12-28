import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { NOTIFICATION_DEFAULTS } from '@taskmaster/shared';
import { loadConfig, repoFromCwd, resolveConfigPath } from '../src/config';
import { useTempDirs } from './helpers/temp';

// The repo's own config file (read, never written): the file Meet edits.
const repoConfigPath = resolveConfigPath(fileURLToPath(new URL('../..', import.meta.url)));


const DISPATCH_DEFAULTS = { settleMs: 5000, permissionMode: 'auto', useWorktree: true, turnProofTimeoutMs: 120_000 } as const;
const LEARN_DEFAULTS = { enabled: true, hour: 6, model: 'claude-sonnet-5-5', maxOpenProposals: 3, batchSize: 40 } as const;
const ROUTER_DEFAULTS = { cursorBin: 'cursor-agent', cursorModel: null, earlyFailureSeconds: 120 } as const;
const tempDir = useTempDirs('taskmaster-config-');

afterEach(() => {
});

/** Writes `content` (an object is stringified) to <tmp>/taskmaster.config.json and returns the path and its directory. */
function configFile(content: unknown): { path: string; dir: string } {
  const dir = tempDir();
  const path = join(dir, 'taskmaster.config.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return { path, dir };
}

describe('loadConfig defaults', () => {
  it('gives every default when the file does not exist, with data/ beside where the file would be', () => {
    const dir = tempDir();

    expect(loadConfig(join(dir, 'missing.json'))).toEqual({
      workspaceRoot: '/Users/meet/workspace',
      port: 4242,
      staleAfterDays: 3,
      staleSkipsWeekends: true,
      retainEndedHours: 24,
      includeOutsideWorkspace: false,
      contextWindow: { default: 200_000 },
      claudeHome: join(homedir(), '.claude'),
      dataDir: join(dir, 'data'),
      glossaryDir: join(dir, 'data', 'glossary'),
      kbDir: join(dir, 'data', 'kb'),
      repoGroupsDir: join(dir, 'data', 'repo-groups'),
      repoBasesFile: join(dir, 'data', 'repo-bases.json'),
      notifications: NOTIFICATION_DEFAULTS,
      boardUrl: 'http://localhost:5173',
      decisions: { holdHours: 8 },
      autopilot: { holdBeforePush: false },
      finishedMinMinutes: 2,
      glossarySelect: { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 },
      dispatch: DISPATCH_DEFAULTS, router: ROUTER_DEFAULTS, learn: LEARN_DEFAULTS,
    });
  });

  it.each([
    ['not JSON', '{ "port": 9'],
    ['empty', ''],
    ['a JSON array', '[1, 2]'],
    ['JSON null', 'null'],
    ['a JSON string', '"text"'],
    ['a JSON number', '42'],
  ])('falls back to the defaults, without throwing, when the file is %s', (_label, content) => {
    const { path, dir } = configFile(content);

    const config = loadConfig(path);

    expect(config.port).toBe(4242);
    expect(config.workspaceRoot).toBe('/Users/meet/workspace');
    expect(config.contextWindow).toEqual({ default: 200_000 });
    expect(config.dataDir).toBe(join(dir, 'data'));
  });

  it('falls back to the defaults when the path is a directory and so cannot be read as a file', () => {
    const dir = tempDir();

    expect(loadConfig(dir).port).toBe(4242);
  });

  it('does not share the default contextWindow object between calls', () => {
    const first = loadConfig(join(tempDir(), 'missing.json'));
    first.contextWindow['claude-x'] = 1;

    expect(loadConfig(join(tempDir(), 'missing.json')).contextWindow).toEqual({ default: 200_000 });
  });
});

describe('loadConfig reading the file', () => {
  it('merges the keys it finds over the defaults and ignores unknown keys', () => {
    const { path } = configFile({ port: 5151, staleAfterDays: 5, includeOutsideWorkspace: true, futureKey: { nested: true } });

    const config = loadConfig(path);

    expect(config.port).toBe(5151);
    expect(config.staleAfterDays).toBe(5);
    expect(config.includeOutsideWorkspace).toBe(true);
    expect(config.retainEndedHours).toBe(24);
    expect(config.workspaceRoot).toBe('/Users/meet/workspace');
    expect(config).not.toHaveProperty('futureKey');
  });

  it('reads workspaceRoot, retainEndedHours, claudeHome and dataDir', () => {
    const { path } = configFile({
      workspaceRoot: '/work/root',
      retainEndedHours: 6,
      claudeHome: '/elsewhere/claude',
      dataDir: '/elsewhere/data',
    });

    expect(loadConfig(path)).toMatchObject({
      workspaceRoot: '/work/root',
      retainEndedHours: 6,
      claudeHome: '/elsewhere/claude',
      dataDir: '/elsewhere/data',
    });
  });

  it('expands a leading ~ in claudeHome (and in the other path settings)', () => {
    expect(loadConfig(configFile({ claudeHome: '~/.claude-alt' }).path).claudeHome).toBe(join(homedir(), '.claude-alt'));
    expect(loadConfig(configFile({ claudeHome: '~' }).path).claudeHome).toBe(homedir());
    expect(loadConfig(configFile({ dataDir: '~/taskmaster-data' }).path).dataDir).toBe(join(homedir(), 'taskmaster-data'));
    expect(loadConfig(configFile({ workspaceRoot: '~/workspace' }).path).workspaceRoot).toBe(join(homedir(), 'workspace'));
  });

  it('only expands ~ at the start, and leaves ~user forms alone as relative paths', () => {
    const { path, dir } = configFile({ claudeHome: '/a/~/b', dataDir: '~other/data' });

    const config = loadConfig(path);

    expect(config.claudeHome).toBe('/a/~/b');
    expect(config.dataDir).toBe(join(dir, '~other', 'data'));
  });

  it('anchors a relative dataDir (and claudeHome) at the directory of the config file, not at the cwd', () => {
    const { path, dir } = configFile({ dataDir: 'state/data', claudeHome: '../claude' });

    const config = loadConfig(path);

    expect(config.dataDir).toBe(join(dir, 'state', 'data'));
    expect(config.claudeHome).toBe(join(dir, '..', 'claude'));
  });

  it('defaults dataDir to <directory of the config file>/data', () => {
    const { path, dir } = configFile({ port: 4000 });

    expect(loadConfig(path).dataDir).toBe(join(dir, 'data'));
  });

  it('drops a trailing slash from workspaceRoot so the repo of a cwd is computed against a clean root', () => {
    expect(loadConfig(configFile({ workspaceRoot: '/work/root/' }).path).workspaceRoot).toBe('/work/root');
  });

  it('keeps a default for each key whose value has the wrong type or is out of range', () => {
    const { path, dir } = configFile({
      workspaceRoot: 5,
      port: '4242',
      staleAfterDays: -1,
      staleSkipsWeekends: 'no',
      retainEndedHours: null,
      includeOutsideWorkspace: 'yes',
      claudeHome: '',
      dataDir: ['x'],
    });

    expect(loadConfig(path)).toEqual({
      workspaceRoot: '/Users/meet/workspace',
      port: 4242,
      staleAfterDays: 3,
      staleSkipsWeekends: true,
      retainEndedHours: 24,
      includeOutsideWorkspace: false,
      contextWindow: { default: 200_000 },
      claudeHome: join(homedir(), '.claude'),
      dataDir: join(dir, 'data'),
      glossaryDir: join(dir, 'data', 'glossary'),
      kbDir: join(dir, 'data', 'kb'),
      repoGroupsDir: join(dir, 'data', 'repo-groups'),
      repoBasesFile: join(dir, 'data', 'repo-bases.json'),
      notifications: NOTIFICATION_DEFAULTS,
      boardUrl: 'http://localhost:5173', decisions: { holdHours: 8 }, autopilot: { holdBeforePush: false }, finishedMinMinutes: 2,
      glossarySelect: { enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.25, jevTimeoutMs: 900 },
      dispatch: DISPATCH_DEFAULTS, router: ROUTER_DEFAULTS, learn: LEARN_DEFAULTS,
    });
  });

  it.each([[0], [65_535], [5151]])('accepts port %d', (port) => {
    expect(loadConfig(configFile({ port }).path).port).toBe(port);
  });

  it.each([[-1], [65_536], [1.5], [Number.NaN]])('rejects port %d', (port) => {
    // NaN has no JSON form, so it is written as null; the others go through as they are.
    expect(loadConfig(configFile({ port }).path).port).toBe(4242);
  });
});

describe('loadConfig contextWindow', () => {
  it('merges the file entries over the built-in default, key by key', () => {
    const { path } = configFile({ contextWindow: { 'claude-opus-5-5': 1_000_000, 'claude-haiku-4-5': 200_000 } });

    expect(loadConfig(path).contextWindow).toEqual({
      default: 200_000,
      'claude-opus-5-5': 1_000_000,
      'claude-haiku-4-5': 200_000,
    });
  });

  it('lets the file replace the default window itself', () => {
    expect(loadConfig(configFile({ contextWindow: { default: 128_000 } }).path).contextWindow).toEqual({ default: 128_000 });
  });

  it('drops entries whose value is not a positive finite number, and keeps the rest', () => {
    const { path } = configFile({
      contextWindow: { good: 500_000, zero: 0, negative: -5, text: '1000000', nothing: null, nested: { a: 1 }, list: [1] },
    });

    expect(loadConfig(path).contextWindow).toEqual({ default: 200_000, good: 500_000 });
  });

  it('ignores a contextWindow that is not an object', () => {
    for (const contextWindow of [5, 'big', null, [1, 2]]) {
      expect(loadConfig(configFile({ contextWindow }).path).contextWindow).toEqual({ default: 200_000 });
    }
  });

  it('does not let a __proto__ key in the file reach the prototype of the map', () => {
    const { path } = configFile('{ "contextWindow": { "__proto__": 5, "claude-x": 7 } }');

    const { contextWindow } = loadConfig(path);

    expect(Object.getPrototypeOf(contextWindow)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(contextWindow['claude-x']).toBe(7);
  });

  it('tolerates a byte-order mark at the start of the file', () => {
    expect(loadConfig(configFile('﻿{ "port": 4343 }').path).port).toBe(4343);
  });
});

describe('resolveConfigPath', () => {
  it('takes taskmaster.config.json when it exists, else workbus.config.json', () => {
    const dir = join(tempDir(), 'resolve');
    mkdirSync(dir);
    expect(resolveConfigPath(dir)).toBe(join(dir, 'workbus.config.json'));
    writeFileSync(join(dir, 'workbus.config.json'), '{}');
    expect(resolveConfigPath(dir)).toBe(join(dir, 'workbus.config.json'));
    writeFileSync(join(dir, 'taskmaster.config.json'), '{}');
    expect(resolveConfigPath(dir)).toBe(join(dir, 'taskmaster.config.json'));
  });
});

describe("the repo's own config file (Amendment 1 seed)", () => {
  it('lists the exact model ids with their documented windows and keeps the 200k default', () => {
    const { contextWindow } = loadConfig(repoConfigPath);

    expect(contextWindow).toEqual({
      default: 200_000,
      'claude-fable-5-1': 1_000_000,
      'claude-fable-5': 1_000_000,
      'claude-opus-5-5': 1_000_000,
      'claude-opus-5': 1_000_000,
      'claude-opus-4-8': 1_000_000,
      'claude-opus-4-7': 1_000_000,
      'claude-opus-4-6': 1_000_000,
      'claude-sonnet-5-5': 1_000_000,
      'claude-sonnet-5': 1_000_000,
      'claude-sonnet-4-6': 1_000_000,
      'claude-haiku-5-5': 1_000_000,
      'claude-haiku-4-5': 200_000,
    });
  });

  it('reads staleSkipsWeekends when it is a boolean', () => {
    const { path } = configFile({ staleSkipsWeekends: false });
    expect(loadConfig(path).staleSkipsWeekends).toBe(false);
  });

  it('keeps the values Task 1 wrote', () => {
    expect(loadConfig(repoConfigPath)).toMatchObject({
      workspaceRoot: '/Users/meet/workspace',
      port: 4242,
      staleAfterDays: 3,
      staleSkipsWeekends: true,
      retainEndedHours: 24,
      includeOutsideWorkspace: false,
    });
  });
});

describe('repoFromCwd', () => {
  const root = '/Users/meet/workspace';

  it('is the path relative to the workspace root for a directory inside it', () => {
    expect(repoFromCwd('/Users/meet/workspace/Backend/storefront-server', root)).toBe('Backend/storefront-server');
    expect(repoFromCwd('/Users/meet/workspace/meet-taskmaster', root)).toBe('meet-taskmaster');
  });

  it('is "." for the workspace root itself, with or without a trailing slash', () => {
    expect(repoFromCwd(root, root)).toBe('.');
    expect(repoFromCwd(`${root}/`, root)).toBe('.');
    expect(repoFromCwd(root, `${root}/`)).toBe('.');
  });

  it('is the absolute cwd, unchanged, for a directory outside the workspace', () => {
    expect(repoFromCwd('/Users/meet/personal/x', root)).toBe('/Users/meet/personal/x');
    expect(repoFromCwd('/Users/meet', root)).toBe('/Users/meet');
    expect(repoFromCwd('/', root)).toBe('/');
  });

  it('does not take a sibling whose name starts with the root name for a directory inside it', () => {
    expect(repoFromCwd('/Users/meet/workspace-old/app', root)).toBe('/Users/meet/workspace-old/app');
    expect(repoFromCwd('/Users/meet/workspace2', root)).toBe('/Users/meet/workspace2');
  });

  it('returns an empty or relative cwd unchanged instead of resolving it against the process cwd', () => {
    expect(repoFromCwd('', root)).toBe('');
    expect(repoFromCwd('Backend/x', root)).toBe('Backend/x');
  });

  it('works for a root that is "/"', () => {
    expect(repoFromCwd('/a/b', '/')).toBe('a/b');
    expect(repoFromCwd('/', '/')).toBe('.');
  });
});

describe('loadConfig glossary, kb and notifications', () => {
  it('puts glossaryDir and kbDir under dataDir, following a dataDir override', () => {
    const { path } = configFile({ dataDir: '/elsewhere/data' });

    const config = loadConfig(path);

    expect(config.glossaryDir).toBe('/elsewhere/data/glossary');
    expect(config.kbDir).toBe('/elsewhere/data/kb');
    expect(config.repoGroupsDir).toBe('/elsewhere/data/repo-groups');
    expect(config.repoBasesFile).toBe('/elsewhere/data/repo-bases.json');
  });

  it('accepts absolute overrides and anchors a relative glossaryDir at the config file directory', () => {
    const abs = configFile({ glossaryDir: '/g', kbDir: '/k' });
    const rel = configFile({ glossaryDir: 'notes/glossary' });

    expect(loadConfig(abs.path)).toMatchObject({ glossaryDir: '/g', kbDir: '/k' });
    expect(loadConfig(rel.path).glossaryDir).toBe(join(rel.dir, 'notes', 'glossary'));
  });

  it('lays boolean notification values over the defaults and keeps the default for a bad value', () => {
    const { path } = configFile({ notifications: { kbWritten: true, waiting: 'yes', stale: null, bogus: true } });

    expect(loadConfig(path).notifications).toEqual({ ...NOTIFICATION_DEFAULTS, kbWritten: true });
  });

  it('keeps every default when notifications is not an object', () => {
    expect(loadConfig(configFile({ notifications: [true] }).path).notifications).toEqual(NOTIFICATION_DEFAULTS);
  });
});

describe('loadConfig inbox and glossary selection', () => {
  const select = (value: unknown) => loadConfig(configFile({ glossarySelect: value }).path).glossarySelect;

  it('reads the dispatch and router settings, clamped', () => {
    const read = (file: Record<string, unknown>) => loadConfig(configFile(file).path);
    expect(read({}).dispatch).toEqual(DISPATCH_DEFAULTS);
    expect(read({}).router).toEqual(ROUTER_DEFAULTS);
    expect(read({}).learn).toEqual(LEARN_DEFAULTS);
    expect(read({ dispatch: { waitSeconds: 30 } }).dispatch).toEqual(DISPATCH_DEFAULTS);
    expect(read({ dispatch: { settleMs: 99_999 } }).dispatch.settleMs).toBe(30_000);
    expect(read({ dispatch: { settleMs: -1 } }).dispatch.settleMs).toBe(0);
    expect(read({}).dispatch.turnProofTimeoutMs).toBe(120_000);
    expect(read({ dispatch: { turnProofTimeoutMs: 5 } }).dispatch.turnProofTimeoutMs).toBe(10_000);
    expect(read({ dispatch: { turnProofTimeoutMs: 9e6 } }).dispatch.turnProofTimeoutMs).toBe(600_000);
    expect(read({ dispatch: { permissionMode: 'yolo' } }).dispatch.permissionMode).toBe('auto');
    expect(read({ dispatch: { permissionMode: 'plan', useWorktree: false } }).dispatch).toMatchObject({ permissionMode: 'plan', useWorktree: false });
    expect(read({ router: { cursorModel: '' } }).router.cursorModel).toBeNull();
    expect(read({ router: { cursorModel: 'gpt-5', cursorBin: '/x/cursor-agent', earlyFailureSeconds: 30 } }).router).toEqual({ cursorBin: '/x/cursor-agent', cursorModel: 'gpt-5', earlyFailureSeconds: 30 });
  });

  it('reads the learn settings and keeps the default for a bad one', () => {
    const read = (value: unknown) => loadConfig(configFile({ learn: value }).path).learn;
    expect(read({ enabled: false, hour: 0, model: ' claude-haiku-4-5 ', maxOpenProposals: 5, batchSize: 10 })).toEqual({ enabled: false, hour: 0, model: 'claude-haiku-4-5', maxOpenProposals: 5, batchSize: 10 });
    expect(read({ enabled: 'no', hour: 24, model: '', maxOpenProposals: 0, batchSize: 2.5 })).toEqual(LEARN_DEFAULTS);
    expect(read('x')).toEqual(LEARN_DEFAULTS);
  });

  it('holds for at most 24 hours, and the retired decisions.waitSeconds is ignored', () => {
    expect(loadConfig(configFile({ decisions: { holdHours: 24 } }).path).decisions.holdHours).toBe(24);
    expect(loadConfig(configFile({ decisions: { holdHours: 25 } }).path).decisions.holdHours).toBe(24);
    expect(loadConfig(configFile({ decisions: { waitSeconds: 120 } }).path).decisions).toEqual({ holdHours: 8 });
  });

  it('reads valid values', () => {
    const { path } = configFile({
      boardUrl: 'https://board.example/', decisions: { holdHours: 2.5 }, finishedMinMinutes: 5,
      glossarySelect: { enabled: false, model: 'jev-x', threshold: 0.6, nearMiss: 0, jevTimeoutMs: 500 },
    });

    const config = loadConfig(path);

    expect(config.boardUrl).toBe('https://board.example');
    expect(config.decisions).toEqual({ holdHours: 2.5 });
    expect(config.finishedMinMinutes).toBe(5);
    expect(config.glossarySelect).toEqual({ enabled: false, model: 'jev-x', threshold: 0.6, nearMiss: 0, jevTimeoutMs: 500 });
  });

  it('reads autopilot.holdBeforePush and ignores a non-boolean', () => {
    expect(loadConfig(configFile({ autopilot: { holdBeforePush: true } }).path).autopilot).toEqual({ holdBeforePush: true });
    expect(loadConfig(configFile({ autopilot: { holdBeforePush: 'yes' } }).path).autopilot).toEqual({ holdBeforePush: false });
  });

  it.each([2, 'x', -0.1, null])('falls back to 0.4 for a bad threshold %j', (threshold) => {
    expect(select({ threshold }).threshold).toBe(0.4);
  });

  it('falls back per key, leaving the good ones', () => {
    const got = select({ threshold: 2, nearMiss: 0.1, model: '  ', jevTimeoutMs: -5, enabled: 'yes' });

    expect(got).toEqual({ enabled: true, model: 'jev-latest', threshold: 0.4, nearMiss: 0.1, jevTimeoutMs: 900 });
  });

  it.each(['localhost:5173', '', 5, 'ftp://x'])('falls back for boardUrl %j', (boardUrl) => {
    expect(loadConfig(configFile({ boardUrl }).path).boardUrl).toBe('http://localhost:5173');
  });

  it.each([0, -1, 'x'])('falls back for holdHours and finishedMinMinutes %j', (bad) => {
    const config = loadConfig(configFile({ decisions: { holdHours: bad }, finishedMinMinutes: bad }).path);

    expect(config.decisions.holdHours).toBe(8);
    expect(config.finishedMinMinutes).toBe(2);
  });
});
