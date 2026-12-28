import { closeSync, fstatSync, openSync } from 'node:fs';
import type { TranscriptPage, TranscriptRow } from '@taskmaster/shared';
import { contentBlocks, isHarnessText, rowTime, toolUseOf } from './sources/transcript';
import type { Line } from './util/lines';
import { CHUNK_BYTES, linesBackward } from './util/lines';
import { summarizeToolUse } from './util/tools';
import { clip, isRecord } from './util/values';

// What the transcript endpoints serve: a transcript line reduced to the rows a reader needs, and a page of lines read backwards
// from a byte offset, so that the last page of a 40 MB transcript costs a few hundred KB and not 40 MB. The rendering rules:
//   user line, tool_result blocks   one `tool` row per block (result.summary is the first 120 characters of its text, text is all of it, cut to 20 KB;
//                                   a text that was cut ends with "…" within its cap, see `clip`)
//   user line, anything else        a `user` row for what the human typed; a `meta` row for what the harness wrote: a line that is isMeta or
//                                   isCompactSummary, or has an origin that is not the human's (a peer, a task notification), or a text
//                                   that begins like a command echo, the interrupt marker or a task notification (NOT_A_PROMPT, the list the
//                                   prompt counter goes by too); nothing when it has no text
//   assistant line                  one row per block: text -> `assistant`, tool_use -> `tool` (its input as pretty JSON, cut to 20 KB); thinking is left out
//   system line                     a `meta` row with its text ("Context compacted" for a compact_boundary); nothing when it has none
//   a line marked isSidechain       belongs to a subagent: left out of the main transcript, kept in the subagent's own
//   every other type                attachments, titles, permission modes, artifact rows, file history, api requests, and the types
//                                   later versions add: left out

const TEXT_CAP = 20 * 1024;     // characters of a tool input or a tool result that a row keeps
const SUMMARY_CHARS = 120;      // characters of a tool result that its summary keeps
export const MAX_PAGE_LINES = 200;

type Row = Record<string, unknown>;

export interface RenderOptions {
  /** Keep the lines marked isSidechain: for a subagent's own transcript, in which every line is. */
  sidechain?: boolean;
}

/** The text in a tool_result's content or a system line's message: a string as it is, a list of blocks as its text blocks one per line. */
function plainText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.flatMap((block: unknown) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n');
  }
  return isRecord(value) && 'content' in value ? plainText(value.content) : '';
}

function resultRow(block: Row, at: number, uuid: string | null): TranscriptRow {
  const words = plainText(block.content);
  return {
    at,
    role: 'tool',
    text: clip(words, TEXT_CAP),
    result: {
      forToolUseId: typeof block.tool_use_id === 'string' ? block.tool_use_id : '',
      summary: clip(words, SUMMARY_CHARS),
      isError: block.is_error === true,
    },
    uuid,
  };
}

/**
 * Whether the harness wrote the whole line, by its flags and its origin, as the prompt counter reads them: isMeta, isCompactSummary,
 * and an origin that is not an object with the kind human (a line with no origin at all, or a null one, is the human's).
 */
function writtenByHarness(row: Row): boolean {
  const { origin } = row;
  const notHuman = origin !== undefined && origin !== null && !(isRecord(origin) && origin.kind === 'human');
  return row.isMeta === true || row.isCompactSummary === true || notHuman;
}

function userRows(row: Row, at: number, uuid: string | null): TranscriptRow[] {
  const flagged = writtenByHarness(row);
  const rows: TranscriptRow[] = [];
  let words: string[] = [];
  // The text blocks between two results (an interrupt marker that comes with a denied call) are one row of their own, and the
  // prefixes are looked for at the start of each such group: a prompt typed in the same line keeps its place as the human's.
  const flush = (): void => {
    const text = words.join('\n');
    words = [];
    if (text.trim() === '') return;
    const role: TranscriptRow['role'] = flagged || isHarnessText(text) ? 'meta' : 'user';
    rows.push({ at, role, text, uuid });
  };
  for (const block of contentBlocks(row)) {
    if (block.type === 'tool_result') {
      flush();
      rows.push(resultRow(block, at, uuid));
    } else if (block.type === 'text' && typeof block.text === 'string') {
      words.push(block.text);
    }
  }
  flush();
  return rows;
}

