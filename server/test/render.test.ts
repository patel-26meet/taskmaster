import { mkdirSync, readFileSync, readSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TranscriptRow } from '@taskmaster/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PAGE_LINES, readTranscriptPage, renderRow } from '../src/render';
import { useTempDirs } from './helpers/temp';

// The paging test below counts the bytes the page reader asks the file system for. readSync is wrapped, not replaced, so every
// other test in this file reads real files.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readSync: vi.fn(actual.readSync) };
});

type Row = Record<string, unknown>;

const T = Date.UTC(2026, 9, 22, 9, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const CAP = 20 * 1024;   // a tool input and a tool result are cut to this many characters

const fixturePath = fileURLToPath(new URL('./fixtures/transcript-small.jsonl', import.meta.url));


const tempDir = useTempDirs('taskmaster-render-');

afterEach(() => {
  vi.mocked(readSync).mockClear();
});

// Row builders: only the fields the renderer reads are set, the rest of a real row is noise to it.
function user(content: unknown, over: Row = {}): Row {
  return { type: 'user', uuid: 'u-1', timestamp: iso(T), isSidechain: false, message: { role: 'user', content }, ...over };
}

function assistant(content: unknown, over: Row = {}): Row {
  return { type: 'assistant', uuid: 'a-1', timestamp: iso(T + 1000), isSidechain: false, message: { role: 'assistant', content }, ...over };
}

function system(over: Row = {}): Row {
  return { type: 'system', subtype: 'informational', uuid: 's-1', timestamp: iso(T + 2000), isSidechain: false, content: 'Agent researcher is running in the background', ...over };
}

const text = (words: string): Row => ({ type: 'text', text: words });
const toolUse = (id: string, name: string, input: unknown): Row => ({ type: 'tool_use', id, name, input });
const toolResult = (id: string, content: unknown, over: Row = {}): Row => ({ type: 'tool_result', tool_use_id: id, content, ...over });

const render = (row: unknown, sidechain = false): TranscriptRow[] => renderRow(row as object, { sidechain });

// ---------------------------------------------------------------------------------------------------------------------
// renderRow: one transcript line becomes zero or more rows
// ---------------------------------------------------------------------------------------------------------------------

describe('renderRow: user lines', () => {
  it('turns a typed prompt into a user row with the line time and uuid', () => {
    expect(render(user('Why do hydrate tasks keep failing?'))).toEqual([
      { at: T, role: 'user', text: 'Why do hydrate tasks keep failing?', uuid: 'u-1' },
    ]);
  });

  it('joins the text blocks of a prompt and leaves its images out', () => {
    const row = user([text('looks horrible'), { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, text('do better')]);

    expect(render(row)).toEqual([{ at: T, role: 'user', text: 'looks horrible\ndo better', uuid: 'u-1' }]);
  });

  it('makes an isMeta line a meta row, whatever it carries', () => {
    expect(render(user('Base directory for this skill: /x', { isMeta: true }))).toEqual([
      { at: T, role: 'meta', text: 'Base directory for this skill: /x', uuid: 'u-1' },
    ]);
    // only the boolean counts
    expect(render(user('x', { isMeta: 'true' }))[0].role).toBe('user');
    expect(render(user('x', { isMeta: false }))[0].role).toBe('user');
  });

  it('drops a line with no text: an empty or blank prompt, an image alone, content that is not a list or a string', () => {
    for (const content of ['', '   \n\t', [], [{ type: 'image', source: {} }], [text('  ')], 42, null, { type: 'text', text: 'not in a list' }]) {
      expect(render(user(content)), JSON.stringify(content)).toEqual([]);
    }
    expect(render({ type: 'user', uuid: 'u-1' })).toEqual([]);
    expect(render({ type: 'user', message: 'not an object' })).toEqual([]);
  });

  it('turns each tool_result block into a tool row: the summary is the first 120 characters, the text the whole result', () => {
    const row = user([toolResult('toolu_a', 'hydrate.ts\nretry.ts\nstatus.ts', { is_error: false }), toolResult('toolu_b', 'r'.repeat(500))]);

    expect(render(row)).toEqual([
      {
        at: T,
        role: 'tool',
        text: 'hydrate.ts\nretry.ts\nstatus.ts',
        result: { forToolUseId: 'toolu_a', summary: 'hydrate.ts\nretry.ts\nstatus.ts', isError: false },
        uuid: 'u-1',
      },
      { at: T, role: 'tool', text: 'r'.repeat(500), result: { forToolUseId: 'toolu_b', summary: `${'r'.repeat(119)}…`, isError: false }, uuid: 'u-1' },
    ]);
  });

  it('reads the text of a result that is a list of blocks: the text blocks joined, anything else left out', () => {
    const row = user([
      toolResult('toolu_a', [text('Async agent launched successfully.'), { type: 'image', source: {} }, text('It will report back.')]),
      toolResult('toolu_b', [{ type: 'image', source: {} }]),
      toolResult('toolu_c', null),
      toolResult('toolu_d', { not: 'text' }),
    ]);

    const rows = render(row);

    expect(rows.map((r) => r.text)).toEqual(['Async agent launched successfully.\nIt will report back.', '', '', '']);
    expect(rows.map((r) => r.result?.summary)).toEqual(['Async agent launched successfully.\nIt will report back.', '', '', '']);
  });

  it('marks a result as an error only when is_error is the boolean true', () => {
    const rows = render(
      user([
        toolResult('t1', 'x', { is_error: true }),
        toolResult('t2', 'x', { is_error: false }),
        toolResult('t3', 'x'),
        toolResult('t4', 'x', { is_error: 'true' }),
        toolResult('t5', 'x', { is_error: 1 }),
      ]),
    );

    expect(rows.map((r) => r.result?.isError)).toEqual([true, false, false, false, false]);
  });

  it('cuts a result to 20 KB (the text) and 120 characters (the summary), each ending with "…", and keeps a result at the limit whole', () => {
    const long = 'x'.repeat(CAP + 500);
    const exact = 'y'.repeat(CAP);

    const [cut] = render(user([toolResult('t1', long)]));
    const [whole] = render(user([toolResult('t2', exact)]));

    expect(cut.text).toBe(`${long.slice(0, CAP - 1)}…`);
    expect(cut.text).toHaveLength(CAP);
    expect(cut.result?.summary).toBe(`${'x'.repeat(119)}…`);
    expect(whole.text).toBe(exact);
  });

  it('never cuts a surrogate pair in half, in the text or in the summary', () => {
    // the emoji is two code units, the last two before the "…": it goes whole
    const atTextCap = `${'a'.repeat(CAP - 2)}😀tail`;
    const atSummaryCap = `${'b'.repeat(118)}😀tail`;

    const [bigText] = render(user([toolResult('t1', atTextCap)]));
    const [bigSummary] = render(user([toolResult('t2', atSummaryCap)]));

    expect(bigText.text).toBe(`${'a'.repeat(CAP - 2)}…`);
    expect(bigSummary.result?.summary).toBe(`${'b'.repeat(118)}…`);
    expect(bigSummary.text).toBe(atSummaryCap);
  });

  it('keeps the order of a line that has results and text: each result where it is, the text around them as its own row', () => {
    const row = user([toolResult('t1', 'denied', { is_error: true }), text('[Request interrupted by user for tool use]')]);

    expect(render(row)).toEqual([
      { at: T, role: 'tool', text: 'denied', result: { forToolUseId: 't1', summary: 'denied', isError: true }, uuid: 'u-1' },
      { at: T, role: 'meta', text: '[Request interrupted by user for tool use]', uuid: 'u-1' },   // the harness wrote the marker
    ]);
    expect(render(user([text('before'), toolResult('t1', 'r')])).map((r) => r.role)).toEqual(['user', 'tool']);
  });

  it('gives a result with no tool_use_id an empty one rather than dropping it', () => {
    const [row] = render(user([{ type: 'tool_result', content: 'orphan' }]));

    expect(row.result).toEqual({ forToolUseId: '', summary: 'orphan', isError: false });
  });
});

// Ruling R30: what the harness wrote into a user line (a summary of the conversation, a notification that a background task is done, an
// echo of a slash command, the interrupt marker) is not something the human said, and it is a `meta` row, by the same rules the prompt
// counter applies (sources/transcript.ts): a flag of the line, the origin of the line, or how the text begins.
describe('renderRow: user lines that the harness wrote (ruling R30)', () => {
  const roles = (row: Row): string[] => render(row).map((r) => r.role);
  const TASK_NOTIFICATION =
    '<task-notification>\n<task-id>a2d142d324880f78f</task-id>\n<tool-use-id>toolu_01Qf2LpEb6KwTz8NvMc4GhSa</tool-use-id>\n<status>completed</status>\n</task-notification>';
  const SYSTEM_NOTIFICATION = '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event, NOT a message from the user.';

  it('makes the summary that opens a compacted session a meta row', () => {
    const summary = 'This session is being continued from a previous conversation that ran out of context. '.repeat(20);

    expect(render(user(summary, { isCompactSummary: true, isVisibleInTranscriptOnly: true }))).toEqual([{ at: T, role: 'meta', text: summary, uuid: 'u-1' }]);
    expect(roles(user('x', { isCompactSummary: 'true' }))).toEqual(['user']);   // only the boolean counts, as with isMeta
    expect(roles(user('x', { isCompactSummary: false }))).toEqual(['user']);
  });

  it.each(['task-notification', 'peer', 'auto-continuation', 'sdk', 'a-kind-a-later-version-adds'])('makes a line whose origin.kind is %s a meta row', (kind) => {
    expect(render(user('words from somewhere else', { origin: { kind } }))).toEqual([{ at: T, role: 'meta', text: 'words from somewhere else', uuid: 'u-1' }]);
  });

  it('makes a task notification a meta row, in both of its forms, with its origin and with the origin missing', () => {
    expect(roles(user(TASK_NOTIFICATION, { origin: { kind: 'task-notification', producer: 'session-task' }, promptSource: 'system' }))).toEqual(['meta']);
    expect(roles(user(TASK_NOTIFICATION))).toEqual(['meta']);
    expect(roles(user(SYSTEM_NOTIFICATION))).toEqual(['meta']);
    expect(roles(user(SYSTEM_NOTIFICATION, { origin: { kind: 'task-notification' }, isMeta: true }))).toEqual(['meta']);
    expect(roles(user([text(`\n  ${TASK_NOTIFICATION}`)]))).toEqual(['meta']);   // leading whitespace does not hide it
  });

  it('keeps a line a user row when the human typed it: origin.kind human, or no origin at all', () => {
    expect(render(user('fix the retry', { origin: { kind: 'human' }, promptSource: 'typed' }))).toEqual([{ at: T, role: 'user', text: 'fix the retry', uuid: 'u-1' }]);
    expect(render(user('fix the retry'))).toEqual([{ at: T, role: 'user', text: 'fix the retry', uuid: 'u-1' }]);
    expect(roles(user('fix the retry', { origin: null }))).toEqual(['user']);
    expect(roles(user('<pasted_content id="a724">\nBuild it\n</pasted_content>', { origin: { kind: 'human' } }))).toEqual(['user']);
    expect(roles(user('[Image #1]\n\nwhy do we get this issue?', { origin: { kind: 'human' } }))).toEqual(['user']);
  });

  it('reads an origin the way the prompt counter does: one that is not an object with the kind human is not a human', () => {
    for (const origin of [{}, { kind: 5 }, { kind: 'Human' }, 'human', 7, []]) expect(roles(user('words', { origin })), JSON.stringify(origin)).toEqual(['meta']);
  });

  it.each([
    ['<command-name>/clear</command-name>\n<command-message>clear</command-message>'],
    ['<command-message>typesafe:typesafe-ai</command-message>\n<command-name>/typesafe:typesafe-ai</command-name>'],
    ['<local-command-stdout>Set model to Fable 5.1</local-command-stdout>'],
    ['<local-command-caveat>The command below was run directly in Claude Code</local-command-caveat>'],
    ['<bash-input>git status</bash-input>'],
    ['<bash-stdout>nothing to commit</bash-stdout><bash-stderr></bash-stderr>'],
    ['[Request interrupted by user]'],
    ['[Request interrupted by user for tool use]'],
    ['<agent-message from="ab588ba00187d6359">\n[Subagent hand-back] The report follows:\n  Status: DONE\n</agent-message>'],
  ])('makes a line that begins %j a meta row, whoever the origin says wrote it', (words) => {
    expect(roles(user(words))).toEqual(['meta']);
    expect(roles(user(words, { origin: { kind: 'human' } }))).toEqual(['meta']);
  });

  it('does not take a human prompt for a harness line because it mentions one', () => {
    for (const words of ['why does <task-notification> show up in the log?', 'what is a [SYSTEM NOTIFICATION] ?', 'run <bash-input> for me', 'after [Request interrupted] it hung']) {
      expect(roles(user(words, { origin: { kind: 'human' } })), words).toEqual(['user']);
    }
  });

  it('applies the flags to the whole line and the prefixes to each group of text: the human keeps the words typed in the same line', () => {
    const typed = 'actually, do it this way';
    const row = user([text(typed), toolResult('t1', 'denied', { is_error: true }), text('[Request interrupted by user for tool use]'), toolResult('t2', 'ok'), text(typed)]);

    expect(render(row).map((r) => [r.role, r.role === 'tool' ? (r.result?.forToolUseId ?? '') : r.text])).toEqual([
      ['user', typed],
      ['tool', 't1'],
      ['meta', '[Request interrupted by user for tool use]'],
      ['tool', 't2'],
      ['user', typed],
    ]);
    // a flag makes every group of the line meta
    expect(roles(user([text(typed), toolResult('t1', 'x'), text(typed)], { isMeta: true }))).toEqual(['meta', 'tool', 'meta']);
    expect(roles(user([text(typed), toolResult('t1', 'x'), text(typed)], { origin: { kind: 'peer' } }))).toEqual(['meta', 'tool', 'meta']);
  });

  it('leaves tool rows alone: a result is a tool row whatever wrote the line', () => {
    for (const extra of [{}, { isMeta: true }, { isCompactSummary: true }, { origin: { kind: 'peer' } }]) {
      expect(roles(user([toolResult('t1', 'r')], extra))).toEqual(['tool']);
    }
  });
});

describe('renderRow: assistant lines', () => {
  it('turns a text block into an assistant row', () => {
    expect(render(assistant([text("I'll start by listing the orchestrator sources.")]))).toEqual([
      { at: T + 1000, role: 'assistant', text: "I'll start by listing the orchestrator sources.", uuid: 'a-1' },
    ]);
  });

  it('gives one row per block, in order, and drops thinking, blank text and block types it does not know', () => {
    const row = assistant([
      { type: 'thinking', thinking: 'let me think', signature: 'sig' },
      text('First.'),
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'redacted_thinking', data: 'xx' },
      toolUse('toolu_1', 'Read', { file_path: '/a/b.ts' }),
      text('   '),
      { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} },
      { type: 'image', source: {} },
      toolUse('toolu_2', 'Bash', { command: 'ls', description: 'List files' }),
      text('Last.'),
    ]);

    const rows = render(row);

    expect(rows.map((r) => [r.role, r.tool?.name ?? r.text])).toEqual([
      ['assistant', 'First.'],
      ['tool', 'Read'],
      ['tool', 'Bash'],
      ['assistant', 'Last.'],
    ]);
    expect(new Set(rows.map((r) => r.uuid))).toEqual(new Set(['a-1']));
  });

  it('turns a tool_use block into a tool row: name, summary, id, and the input as pretty JSON', () => {
    const input = { command: 'ls src/orchestrator', description: 'List orchestrator sources' };

    expect(render(assistant([toolUse('toolu_01Bk', 'Bash', input)]))).toEqual([
      {
        at: T + 1000,
        role: 'tool',
        text: JSON.stringify(input, null, 2),
        tool: { name: 'Bash', summary: 'List orchestrator sources', id: 'toolu_01Bk' },
        uuid: 'a-1',
      },
    ]);
  });

  it.each([
    ['Bash', { command: 'cd /repo &&\n  npm test' }, 'cd /repo && npm test'],
    ['Bash', { command: 'x'.repeat(100) }, `${'x'.repeat(59)}…`],
    ['Agent', { description: 'Survey hydrate retry behaviour', prompt: 'long' }, 'Survey hydrate retry behaviour'],
    ['Read', { file_path: '/a/b.ts' }, '/a/b.ts'],
    ['Edit', { file_path: '/a/c.ts', old_string: 'a', new_string: 'b' }, '/a/c.ts'],
    ['Write', { file_path: '/a/d.ts', content: 'x' }, '/a/d.ts'],
    ['MultiEdit', { file_path: '/a/e.ts', edits: [] }, '/a/e.ts'],
    ['NotebookEdit', { notebook_path: '/a/f.ipynb' }, '/a/f.ipynb'],
    ['AskUserQuestion', { questions: [{ header: 'Orch fix', question: 'What should I build?' }] }, 'Orch fix'],
    ['Grep', { pattern: 'x', path: '/a' }, ''],
    ['mcp__claude-in-chrome__computer', { action: 'screenshot' }, ''],
  ])('summarises %s %j as %j, by the same rule as the activity line', (name, input, summary) => {
    const [row] = render(assistant([toolUse('toolu_1', name, input)]));

    expect(row.tool).toEqual({ name, summary, id: 'toolu_1' });
  });

  it('shows an input that did not parse as it came, and an input that is not an object as {}', () => {
    const [unparsed] = render(assistant([toolUse('t1', 'Bash', { __unparsedToolInput: '{"comm' })]));
    const [absent] = render(assistant([{ type: 'tool_use', id: 't2', name: 'Bash' }]));
    const [plain] = render(assistant([toolUse('t3', 'Bash', 'ls')]));

    expect(unparsed.text).toBe('{\n  "__unparsedToolInput": "{\\"comm"\n}');
    expect(absent.text).toBe('{}');
    expect(plain.text).toBe('{}');
  });

  it('cuts the input of a tool call to 20 KB', () => {
    const input = { file_path: '/a/big.txt', content: 'z'.repeat(50_000) };
    const pretty = JSON.stringify(input, null, 2);

    const [row] = render(assistant([toolUse('t1', 'Write', input)]));

    expect(row.text).toBe(`${pretty.slice(0, CAP - 1)}…`);
    expect(row.text).toHaveLength(CAP);
    expect(row.tool?.summary).toBe('/a/big.txt');
  });

  it('skips a tool_use block with no id or no name, and keeps the other blocks of the line', () => {
    const rows = render(assistant([{ type: 'tool_use', name: 'Bash', input: {} }, { type: 'tool_use', id: 't1', input: {} }, { type: 'tool_use', id: '', name: 'Bash' }, text('kept')]));

    expect(rows.map((r) => r.text)).toEqual(['kept']);
  });

  it('reads message.content that is a plain string as one text block', () => {
    expect(render(assistant('plain words'))).toEqual([{ at: T + 1000, role: 'assistant', text: 'plain words', uuid: 'a-1' }]);
  });

  it('does not cut an assistant text or a prompt: only tool input and tool results have a cap', () => {
    const long = 'w'.repeat(CAP * 3);

    expect(render(assistant([text(long)]))[0].text).toBe(long);
    expect(render(user(long))[0].text).toBe(long);
  });
});

