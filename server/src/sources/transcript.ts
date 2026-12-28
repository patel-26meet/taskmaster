import { closeSync, fstatSync, openSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { SubagentSummary, TurnFacts } from '@taskmaster/shared';
import { readRange } from '../util/lines';
import { FILE_TOOLS, summarizeToolUse } from '../util/tools';
import { clip, isRecord, lastChars, oneLine, textOrNull } from '../util/values';
import type { TurnState } from './turn';
import { foldTurn } from './turn';

// ~/.claude/projects/<slug>/<sessionId>.jsonl: Claude Code appends one JSON row per line while a session runs. The
// row format is internal and changes between releases, so every reader here is tolerant and none of them throws:
// a line that is not a JSON object is skipped and counted, an unknown row type is ignored, a missing field takes its
// default.

type Row = Record<string, unknown>;

// Everything reduceFacts carries from one batch to the next is in these fields (`titleSource`, the tool_use id inside
// `pendingQuestion`, `closingText`, `interruptedAt`, `recentResults`), so a copy of the facts works as well as the object it was copied from.
export interface TranscriptFacts {
  title: string | null;                                           // the last custom-title row, else the last ai-title row
  titleSource: 'custom' | 'ai' | null;                            // which kind of row `title` came from; custom is never replaced
  model: string | null;                                           // from the last real assistant row
  effort: string | null;
  contextTokens: number;                                          // that row's input + cache-creation + cache-read tokens (last usage iteration if all 0)
  lastUserPrompt: string | null;                                  // at most 500 characters, the last a "…" when it was cut
  lastAt: number;                                                 // ms since epoch of the newest row timestamp, 0 when no row had one
  activity: string;                                               // "Running Bash: ...", "Asking you: ...", the latest assistant text, or ''
  pendingQuestion: { header: string; toolUseId: string; tool: string } | null;  // an AskUserQuestion or ExitPlanMode call (its tool_use id, its tool) with no result row yet
  subagents: SubagentSummary[];                                   // one per Agent tool call, in call order
  skippedRows: number;                                            // rows that were not objects with a string type
  assistantRows: number;                                          // assistant rows that are real responses (not API errors, not synthetic): each should name a model
  // The last row of the conversation that says something, when it is an assistant row that ends in text: the final paragraph of that text (see
  // finalParagraph), its last line, and when the row was written (0 when it has no time). Null when there is no such row, or an answer to it came: a
  // tool result, a prompt of the person, the interrupt of the turn, a tool call or more text of the assistant. This is what a session that has ended
  // its turn by asking something looks like. Rows that say nothing of it change nothing: the titles, attachments, system and bookkeeping rows, the user
  // rows that the harness wrote (a notification, the caveat and the echo of a local command, a shell command typed with `!`, a message of another
  // session), and the rows of a sidechain.
  closingText: { paragraph: string; line: string; text: string; at: number } | null;
  // When the newest user row that is an interrupt marker was written ("[Request interrupted by user]", or "... for tool use]", which a refused
  // permission request or an Esc on a question leaves): ms since epoch, 0 when there is none. A marker also closes the question that is open
  // when it comes (`pendingQuestion`). With `recentResults`, it is what tells that a permission request was answered in the transcript
  // (store/hooks.ts, ruling R55).
  interruptedAt: number;
  // The last RECENT_RESULTS tool_result blocks, oldest first, with the time of their rows (0 when a row has none) and what became of the call (`outcomeOf`).
  recentResults: { toolUseId: string; at: number; outcome: ResultOutcome }[];
  // The newest row that is an error message of Claude Code (`isApiErrorMessage`, or a text that begins "API Error"): when it was written (0 when it has no
  // time) and its text, one line of at most 500 characters. Null when there is none; a later reply does not clear it.
  lastApiError: { at: number; text: string } | null;
  // The turn since the last real prompt of the person (sources/turn.ts), and the calls of it that wait for a result, which a later batch finishes.
  turn: TurnFacts | null;
  turnState: TurnState | null;
}

/**
 * What became of a call, by its result: it ran (whatever the result says), it was refused (turned down or stopped by the person, which the transcript tells as
 * one, or denied by a rule or by the auto mode classifier), or it was cut off (by a message that was delivered, or a turn abort) or stopped by the Bash tool.
 */
export type ResultOutcome = 'ran' | 'refused' | 'interrupted';

function countOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** ms since epoch from a row's ISO-8601 `timestamp`; 0 when it is missing or is not an ISO date-time. */
export function rowTime(row: Row): number {
  const { timestamp } = row;
  if (typeof timestamp !== 'string' || !ISO_DATE_TIME.test(timestamp)) return 0;
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? 0 : parsed;
}

// Tailer: reads only what was appended since the last call.

const NEWLINE = 0x0a;
const NO_BYTES = Buffer.alloc(0);

/**
 * Reads a transcript incrementally. Each `readNew()` looks only at the bytes after the ones it has already handled, so
 * a transcript of any size costs what was appended since the last call. A last line without its newline is held back
 * as raw bytes (never parsed, never decoded) and finished by the next call.
 */
export class TranscriptTailer {
  readonly #path: string;
  #offset = 0;                  // bytes up to and including the last newline handled
  #pending: Buffer = NO_BYTES;  // bytes after #offset that have no newline yet; already read, so not read again
  #skipped = 0;

  constructor(path: string) {
    this.#path = path;
  }

  /** Where the complete lines end. A half-written last line is not counted. */
  get offset(): number {
    return this.#offset;
  }

  /** Lines dropped so far because they were not JSON objects. Blank lines are not counted. */
  get skipped(): number {
    return this.#skipped;
  }

  /** The rows appended since the last call. A missing or unreadable file gives [] and is tried again next time. */
  readNew(): object[] {
    let fd: number | undefined;
    try {
      fd = openSync(this.#path, 'r');
      const size = fstatSync(fd).size;
      let offset = this.#offset;
      let pending = this.#pending;
      if (size < offset) {
        // Fewer bytes than were already handled: the file was truncated or replaced, so start from the top.
        offset = 0;
        pending = NO_BYTES;
      } else if (size < offset + pending.length) {
        // The unfinished last row was cut back, so what was saved of it is stale.
        pending = NO_BYTES;
      }

      const fresh = readRange(fd, offset + pending.length, size);
      const data = pending.length === 0 ? fresh : Buffer.concat([pending, fresh]);
      const complete = data.lastIndexOf(NEWLINE) + 1;
      const rows: object[] = [];
      let skipped = 0;
      for (let start = 0; start < complete; ) {
        const end = data.indexOf(NEWLINE, start);
        const text = data.toString('utf8', start, end);
        start = end + 1;
        let value: unknown;
        try {
          value = JSON.parse(text);
        } catch {
          if (text.trim() !== '') skipped += 1;
          continue;
        }
        if (isRecord(value)) rows.push(value);
        else skipped += 1;
      }

      this.#offset = offset + complete;
      this.#pending = complete < data.length ? Buffer.from(data.subarray(complete)) : NO_BYTES;
      this.#skipped += skipped;
      return rows;
    } catch {
      return [];
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

/** `<projectsDir>/<slug>/<sessionId>.jsonl` for whichever project directory holds it, else null. */
export function findTranscript(projectsDir: string, sessionId: string): string | null {
  if (sessionId === '' || sessionId.includes('/') || sessionId.includes('..')) return null;
  let slugs: string[];
  try {
    slugs = readdirSync(projectsDir);
  } catch {
    return null;
  }
  for (const slug of slugs) {
    const candidate = join(projectsDir, slug, `${sessionId}.jsonl`);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not in this project (or the entry is not a directory)
    }
  }
  return null;
}

// Reading rows: blocks, tool calls, prompts, spawns, and the one-line summary of a tool call.

/** `message.content` as a list of blocks: a plain string is one text block, anything unusable gives []. */
export function contentBlocks(row: Row): Row[] {
  const { message } = row;
  if (!isRecord(message)) return [];
  const { content } = message;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

export interface ToolUse {
  id: string;
  name: string;
  input: Row;
}

/** A tool_use block with an id and a name; its input is {} when it is not an object (e.g. an unparsed input). */
export function toolUseOf(block: Row): ToolUse | null {
  const { id, name, input } = block;
  if (block.type !== 'tool_use' || typeof id !== 'string' || id === '' || typeof name !== 'string' || name === '') return null;
  return { id, name, input: isRecord(input) ? input : {} };
}

/**
 * What the session is doing while this tool call is open, in the words of a transcript ("Editing /repo/a.ts"; the hook side says
 * "Running Edit: /repo/a.ts", see store/hooks.ts): both are made from the summary of the call that `summarizeToolUse` gives.
 */
function activityFor(tool: ToolUse): string {
  const subject = summarizeToolUse(tool.name, tool.input);
  if (subject === '') return `Running ${tool.name}`;
  if (tool.name === 'Bash') return `Running Bash: ${subject}`;
  if (tool.name === 'Agent') return `Agent: ${subject}`;
  if (FILE_TOOLS.has(tool.name)) return `${tool.name === 'Read' ? 'Reading' : 'Editing'} ${subject}`;
  return `Running ${tool.name}`;
}

// The header ExitPlanMode's question gets. Its answered line differs from AskUserQuestion's, so the header tells them apart.
const PLAN_HEADER = 'approve the plan';

/**
 * AskUserQuestion and ExitPlanMode hand the turn to the human: the session is blocked until the call's result row
 * arrives. The header says what the human is asked; null for any other tool.
 */
function questionHeader(tool: ToolUse): string | null {
  if (tool.name === 'AskUserQuestion') return summarizeToolUse(tool.name, tool.input) || 'a question';
  if (tool.name === 'ExitPlanMode') return PLAN_HEADER;
  return null;
}

/** The activity line once the question has been answered. */
function answeredLine(header: string): string {
  return header === PLAN_HEADER ? 'Plan reviewed' : `Asked: ${header}`;
}

type PendingQuestion = NonNullable<TranscriptFacts['pendingQuestion']>;

/**
 * The activity line for the last tool_use or non-empty text block of a row, the question that call opens, if any, and the text of the block
 * when it is a text block (null for a tool call: the row does not end in text).
 */
function lastBlockOf(blocks: Row[]): { activity: string; question: PendingQuestion | null; text: string | null } | null {
  for (const block of blocks.toReversed()) {
    const tool = toolUseOf(block);
    if (tool !== null) {
      const header = questionHeader(tool);
      if (header === null) return { activity: activityFor(tool), question: null, text: null };
      return { activity: `Asking you: ${header}`, question: { header, toolUseId: tool.id, tool: tool.name }, text: null };
    }
    const text = block.type === 'text' && typeof block.text === 'string' ? block.text : '';
    const words = oneLine(text);
    if (words !== '') return { activity: clip(words, 90), question: null, text };
  }
  return null;
}

// How much of the final paragraph of a text is kept: its last characters, which are the ones that ask. Its last line is kept to as many of its first.
const MAX_PARAGRAPH = 1_000;

// The whole text of the closing row is kept to its last characters, for the inbox to show what was asked.
const MAX_WHOLE_TEXT = 20_000;

function wholeText(text: string): string {
  const whole = text.trim();
  return whole.length <= MAX_WHOLE_TEXT ? whole : `…${lastChars(whole, MAX_WHOLE_TEXT - 1)}`;
}

// The fence of a block of code in Markdown: three backticks or more (and no backtick after them on the line), or three tildes or more, indented by
// three spaces at most.
const FENCE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;

/**
 * The lines of a text without its blocks of fenced code. A block, fences included, becomes one empty line: it ends the paragraph before it and begins the
 * one after it, whatever blank lines it holds. A fence closes with a fence of the same kind that is at least as long and has nothing after it; a block
 * that is never closed runs to the end of the text. Code is not what the assistant asks.
 */
function proseLines(text: string): string[] {
  const lines: string[] = [];
  let opener: string | null = null;   // the fence the block of code we are in began with
  for (const line of text.split(/\r?\n/)) {
    const match = FENCE.exec(line);
    const fence = match === null ? null : (match[1] ?? match[2] ?? null);
    if (opener !== null) {
      if (fence !== null && fence[0] === opener[0] && fence.length >= opener.length && line.trim() === fence) opener = null;
      continue;
    }
    if (fence === null) {
      lines.push(line);
    } else {
      opener = fence;
      lines.push('');
    }
  }
  return lines;
}

/**
 * The last block of non-empty lines of a text, code left out (a line of only spaces or tabs is empty), as the last MAX_PARAGRAPH characters of it at
 * most, and its last line, trimmed, as its first MAX_PARAGRAPH characters at most. Both are empty for a text that is only code.
 */
function finalParagraph(text: string): { paragraph: string; line: string } {
  const lines = proseLines(text.trim());
  let end = lines.length;
  while (end > 0 && (lines[end - 1] ?? '').trim() === '') end -= 1;
  let start = end;
  while (start > 0 && (lines[start - 1] ?? '').trim() !== '') start -= 1;
  const block = lines.slice(start, end);
  return { paragraph: lastChars(block.join('\n').trim(), MAX_PARAGRAPH), line: clip((block.at(-1) ?? '').trim(), MAX_PARAGRAPH) };
}

// How the text of an interrupt marker begins: "[Request interrupted by user]" for an interrupted turn, "[Request interrupted by user for tool use]"
// for one interrupted at a tool call. It is a user row that the harness wrote, after the result of the call when there was one.
const INTERRUPTED = '[Request interrupted';

// How the text of a user row begins when the harness wrote it and the human did not: slash-command and shell (`!`) echoes, the
// interrupt marker, the notification that a background task is done, which is written in two forms (both are in the real
// transcripts: `<task-notification>` in 251 rows and `[SYSTEM NOTIFICATION - NOT USER INPUT]` in 21, all with the origin kind
// task-notification; they are listed here as well so that a row whose origin is missing is still no prompt), the message of an agent
// (`<agent-message from="...">`: a subagent's hand-back, or a message of another session), which reaches the UserPromptSubmit hook as it is
// (ruling R59), and the other texts that Claude Code writes into the conversation and itself takes for no input of the person: a message of
// another session or of the coordinator as it is put to the model ("Another Claude session sent a message", "The coordinator sent a message"),
// and a system reminder. The prompt counter skips such text, the transcript viewer (render.ts) shows it as a meta row, and the store takes a
// UserPromptSubmit of it for no prompt of the person (store/hooks.ts): this is the one list for the three, `isHarnessText`.
export const NOT_A_PROMPT: readonly string[] = [
  '<command-name>',
  '<command-message>',
  '<local-command-',
  '<bash-',
  INTERRUPTED,
  '<task-notification>',
  '[SYSTEM NOTIFICATION',
  '<agent-message',
  'Another Claude session sent a message',
  'The coordinator sent a message',
  '<system-reminder>',
];

/** Whether a text begins like a user line that the harness wrote (NOT_A_PROMPT), leading whitespace aside. */
export function isHarnessText(text: string): boolean {
  const start = text.trimStart();
  return NOT_A_PROMPT.some((prefix) => start.startsWith(prefix));
}

// What became of a call that did not run to its end, by the `toolDenialKind` of the row of its result, which Claude Code (2.1.309) writes beside
// every result it makes up for such a call:
//   user-rejected           the dialog answered "No", Esc at the dialog, and Esc on a call that was approved and runs: one row for the three, so the
//                           transcript cannot tell a call stopped while it ran from one turned down at its dialog, and both read as refused (ruling R68)
//   permission-rule         a deny rule, the permission mode or a hook denied it
//   automode-*              the auto mode classifier denied it, or could not judge it
//   cancelled               a dialog or a call cut off by a message that was delivered, by backgrounding, by the server's fallback, or a parked
//                           prompt of print mode
//   interrupted             a turn abort
const DENIAL_KINDS: Readonly<Record<string, ResultOutcome>> = {
  'user-rejected': 'refused',
  'permission-rule': 'refused',
  'automode-blocked': 'refused',
  'automode-unavailable': 'refused',
  'automode-parsing-error': 'refused',
  cancelled: 'interrupted',
  interrupted: 'interrupted',
};

// A row without the field (a Claude Code before it, or a kind not known yet) is read by the text of its result. A refusal begins "The user doesn't
// want to proceed with this tool use. The tool use was rejected ..." (the person turned the call down or stopped it, and may have said why), or
// "Permission for this action was denied by the Claude Code auto mode classifier ..."; a cancelled one begins "The user doesn't want to take this
// action right now. STOP what you are doing ...". Such a result is an error. "[Request interrupted by user for tool use]" is the text of the marker
// row that follows, never of a result.
const REFUSALS: readonly string[] = ["The user doesn't want to proceed", 'Permission for this action was denied'];
const CANCELLED = "The user doesn't want to take this action right now";

// The Bash tool's own result of a command it stopped while it ran is an error whose `toolUseResult.interrupted` is true, which is what Claude Code
// itself goes by, and its text has this tag after what the command printed (stderr such as "cwd was reset" comes before it). The tool may add notes
// after the tag (that a command went on in the background, a stale-read hint, the gh rate limit), so the tag is looked for, at the end of the text, only in a result that has no such field.
const BASH_ABORTED = '<error>Command was aborted before completion</error>';

/** The text blocks of a row, joined with a line break. */
export function textOf(blocks: Row[]): string {
  return blocks.flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n');
}

/**
 * What became of the call this tool_result block of `row` answers: 'ran' for a result that is no error. For an error: what the row's `toolDenialKind` says
 * (DENIAL_KINDS); else 'refused' for a text that begins as one of the REFUSALS and 'interrupted' for one that begins as the CANCELLED text; else, for a
 * command that the Bash tool stopped, 'interrupted': by its `toolUseResult.interrupted` when the result has that field, by BASH_ABORTED at the end of its text
 * when it has not. 'ran' for any other error, which is one of the call itself.
 */
function outcomeOf(block: Row, row: Row): ResultOutcome {
  if (block.is_error !== true) return 'ran';
  const kind = textOrNull(row.toolDenialKind);
  if (kind !== null && Object.hasOwn(DENIAL_KINDS, kind)) return DENIAL_KINDS[kind];
  const { content } = block;
  const words = typeof content === 'string' ? content : Array.isArray(content) ? textOf(content.filter(isRecord)) : '';
  const start = words.trimStart();
  if (REFUSALS.some((prefix) => start.startsWith(prefix))) return 'refused';
  if (start.startsWith(CANCELLED)) return 'interrupted';
  const { toolUseResult } = row;
  if (isRecord(toolUseResult) && typeof toolUseResult.interrupted === 'boolean') return toolUseResult.interrupted ? 'interrupted' : 'ran';
  return words.trimEnd().endsWith(BASH_ABORTED) ? 'interrupted' : 'ran';
}

/** Whether this `user` row is the marker of an interrupt: its text begins with "[Request interrupted". */
function isInterruptMarker(row: Row): boolean {
  return textOf(contentBlocks(row)).trimStart().startsWith(INTERRUPTED);
}

/**
 * The text of a prompt the human typed, or null when this `user` row is anything else (a tool result, a meta row...). A row the
 * harness wrote is told by its flags (isMeta, isCompactSummary, isSidechain), by an origin that is not the human's, and by how its
 * text begins (NOT_A_PROMPT); the transcript viewer applies the same tests to show such rows as meta (render.ts).
 */
export function humanPromptText(row: Row): string | null {
  if (row.isMeta === true || row.isCompactSummary === true || row.isSidechain === true) return null;
  const { origin } = row;
  if (origin !== undefined && origin !== null && !(isRecord(origin) && origin.kind === 'human')) return null;
  const blocks = contentBlocks(row);
  if (blocks.some((block) => block.type === 'tool_result')) return null;
  const words = textOf(blocks);
  if (words.trim() === '' || isHarnessText(words)) return null;
  return words;
}

interface Prompt {
  text: string;
  at: number;
  version: string | null;   // the Claude Code that wrote the row (its `version` field), null when the row has none
}

interface Spawn {
  toolUseId: string;
  type: string;
  description: string;
  prompt: string | null;
  model: string | null;
  at: number;
  version: string | null;   // as for a prompt
}

/** One entry per Agent tool_use block of an assistant row. */
function spawnsIn(row: Row): Spawn[] {
  const at = rowTime(row);
  const version = textOrNull(row.version);
  const spawns: Spawn[] = [];
  for (const block of contentBlocks(row)) {
    const tool = toolUseOf(block);
    if (tool === null || tool.name !== 'Agent') continue;
    const { input } = tool;
    spawns.push({
      toolUseId: tool.id,
      type: textOrNull(input.subagent_type) ?? 'general-purpose',
      description: textOrNull(input.description) ?? '',
      prompt: typeof input.prompt === 'string' ? input.prompt : null,
      model: textOrNull(input.model),
      at,
      version,
    });
  }
  return spawns;
}

/**
 * The prompts and Agent spawns in a batch of rows, for the activity ledger. Call it on the rows `readNew()` returned,
 * so each row is reported once.
 */
export function extractNewEvents(rows: object[]): { prompts: Prompt[]; spawns: Spawn[] } {
  const prompts: Prompt[] = [];
  const spawns: Spawn[] = [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    if (row.type === 'user') {
      const text = humanPromptText(row);
      if (text !== null) prompts.push({ text, at: rowTime(row), version: textOrNull(row.version) });
    } else if (row.type === 'assistant') {
      spawns.push(...spawnsIn(row));
    }
  }
  return { prompts, spawns };
}

// Facts: folding batches of rows into TranscriptFacts.

function emptyFacts(): TranscriptFacts {
  return {
    title: null,
    titleSource: null,
    model: null,
    effort: null,
    contextTokens: 0,
    lastUserPrompt: null,
    lastAt: 0,
    activity: '',
    pendingQuestion: null,
    subagents: [],
    skippedRows: 0,
    assistantRows: 0,
    closingText: null,
    interruptedAt: 0,
    recentResults: [],
    lastApiError: null,
    turn: null,
    turnState: null,
  };
}

/** The last custom title wins over any ai title, whichever row came last; blank values never replace a title. */
function applyTitle(facts: TranscriptFacts, row: Row): void {
  if (row.type === 'custom-title') {
    const title = textOrNull(row.customTitle);
    if (title !== null) {
      facts.title = title;
      facts.titleSource = 'custom';
    }
    return;
  }
  const title = textOrNull(row.aiTitle);
  if (title !== null && facts.titleSource !== 'custom') {
    facts.title = title;
    facts.titleSource = 'ai';
  }
}

/** Input + cache-creation + cache-read tokens of a usage object: what the request carried, i.e. the context size. */
function inputTokens(usage: Row): number {
  return countOrZero(usage.input_tokens) + countOrZero(usage.cache_creation_input_tokens) + countOrZero(usage.cache_read_input_tokens);
}

/**
 * Some CLI versions write zeros in the top-level token fields of `usage` and keep the real numbers in `usage.iterations`.
 * Then the last iteration's input is the best proxy for the context size (not a sum over the iterations).
 */
function contextTokensOf(usage: Row): number {
  const direct = inputTokens(usage);
  if (direct > 0) return direct;
  const last: unknown = Array.isArray(usage.iterations) ? usage.iterations.at(-1) : undefined;
  return isRecord(last) ? inputTokens(last) : 0;
}

/**
 * Model, effort and context size come from the last assistant row that is a real model response. A row that is one counts in
 * `assistantRows` whether or not it names its model, so that a format that stops naming it is noticed.
 */
function noteModelAndUsage(facts: TranscriptFacts, row: Row): void {
  if (row.isApiErrorMessage === true) return;
  const { message } = row;
  const model = isRecord(message) ? textOrNull(message.model) : null;
  if (model === '<synthetic>') return;
  facts.assistantRows += 1;
  if (!isRecord(message) || model === null) return;
  facts.model = model;
  facts.effort = textOrNull(row.effort) ?? textOrNull(row.perTurnEffort);   // top-level fields, never inside `message`
  facts.contextTokens = contextTokensOf(isRecord(message.usage) ? message.usage : {});
}

function addSubagent(facts: TranscriptFacts, spawn: Spawn): void {
  if (facts.subagents.some((subagent) => subagent.toolUseId === spawn.toolUseId)) return;
  facts.subagents.push({
    toolUseId: spawn.toolUseId,
    agentId: null,
    type: spawn.type,
    description: spawn.description,
    model: spawn.model,
    effort: null,   // effort and tokens come from the subagent's own transcript, which the session store tails
    tokens: null,
    status: 'running',
    activity: null,
    startedAt: spawn.at,
    finishedAt: null,
    transcriptPath: null,
    transcriptBytes: null,   // the store reads the subagent's own transcript, and says how far
  });
}

/** Remembers the row when Claude Code wrote it as an error message. */
function noteApiError(facts: TranscriptFacts, row: Row, byText: boolean): void {
  const words = oneLine(textOf(contentBlocks(row)));
  if (words === '' || (row.isApiErrorMessage !== true && !(byText && words.startsWith('API Error')))) return;
  facts.lastApiError = { at: rowTime(row), text: clip(words, 500) };
}

function applyAssistant(facts: TranscriptFacts, row: Row): void {
  noteApiError(facts, row, true);
  noteModelAndUsage(facts, row);
  for (const spawn of spawnsIn(row)) addSubagent(facts, spawn);
  const last = lastBlockOf(contentBlocks(row));
  if (last === null) return;   // a row with only thinking leaves the activity line as it was
  facts.activity = last.activity;
  facts.pendingQuestion = last.question;
  // An error of the API is text that ends no turn of the model's; a row of a subagent is not the session's conversation.
  if (row.isSidechain === true) return;
  facts.closingText = last.text === null || row.isApiErrorMessage === true ? null : { ...finalParagraph(last.text), text: wholeText(last.text), at: rowTime(row) };
}

/** A tool_result for an Agent call finishes it, whatever the result says: later hook events refine the status. */
function finishSubagent(subagent: SubagentSummary, row: Row, at: number): SubagentSummary {
  const toolUseResult = isRecord(row.toolUseResult) ? row.toolUseResult : {};
  return {
    ...subagent,
    agentId: textOrNull(toolUseResult.agentId),
    model: textOrNull(toolUseResult.resolvedModel) ?? subagent.model,
    status: 'done',
    finishedAt: at > 0 ? at : null,
  };
}

/** The question is no longer open: nothing waits for it, and its line reads as one that was asked. */
function closeQuestion(facts: TranscriptFacts): void {
  if (facts.pendingQuestion === null) return;
  facts.activity = answeredLine(facts.pendingQuestion.header);
  facts.pendingQuestion = null;
}

function settleResult(facts: TranscriptFacts, toolUseId: string, row: Row): void {
  if (facts.pendingQuestion?.toolUseId === toolUseId) closeQuestion(facts);
  const index = facts.subagents.findIndex((subagent) => subagent.toolUseId === toolUseId && subagent.status === 'running');
  if (index >= 0) facts.subagents[index] = finishSubagent(facts.subagents[index], row, rowTime(row));
}

// How many results `recentResults` keeps. A permission request waits for the one result that answers it, which comes after the rows of the
// calls that were made beside it and no later than a few more.
const RECENT_RESULTS = 64;

function noteResult(facts: TranscriptFacts, toolUseId: string, at: number, outcome: ResultOutcome): void {
  facts.recentResults.push({ toolUseId, at, outcome });   // `reduceFacts` made this copy of the list
  if (facts.recentResults.length > RECENT_RESULTS) facts.recentResults.shift();
}

function applyUser(facts: TranscriptFacts, row: Row): void {
  noteApiError(facts, row, false);
  const at = rowTime(row);
  const ofSession = row.isSidechain !== true;   // a subagent's rows are the subagent's: what the session was told is in its own transcript
  let result = false;
  for (const block of contentBlocks(row)) {
    if (block.type !== 'tool_result') continue;
    result = true;
    if (typeof block.tool_use_id !== 'string') continue;
    settleResult(facts, block.tool_use_id, row);
    if (ofSession && block.tool_use_id !== '') noteResult(facts, block.tool_use_id, at, outcomeOf(block, row));
  }
  const prompt = humanPromptText(row);
  if (prompt !== null) facts.lastUserPrompt = clip(prompt, 500);
  if (!ofSession) return;
  const interrupt = isInterruptMarker(row);
  // What puts an end to the text that asks is an answer to it: the result of a tool call, a prompt of the person, the interrupt of the turn. A row the
  // harness wrote (a notification, the caveat and the echo of a local command, a shell command typed with `!`, a message of another session) is none.
  if (result || prompt !== null || interrupt) facts.closingText = null;
  if (!interrupt) return;
  facts.interruptedAt = Math.max(facts.interruptedAt, at);
  // Esc on the dialog of a question is the marker, and may be all the transcript says of it: no result row has to follow.
  closeQuestion(facts);
}

/**
 * Folds a batch of new rows into the facts. A pure function of its arguments: pass the facts the previous call returned
 * (null for the first batch), or a copy of them, since everything carried between batches is in the facts. A result row
 * that arrives in a later batch still finishes an earlier Agent call or answers an earlier question. `prev` and `rows`
 * are not modified.
 */
export function reduceFacts(prev: TranscriptFacts | null, rows: object[]): TranscriptFacts {
  const facts: TranscriptFacts = prev === null ? emptyFacts() : { ...prev, subagents: [...prev.subagents], recentResults: [...prev.recentResults] };
  for (const row of rows) {
    if (!isRecord(row) || typeof row.type !== 'string') {
      facts.skippedRows += 1;
      continue;
    }
    facts.lastAt = Math.max(facts.lastAt, rowTime(row));
    switch (row.type) {
      case 'ai-title':
      case 'custom-title':
        applyTitle(facts, row);
        break;
      case 'assistant':
        applyAssistant(facts, row);
        break;
      case 'user':
        applyUser(facts, row);
        break;
      default:
        break;   // attachment, last-prompt, permission-mode, system and every row type not known yet
    }
  }
  facts.turnState = foldTurn(prev?.turnState ?? null, rows);
  facts.turn = facts.turnState.facts === null ? null : { ...facts.turnState.facts, lastMessage: facts.closingText?.paragraph ?? null, lastText: facts.closingText?.text ?? null };
  return facts;
}