function assistantRows(row: Row, at: number, uuid: string | null): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (const block of contentBlocks(row)) {
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text.trim() !== '') rows.push({ at, role: 'assistant', text: block.text, uuid });
      continue;
    }
    const tool = toolUseOf(block);   // null for thinking, images and every block type that is not a tool_use with an id and a name
    if (tool === null) continue;
    rows.push({
      at,
      role: 'tool',
      text: clip(JSON.stringify(tool.input, null, 2), TEXT_CAP),
      tool: { name: tool.name, summary: summarizeToolUse(tool.name, tool.input), id: tool.id },
      uuid,
    });
  }
  return rows;
}

function systemRows(row: Row, at: number, uuid: string | null): TranscriptRow[] {
  const text = row.subtype === 'compact_boundary' ? 'Context compacted' : plainText(row.content) || plainText(row.message);
  return text.trim() === '' ? [] : [{ at, role: 'meta', text, uuid }];
}

/** The rows one transcript line gives: none, one, or one per content block. Never throws. */
export function renderRow(line: object, options: RenderOptions = {}): TranscriptRow[] {
  if (!isRecord(line)) return [];
  if (line.isSidechain === true && options.sidechain !== true) return [];
  const at = rowTime(line);
  const uuid = typeof line.uuid === 'string' ? line.uuid : null;
  switch (line.type) {
    case 'user':
      return userRows(line, at, uuid);
    case 'assistant':
      return assistantRows(line, at, uuid);
    case 'system':
      return systemRows(line, at, uuid);
    default:
      return [];
  }
}

// Pages ---------------------------------------------------------------------------------------------------------------------

export interface PageOptions extends RenderOptions {
  /** Only lines that end at or before this byte offset count. The end of the file by default. */
  before?: number;
  /** How many raw lines the page holds (MAX_PAGE_LINES by default; Infinity for the whole file). */
  limit?: number;
  /** How many bytes are read at a time (256 KB). A test makes it small, to put the cuts between reads at every kind of place. */
  chunkBytes?: number;
}

/**
 * The last `limit` complete lines of the first `end` bytes of the file, newest first, found by reading backwards, `chunkBytes` at a
 * time, and stopping as soon as there are enough (see `linesBackward`). A line is complete when its newline is inside the range: the
 * bytes after the last newline are a line still being written, or a cut that landed inside one, and are not a line.
 */
function linesBefore(fd: number, end: number, limit: number, chunkBytes: number): Line[] {
  const lines: Line[] = [];
  if (!(limit >= 1)) return lines;   // a page of no lines reads nothing
  for (const line of linesBackward(fd, end, chunkBytes)) {
    lines.push(line);
    if (lines.length >= limit) break;
  }
  return lines;
}

/** The object a line holds, or null when it is not JSON or not an object. */
function parseLine(bytes: Buffer): object | null {
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * One page of a transcript: the rows of the last `limit` complete lines before the byte offset `before`, oldest first, and the
 * offset at which the earliest of those lines begins (null when that is the start of the file), which is the `before` of the page
 * that precedes this one. A line that is not JSON gives no row but is a line all the same. A file that cannot be read gives an
 * empty page. Reads only the chunks the page needs.
 */
export function readTranscriptPage(path: string, options: PageOptions = {}): TranscriptPage {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const { before } = options;
    const end = before === undefined || Number.isNaN(before) ? size : Math.min(Math.max(Math.trunc(before), 0), size);
    const chunkBytes = options.chunkBytes !== undefined && Number.isInteger(options.chunkBytes) && options.chunkBytes >= 1 ? options.chunkBytes : CHUNK_BYTES;
    const lines = linesBefore(fd, end, options.limit ?? MAX_PAGE_LINES, chunkBytes);
    const rows = lines.toReversed().flatMap(({ bytes }) => {
      const line = parseLine(bytes);
      return line === null ? [] : renderRow(line, options);
    });
    const earliest = lines.at(-1)?.start ?? 0;
    return { rows, nextBefore: earliest > 0 ? earliest : null };
  } catch {
    return { rows: [], nextBefore: null };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