describe('renderRow: system lines', () => {
  it('turns the content of a system line into a meta row', () => {
    expect(render(system())).toEqual([{ at: T + 2000, role: 'meta', text: 'Agent researcher is running in the background', uuid: 's-1' }]);
  });

  it('writes "Context compacted" for a compact_boundary, whatever its content says', () => {
    expect(render(system({ subtype: 'compact_boundary', content: 'Conversation compacted' }))[0].text).toBe('Context compacted');
    expect(render(system({ subtype: 'compact_boundary', content: undefined }))[0].text).toBe('Context compacted');
  });

  it('falls back to the message when there is no content', () => {
    expect(render(system({ content: undefined, message: 'from the message' }))[0].text).toBe('from the message');
    expect(render(system({ content: undefined, message: { content: [text('from message blocks')] } }))[0].text).toBe('from message blocks');
  });

  it('drops a system line that has no text (turn_duration, stop_hook_summary, agents_killed)', () => {
    expect(render(system({ subtype: 'turn_duration', content: undefined, durationMs: 120_159, messageCount: 114 }))).toEqual([]);
    expect(render(system({ subtype: 'stop_hook_summary', content: undefined, hookCount: 2 }))).toEqual([]);
    expect(render(system({ content: '   ' }))).toEqual([]);
    expect(render(system({ content: 42 }))).toEqual([]);
  });
});

