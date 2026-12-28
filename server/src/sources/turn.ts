import { readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { FinishedOutcome, TurnFacts } from '@taskmaster/shared';
import { isRecord, textOrNull } from '../util/values';
import { FILE_TOOLS } from '../util/tools';
import { NOT_A_PROMPT, contentBlocks, humanPromptText, reduceFacts, rowTime, textOf, toolUseOf } from './transcript';

type Row = Record<string, unknown>;

export const TEST_OR_BUILD = /\b((npm|yarn|pnpm)( run)? (test|build)|vitest|jest|go (test|build|vet)|pytest|make|tsc)\b/;

const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g;
const COMMAND_START = /^\s*(?:\w+=\S*\s+)*(?:(?:npx|pnpm exec|yarn) )?(?:python3? -m )?(?:(?:npm|yarn|pnpm)(?: run)? (?:test|build)|vitest|jest|go (?:test|build|vet)|pytest|make|tsc)(?![\w-])/;

export function isCheck(command: string): boolean {
  const bare = command.replace(QUOTED, '""');
  return bare.split(/&&|;|\|\|?/).some((part) => COMMAND_START.test(part));
}

const EDIT_TOOLS: ReadonlySet<string> = new Set([...FILE_TOOLS].filter((name) => name !== 'Read'));
const COMMIT_LINE = /^\[(.+?) ([0-9a-f]{7,})\] (.*)$/;
const GIT_COMMIT = /\bgit commit\b/;
const GIT_PUSH = /\bgit push\b/;
const CLEAR = '<command-name>/clear</command-name>';

type CallKind = 'commit' | 'push' | 'check';

/** The turn and what the next batch of rows needs to finish it: the Bash calls that wait for a result. */
export interface TurnState {
  facts: TurnFacts | null;
  open: Record<string, { kinds: CallKind[]; command: string }>;
  candidate: number | null;
}

function newTurn(startedAt: number): TurnFacts {
  return { startedAt, endedAt: null, toolCalls: 0, filesEdited: [], commits: [], pushed: false, failedCommand: null, lastMessage: null, lastText: null };
}

function copyState(state: TurnState): TurnState {
  const { facts } = state;
  const copy = facts === null ? null : { ...facts, filesEdited: [...facts.filesEdited], commits: [...facts.commits] };
  return { ...state, facts: copy, open: { ...state.open } };
}

function resultText(block: Row): string {
  const { content } = block;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? textOf(content.filter(isRecord)) : '';
}

function applyCall(state: TurnState & { facts: TurnFacts }, row: Row): void {
  const { facts } = state;
  for (const block of contentBlocks(row)) {
    const tool = toolUseOf(block);
    if (tool === null) continue;
    facts.toolCalls += 1;
    if (EDIT_TOOLS.has(tool.name)) {
      const path = textOrNull(tool.input.file_path) ?? textOrNull(tool.input.notebook_path);
      if (path !== null && !facts.filesEdited.includes(path)) facts.filesEdited.push(path);
    } else if (tool.name === 'Bash' && typeof tool.input.command === 'string') {
      const command = tool.input.command;
      const kinds: CallKind[] = [];
      if (GIT_COMMIT.test(command)) kinds.push('commit');
      if (GIT_PUSH.test(command)) kinds.push('push');
      if (isCheck(command)) kinds.push('check');
      if (kinds.length > 0) state.open[tool.id] = { kinds, command };
    }
  }
}

function applyResults(state: TurnState & { facts: TurnFacts }, row: Row): void {
  const { facts } = state;
  for (const block of contentBlocks(row)) {
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    const call = state.open[block.tool_use_id];
    if (call === undefined) continue;
    delete state.open[block.tool_use_id];
    const failed = block.is_error === true;
    if (call.kinds.includes('commit') && !failed) {
      const match = resultText(block).split('\n').map((line) => COMMIT_LINE.exec(line)).find((found) => found !== null);
      if (match != null) facts.commits.push({ sha: match[2] ?? null, message: match[3] ?? '' });
    }
    if (call.kinds.includes('push') && !failed) facts.pushed = true;
    if (call.kinds.includes('check')) facts.failedCommand = failed ? call.command : null;
  }
}

/**
 * Folds a batch of rows into the turn since the last real prompt: a prompt of the person starts one, `/clear` drops it, and a
 * slash command starts one when the assistant answers it. Pure like `reduceFacts`: `prev` and `rows` are not modified.
 */
export function foldTurn(prev: TurnState | null, rows: object[]): TurnState {
  const state = prev === null ? { facts: null, open: {}, candidate: null } : copyState(prev);
  for (const row of rows) {
    if (!isRecord(row) || row.isSidechain === true) continue;
    if (row.type === 'user') {
      const words = textOf(contentBlocks(row));
      if (humanPromptText(row) !== null) {
        Object.assign(state, { facts: newTurn(rowTime(row)), open: {}, candidate: null });
      } else if (words.includes(CLEAR)) {
        Object.assign(state, { facts: null, open: {}, candidate: null });
      } else if (isCommandRow(words)) {
        state.candidate = rowTime(row);
      } else if (state.facts !== null) {
        applyResults({ ...state, facts: state.facts }, row);
      }
    } else if (row.type === 'assistant' && row.isApiErrorMessage !== true) {
      if (state.candidate !== null) Object.assign(state, { facts: newTurn(state.candidate), open: {}, candidate: null });
      if (state.facts !== null) applyCall({ ...state, facts: state.facts }, row);
    }
  }
  return state;
}

function isCommandRow(words: string): boolean {
  const start = words.trimStart();
  return NOT_A_PROMPT.some((prefix) => (prefix === '<command-name>' || prefix === '<command-message>') && start.startsWith(prefix));
}

/** The turn since the last real prompt of these rows; null when there is no prompt (or a `/clear` came last). */
export function turnFacts(rows: unknown[]): TurnFacts | null {
  return reduceFacts(null, rows.filter(isRecord)).turn;
}

/** How a finished turn went: killed or hit by an API error inside it is badly, a failed test or build is failures, else done. */
export function outcomeOf(turn: TurnFacts, endReason: string | null, lastApiError: { at: number } | null): FinishedOutcome {
  const inside = lastApiError !== null && lastApiError.at >= turn.startedAt && (turn.endedAt === null || lastApiError.at <= turn.endedAt);
  if (endReason === 'process gone' || inside) return 'badly';
  return turn.failedCommand === null ? 'done' : 'failures';
}

function gitDirOf(start: string): string | null {
  for (let dir = resolve(start); ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    try {
      if (statSync(dot).isDirectory()) return dot;
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'));
      const target = pointer?.[1]?.trim();
      if (target !== undefined && target !== '') return isAbsolute(target) ? target : resolve(dir, target);
    } catch {
      // no .git here
    }
    if (dirname(dir) === dir) return null;
  }
}

/** The branch HEAD names in the repository at or above `cwd`: `detached@<sha7>` when detached, null when there is none. */
export function branchAt(cwd: string): string | null {
  if (cwd === '') return null;
  try {
    const gitDir = gitDirOf(cwd);
    if (gitDir === null) return null;
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref:\s*(.+)$/.exec(head)?.[1];
    if (ref !== undefined) return ref.replace(/^refs\/heads\//, '');
    return /^[0-9a-f]{7,}$/.test(head) ? `detached@${head.slice(0, 7)}` : null;
  } catch {
    return null;
  }
}