describe('renderRow: everything else', () => {
  it('drops every other row type', () => {
    const others = [
      'attachment',
      'artifact-comment-monitor',
      'artifact-autoreact-ledger',
      'ai-title',
      'custom-title',
      'agent-name',
      'last-prompt',
      'permission-mode',
      'mode',
      'atis-latch',
      'bridge-session',
      'api-request',
      'api-request-blob',
      'api-request-shape',
      'file-history-snapshot',
      'file-history-delta',
      'queue-operation',
      'cost-state',
      'frame-link',
      'pr-link',
      'fork-context-ref',
      'a-type-from-a-future-version',
    ];
    for (const type of others) {
      // each one carries a message and a content that would render if it were a user line
      expect(render({ type, uuid: 'x', timestamp: iso(T), content: 'text', message: { content: 'text' }, aiTitle: 'T', customTitle: 'T' }), type).toEqual([]);
    }
  });

  it('drops what is not a row: null, a string, a number, an array, an object with no type or a type that is not a string', () => {
    for (const value of [null, undefined, 'user', 7, [], [user('x')], {}, { type: 5, message: { content: 'x' } }, { message: { content: 'x' } }]) {
      expect(render(value), JSON.stringify(value)).toEqual([]);
    }
  });

  it('drops a line marked isSidechain from the main transcript and keeps it for the subagent transcript', () => {
    const lines = [user('prompt', { isSidechain: true }), assistant([text('reply')], { isSidechain: true }), system({ isSidechain: true })];

    for (const line of lines) {
      expect(render(line)).toEqual([]);
      expect(render(line, true)).toHaveLength(1);
    }
    expect(render(user('main', { isSidechain: false }))).toHaveLength(1);
    expect(render({ ...user('main'), isSidechain: undefined })).toHaveLength(1);
    expect(render(user('main', { isSidechain: 'true' }))).toHaveLength(1);   // only the boolean counts
  });

  it('takes 0 as the time of a row with no usable timestamp and null as the uuid of a row without one', () => {
    const bare = { type: 'user', message: { content: 'hello' } };

    expect(render(bare)).toEqual([{ at: 0, role: 'user', text: 'hello', uuid: null }]);
    expect(render({ ...bare, timestamp: 'yesterday', uuid: 7 })).toEqual([{ at: 0, role: 'user', text: 'hello', uuid: null }]);
    expect(render({ ...bare, timestamp: 1_761_130_000_000 })[0].at).toBe(0);   // a number is not an ISO date-time
  });

  it('never throws, whatever the row holds', () => {
    const nasty: unknown[] = [
      { type: 'user', message: { content: [null, 5, 'x', [], { type: 'tool_result' }, { type: 'text' }, { type: 'text', text: 7 }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 5, description: {} } }, null, [], { type: 'text', text: null }] } },
      { type: 'assistant', message: null },
      { type: 'system', content: { a: 1 }, message: { content: { b: 2 } } },
      Object.create(null),
    ];

    for (const row of nasty) expect(() => render(row), JSON.stringify(row)).not.toThrow();
  });
});

describe('renderRow: the fixture', () => {
  it('renders the Task 4 fixture as the eight rows a reader would see', () => {
    const lines = readFixtureLines().map((line) => JSON.parse(line) as object);

    const rows = lines.flatMap((line) => renderRow(line));

    expect(rows).toMatchObject([
      { role: 'user', text: 'Why do hydrate tasks keep failing? Look at the orchestrator and tell me what to build.', at: Date.parse('2026-09-24T08:03:41.120Z') },
      { role: 'assistant', text: "I'll start by listing the orchestrator sources." },
      { role: 'tool', tool: { name: 'Bash', summary: 'List orchestrator sources', id: 'toolu_01Bk4TnQw8LzRx2YpVd6MfCe' } },
      { role: 'tool', text: 'hydrate.ts\nretry.ts\nstatus.ts', result: { forToolUseId: 'toolu_01Bk4TnQw8LzRx2YpVd6MfCe', summary: 'hydrate.ts\nretry.ts\nstatus.ts', isError: false } },
      { role: 'tool', tool: { name: 'Agent', summary: 'Survey hydrate retry behaviour', id: 'toolu_01Hn7VcZq3XsWm9DaRt5JyUe' } },
      { role: 'tool', result: { forToolUseId: 'toolu_01Hn7VcZq3XsWm9DaRt5JyUe', summary: 'Async agent launched successfully. It will report back when it finishes.', isError: false } },
      { role: 'meta', text: 'Agent researcher is running in the background' },
      { role: 'tool', tool: { name: 'AskUserQuestion', summary: 'Orch fix', id: 'toolu_01Qf2LpEb6KwTz8NvMc4GhSa' } },
    ]);
    expect(rows).toHaveLength(8);
  });
});

/** The fixture's 12 complete lines: its 13th is cut off mid-row, the way a reader sees a live file. */
function readFixtureLines(): string[] {
  return readFileSync(fixturePath, 'utf8').split('\n').slice(0, 12);
}

// ---------------------------------------------------------------------------------------------------------------------
// readTranscriptPage: a page of lines read backwards from a byte offset
// ---------------------------------------------------------------------------------------------------------------------

interface Written {
  path: string;
  size: number;
  starts: number[];   // the byte offset at which each line begins
}

/** Writes the lines (objects are JSON, strings go in as they are) one per line and says where each begins. */
function writeLines(lines: unknown[], options: { name?: string; finalNewline?: boolean } = {}): Written {
  const path = join(tempDir(), options.name ?? 'session.jsonl');
  const starts: number[] = [];
  let content = '';
  let offset = 0;
  for (const line of lines) {
    const raw = typeof line === 'string' ? line : JSON.stringify(line);
    starts.push(offset);
    content += `${raw}\n`;
    offset += Buffer.byteLength(raw) + 1;
  }
  if (options.finalNewline === false) content = content.slice(0, -1);
  writeFileSync(path, content);
  return { path, size: Buffer.byteLength(content), starts };
}

const prompt = (n: number, extra = ''): Row => user(`line ${String(n).padStart(4, '0')}${extra}`, { uuid: `u-${String(n)}` });
const numbered = (from: number, to: number): Row[] => Array.from({ length: to - from + 1 }, (_, i) => prompt(from + i));
const texts = (rows: TranscriptRow[]): string[] => rows.map((row) => row.text);
const labels = (from: number, to: number): string[] => numbered(from, to).map((row) => (row.message as { content: string }).content);

describe('readTranscriptPage', () => {
  it('reads the last 200 lines of a longer file and says where the earliest of them begins', () => {
    const file = writeLines(numbered(1, 450));

    const page = readTranscriptPage(file.path);

    expect(MAX_PAGE_LINES).toBe(200);
    expect(page.rows).toHaveLength(200);
    expect(texts(page.rows)).toEqual(labels(251, 450));
    expect(page.nextBefore).toBe(file.starts[250]);
  });

  it('pages back with nextBefore until the start of the file, where it is null, and the pages add up to the file in order', () => {
    const file = writeLines(numbered(1, 450));

    const first = readTranscriptPage(file.path);
    const second = readTranscriptPage(file.path, { before: first.nextBefore ?? -1 });
    const third = readTranscriptPage(file.path, { before: second.nextBefore ?? -1 });

    expect(texts(second.rows)).toEqual(labels(51, 250));
    expect(second.nextBefore).toBe(file.starts[50]);
    expect(texts(third.rows)).toEqual(labels(1, 50));
    expect(third.nextBefore).toBeNull();
    expect([...third.rows, ...second.rows, ...first.rows]).toHaveLength(450);
  });

  it('gives the whole file and no cursor when it has fewer lines than the limit', () => {
    const file = writeLines(numbered(1, 7));

    expect(readTranscriptPage(file.path)).toEqual({ rows: expect.any(Array), nextBefore: null });
    expect(texts(readTranscriptPage(file.path).rows)).toEqual(labels(1, 7));
  });

  it('takes the limit it is given, and the cursor follows the earliest line it returned', () => {
    const file = writeLines(numbered(1, 30));

    const page = readTranscriptPage(file.path, { limit: 3 });

    expect(texts(page.rows)).toEqual(labels(28, 30));
    expect(page.nextBefore).toBe(file.starts[27]);
    expect(readTranscriptPage(file.path, { limit: 30 }).nextBefore).toBeNull();
    expect(readTranscriptPage(file.path, { limit: 29 }).nextBefore).toBe(file.starts[1]);
  });

  it('starts from `before`: only the complete lines that end at or before it count', () => {
    const file = writeLines(numbered(1, 10));

    const atLineStart = readTranscriptPage(file.path, { before: file.starts[5] });
    const insideLine = readTranscriptPage(file.path, { before: file.starts[5] + 7 });
    const justAfterLine = readTranscriptPage(file.path, { before: file.starts[6] });

    expect(texts(atLineStart.rows)).toEqual(labels(1, 5));
    expect(texts(insideLine.rows)).toEqual(labels(1, 5));   // the half of line 6 before the offset is not a line
    expect(texts(justAfterLine.rows)).toEqual(labels(1, 6));
  });

  it('treats a `before` past the end as the end, and 0 as the start of the file', () => {
    const file = writeLines(numbered(1, 4));

    expect(texts(readTranscriptPage(file.path, { before: file.size + 10_000 }).rows)).toEqual(labels(1, 4));
    expect(readTranscriptPage(file.path, { before: 0 })).toEqual({ rows: [], nextBefore: null });
  });

  it('leaves a half-written last line alone', () => {
    const half = `{"type":"user","uuid":"u-x","message":{"role":"user","content":"cut of`;
    const file = writeLines([...numbered(1, 3), half], { finalNewline: false });

    const page = readTranscriptPage(file.path);

    expect(texts(page.rows)).toEqual(labels(1, 3));
    expect(page.nextBefore).toBeNull();
  });

  it('takes a file whose last line has no newline as having one fewer line, and a file with nothing but a half line as empty', () => {
    const noNewline = writeLines(numbered(1, 3), { finalNewline: false });
    const onlyHalf = writeLines(['{"type":"user"'], { finalNewline: false });

    expect(texts(readTranscriptPage(noNewline.path).rows)).toEqual(labels(1, 2));
    expect(readTranscriptPage(onlyHalf.path)).toEqual({ rows: [], nextBefore: null });
  });

  it('skips blank lines without counting them', () => {
    const file = writeLines([prompt(1), '', '   ', prompt(2), '', prompt(3), ''], {});

    const page = readTranscriptPage(file.path, { limit: 2 });

    expect(texts(page.rows)).toEqual(labels(2, 3));
    expect(page.nextBefore).toBe(file.starts[3]);
    expect(texts(readTranscriptPage(file.path).rows)).toEqual(labels(1, 3));
  });

  it('counts a line that is not JSON, and a line that is JSON but not an object, as a line that gives no row', () => {
    const file = writeLines([prompt(1), 'not json at all', '[1,2,3]', '"a string"', prompt(2), '{"type":"user","message":', prompt(3)]);

    const last = readTranscriptPage(file.path, { limit: 3 });
    const all = readTranscriptPage(file.path);

    expect(texts(last.rows)).toEqual(labels(2, 3));   // the last three lines are prompt 2, a line that is cut off, and prompt 3
    expect(last.nextBefore).toBe(file.starts[4]);
    expect(texts(all.rows)).toEqual(labels(1, 3));
    expect(all.nextBefore).toBeNull();
  });

  it('reads CRLF line ends', () => {
    const path = join(tempDir(), 'crlf.jsonl');
    writeFileSync(path, `${JSON.stringify(prompt(1))}\r\n${JSON.stringify(prompt(2))}\r\n`);

    expect(texts(readTranscriptPage(path).rows)).toEqual(labels(1, 2));
  });

  it('renders a line into as many rows as it has blocks and none for the lines it drops, and still counts all of them as lines', () => {
    const lines: Row[] = [
      { type: 'attachment', uuid: 'x1', attachment: {} },
      assistant([text('one'), toolUse('t1', 'Read', { file_path: '/a' }), toolUse('t2', 'Read', { file_path: '/b' })]),
      { type: 'last-prompt', leafUuid: 'x' },
      user([toolResult('t1', 'a'), toolResult('t2', 'b')]),
    ];
    const file = writeLines(lines);

    const page = readTranscriptPage(file.path, { limit: 3 });

    expect(page.rows).toHaveLength(5);   // 3 + 0 + 2 rows from the last three lines (assistant, last-prompt, user)
    expect(page.nextBefore).toBe(file.starts[1]);
    expect(readTranscriptPage(file.path).rows).toHaveLength(5);
  });

  it('keeps lines marked isSidechain out of a page unless it is asked for them', () => {
    const file = writeLines([prompt(1), user('from a subagent', { isSidechain: true }), prompt(2)]);

    expect(texts(readTranscriptPage(file.path).rows)).toEqual(labels(1, 2));
    expect(texts(readTranscriptPage(file.path, { sidechain: true }).rows)).toEqual([...labels(1, 1), 'from a subagent', ...labels(2, 2)]);
  });

  it('reads every line when the limit is Infinity', () => {
    const file = writeLines(numbered(1, 1000));

    const page = readTranscriptPage(file.path, { limit: Infinity });

    expect(page.rows).toHaveLength(1000);
    expect(page.nextBefore).toBeNull();
  });

  it('gives an empty page when it is asked for fewer than one line', () => {
    const file = writeLines(numbered(1, 5));

    for (const limit of [0, -1, Number.NaN]) {
      vi.mocked(readSync).mockClear();

      expect(readTranscriptPage(file.path, { limit }), String(limit)).toEqual({ rows: [], nextBefore: null });
      expect(readSync, `${String(limit)}: nothing is read for a page of no lines`).not.toHaveBeenCalled();
    }
  });

  it('gives an empty page for a file that is missing, a directory, or empty', () => {
    const dir = tempDir();
    const empty = join(dir, 'empty.jsonl');
    writeFileSync(empty, '');
    const sub = join(dir, 'sub.jsonl');
    mkdirSync(sub);

    for (const path of [join(dir, 'nope.jsonl'), sub, empty]) {
      expect(readTranscriptPage(path), path).toEqual({ rows: [], nextBefore: null });
    }
  });

  it('puts together lines that are longer than a read, including a multi-byte character that a read cuts in half', () => {
    // 12 lines of about 120 KB: every 256 KB read ends inside a line, and the é and the emoji straddle some of the cuts.
    const lines = Array.from({ length: 12 }, (_, i) => user(`${String(i).padStart(2, '0')}|${'é😀'.repeat(20_000 + i * 7)}|end`, { uuid: `u-${String(i)}` }));
    const file = writeLines(lines);
    const want = lines.map((line) => (line.message as { content: string }).content);

    const last = readTranscriptPage(file.path, { limit: 5 });
    const middle = readTranscriptPage(file.path, { limit: 5, before: last.nextBefore ?? -1 });
    const first = readTranscriptPage(file.path, { limit: 5, before: middle.nextBefore ?? -1 });

    expect(file.size).toBeGreaterThan(1024 * 1024);
    expect(texts(last.rows)).toEqual(want.slice(7));
    expect(texts(middle.rows)).toEqual(want.slice(2, 7));
    expect(texts(first.rows)).toEqual(want.slice(0, 2));
    expect(first.nextBefore).toBeNull();
    expect(texts(readTranscriptPage(file.path).rows)).toEqual(want);
  });

  it('reads a single line of several MB', () => {
    const big = 'q'.repeat(3 * 1024 * 1024);
    const file = writeLines([prompt(1), user(big), prompt(3)]);

    const page = readTranscriptPage(file.path);

    expect(page.rows).toHaveLength(3);
    expect(page.rows[1].text).toBe(big);
  });

  it('does not read the whole file for a page: a 200-line page of an 8 MB file reads a few 256 KB chunks', () => {
    const lines = Array.from({ length: 4000 }, (_, i) => prompt(i, ` ${'p'.repeat(2000)}`));
    const file = writeLines(lines);
    vi.mocked(readSync).mockClear();

    const page = readTranscriptPage(file.path);

    const bytesRead = vi.mocked(readSync).mock.results.reduce((sum, result) => sum + (typeof result.value === 'number' ? result.value : 0), 0);
    expect(file.size).toBeGreaterThan(8 * 1024 * 1024);
    expect(page.rows).toHaveLength(200);
    expect(bytesRead).toBeGreaterThanOrEqual(200 * 2000);
    expect(bytesRead).toBeLessThanOrEqual(3 * 256 * 1024);
    expect(bytesRead).toBeLessThan(file.size / 10);
  });
});

// A page costs what it spans: the reader reads each byte of it once, looks at each byte once and copies each byte once, however long the
// lines are, and a line it returns holds on to no window of the file. (It used to put the whole window together again for every chunk
// it read and to return views of those windows: the work and the memory grew with the square of the number of chunks, over 1 GB for
// a whole 30 MB file, and the reading is synchronous, so the server stood still for as long.)
describe('readTranscriptPage: what reading costs', () => {
  /** The bytes that went through Buffer.concat while `run` ran: what the reader copies when it puts a window or a line together. */
  function copiedBy(run: () => void): number {
    const concat = vi.spyOn(Buffer, 'concat');
    try {
      run();
      return concat.mock.calls.reduce((sum, [list, total]) => sum + (total ?? list.reduce((bytes, piece) => bytes + piece.length, 0)), 0);
    } finally {
      concat.mockRestore();
    }
  }

  it('copies about as many bytes as a whole file of 8 MB holds, not that many times over, when it reads the whole file', () => {
    const file = writeLines(Array.from({ length: 4000 }, (_, i) => prompt(i, ` ${'p'.repeat(2000)}`)));
    let rows = 0;

    const copied = copiedBy(() => {
      rows = readTranscriptPage(file.path, { limit: Infinity }).rows.length;
    });

    expect(file.size).toBeGreaterThan(8 * 1024 * 1024);
    expect(rows).toBe(4000);
    expect(copied).toBeLessThan(2 * file.size);   // 131 MB with the window put together again for each of the 32 chunks
  });

  it('copies about as many bytes as a page spans, not that many times over, for 200 lines that span more than 8 MB of a file twice that size', () => {
    const file = writeLines(Array.from({ length: 400 }, (_, i) => prompt(i, ` ${'p'.repeat(44_000)}`)));
    const spanned = file.size - file.starts[200];
    let rows = 0;

    const copied = copiedBy(() => {
      rows = readTranscriptPage(file.path).rows.length;
    });

    expect(spanned).toBeGreaterThan(8 * 1024 * 1024);
    expect(rows).toBe(200);
    expect(copied).toBeLessThan(2 * spanned);
  });

  it('copies a single line of 6 MB about once, though it takes 24 reads to find where it starts', () => {
    const file = writeLines([prompt(1), user('g'.repeat(6 * 1024 * 1024)), prompt(3)]);
    let rows = 0;

    const copied = copiedBy(() => {
      rows = readTranscriptPage(file.path).rows.length;
    });

    expect(rows).toBe(3);
    expect(copied).toBeLessThan(2 * file.size);   // 72 MB when the pieces of the line were joined again after each read
  });

  it('reads the file once, in reads of the size it was given, whatever that is', () => {
    const file = writeLines(Array.from({ length: 300 }, (_, i) => prompt(i, ` ${'p'.repeat(500)}`)));
    const read = (chunkBytes: number | undefined): { bytes: number; reads: number } => {
      vi.mocked(readSync).mockClear();
      readTranscriptPage(file.path, { limit: Infinity, chunkBytes });
      return {
        bytes: vi.mocked(readSync).mock.results.reduce((sum, result) => sum + (typeof result.value === 'number' ? result.value : 0), 0),
        reads: vi.mocked(readSync).mock.calls.length,
      };
    };

    for (const chunkBytes of [1_000, 4_096, 65_536]) expect(read(chunkBytes), String(chunkBytes)).toEqual({ bytes: file.size, reads: Math.ceil(file.size / chunkBytes) });
    // 256 KB by default, and for a size that is not a whole number of bytes of at least 1
    for (const chunkBytes of [undefined, 256 * 1024, 0, -5, 2.5, Number.NaN]) {
      expect(read(chunkBytes), String(chunkBytes)).toEqual({ bytes: file.size, reads: Math.ceil(file.size / (256 * 1024)) });
    }
  });
});

// The reader against the plainest reading there is: the whole file, cut at `before`, split on newlines, the blank lines left out, the
// last `limit` of what is left. Files are made at random (the same ones on every run) and read with reads of 1 to 4096 bytes, so that
// the cuts between reads fall on every kind of place: inside a line, at its first byte, on its newline, in a multi-byte character, on
// a blank line, at the start and at the end of the file.
describe('readTranscriptPage: against a plain reading of the whole file', () => {
  function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  }

  interface Plain {
    texts: string[];
    nextBefore: number | null;
  }

  const BLANK = /^[ \t\r]*$/;

  /** What the page of this file should be, by the plainest way of finding it. */
  function plain(bytes: Buffer, before: number | undefined, limit: number): Plain {
    const end = before === undefined || Number.isNaN(before) ? bytes.length : Math.min(Math.max(Math.trunc(before), 0), bytes.length);
    const lines: { start: number; text: string }[] = [];
    let start = 0;
    for (let i = 0; i < end; i += 1) {
      if (bytes[i] !== 0x0a) continue;
      lines.push({ start, text: bytes.toString('utf8', start, i) });   // a line is complete when its newline is inside the range
      start = i + 1;
    }
    const chosen = lines.filter((line) => !BLANK.test(line.text)).slice(Number.isFinite(limit) ? -limit : 0);
    const texts = chosen.flatMap((line) => {
      try {
        const value: unknown = JSON.parse(line.text);
        return typeof value === 'object' && value !== null && !Array.isArray(value) ? renderRow(value).map((row) => row.text) : [];
      } catch {
        return [];
      }
    });
    const first = chosen[0]?.start ?? 0;
    return { texts, nextBefore: first > 0 ? first : null };
  }

  it('gives the same page for 600 random files, offsets, limits and sizes of a read', () => {
    const random = seeded(20_261_022);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const dir = tempDir();
    const path = join(dir, 'random.jsonl');
    let checked = 0;

    for (let round = 0; round < 600; round += 1) {
      const lines = Array.from({ length: Math.floor(random() * 30) }, (_, n) => {
        const kind = random();
        if (kind < 0.62) return JSON.stringify({ type: 'user', uuid: `u${String(n)}`, message: { role: 'user', content: `L${String(n)} ${pick(['', 'é', '😀', 'ab', '€€'])}${'x'.repeat(Math.floor(random() ** 3 * 300))}` } });
        if (kind < 0.75) return pick(['', ' ', '\t', '\r', '  \r']);
        return pick(['not json {', '{"type":"user"', '[1,2]', '"s"', '12', '{"type":"attachment"}']);
      });
      const finalNewline = random() < 0.8;
      const bytes = Buffer.from(lines.join('\n') + (finalNewline && lines.length > 0 ? '\n' : ''));
      writeFileSync(path, bytes);
      const before = pick([undefined, undefined, 0, bytes.length, bytes.length + 7, Math.floor(random() * (bytes.length + 3)), Math.floor(random() * (bytes.length + 3)), -4]);
      const limit = pick([1, 2, 3, 5, 8, 200, Number.POSITIVE_INFINITY]);
      const chunkBytes = pick([1, 2, 3, 5, 8, 13, 64, 256, 4096]);

      const page = readTranscriptPage(path, { before, limit, chunkBytes });
      const want = plain(bytes, before, limit);

      expect({ texts: page.rows.map((row) => row.text), nextBefore: page.nextBefore }, `round ${String(round)}: before ${String(before)}, limit ${String(limit)}, reads of ${String(chunkBytes)}, ${String(bytes.length)} bytes`).toEqual(want);
      checked += 1;
    }
    expect(checked).toBe(600);
  });
});
