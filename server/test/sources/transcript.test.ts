import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs';

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { TranscriptFacts } from '../../src/sources/transcript';
import {
  NOT_A_PROMPT,
  isHarnessText,
  TranscriptTailer,
  extractNewEvents,
  findTranscript,
  reduceFacts,
} from '../../src/sources/transcript';
import { useTempDirs } from '../helpers/temp';

type Row = Record<string, unknown>;

// Mirrors what Claude Code writes: ai-title, a human prompt, assistant text and tool_use rows, user rows carrying a
// tool_result and toolUseResult, and four noise rows (attachment, last-prompt, permission-mode, system) that the
// reducer must ignore. 12 complete lines, then a 13th that is cut off inside a string value with no newline: what a
// reader sees when it catches the writer in the middle of a row.
const fixturePath = fileURLToPath(new URL('../fixtures/transcript-small.jsonl', import.meta.url));
const FIXTURE_PROMPT = 'Why do hydrate tasks keep failing? Look at the orchestrator and tell me what to build.';
const FIXTURE_AGENT_PROMPT =
  'Read the background-job-runner hydrate_task code and report how transient errors are retried. Cite file paths and line numbers.';
const FIXTURE_AGENT_CALL = 'toolu_01Hn7VcZq3XsWm9DaRt5JyUe';
const FIXTURE_ASK_CALL = 'toolu_01Qf2LpEb6KwTz8NvMc4GhSa';
const fixtureMs = (time: string): number => Date.parse(`2026-09-24T${time}Z`);


const tempDir = useTempDirs('taskmaster-transcript-');

afterEach(() => {
});

/** Tests append to a copy, never to the fixture itself. */
function copyOfFixture(): string {
  const path = join(tempDir(), 'session.jsonl');
  copyFileSync(fixturePath, path);
  return path;
}

function newPath(name = 'session.jsonl'): string {
  return join(tempDir(), name);
}

const line = (row: unknown): string => `${JSON.stringify(row)}\n`;

// Row builders for the reducer tests. Only the fields the reducer reads are set.
const T0 = Date.UTC(2026, 8, 24, 9, 0, 0);
const iso = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const ms = (seconds: number): number => T0 + seconds * 1000;

const USAGE = { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 };

const text = (value: string): Row => ({ type: 'text', text: value });
const THINKING: Row = { type: 'thinking', thinking: '', signature: 'sig' };
const toolUse = (id: string, name: string, input: unknown = {}): Row => ({ type: 'tool_use', id, name, input });

interface AssistantOptions {
  at?: number;
  model?: string;
  usage?: Row | null;   // null leaves usage out of the message
  top?: Row;            // top-level fields: effort, perTurnEffort, isApiErrorMessage, ...
}

function assistant(content: Row[], options: AssistantOptions = {}): Row {
  const message: Row = { model: options.model ?? 'claude-opus-5-5', role: 'assistant', content };
  if (options.usage !== null) message.usage = options.usage ?? USAGE;
  return {
    type: 'assistant',
    ...(options.at === undefined ? {} : { timestamp: iso(options.at) }),
    message,
    effort: 'medium',
    ...options.top,
  };
}

const human = (content: unknown, extra: Row = {}): Row => ({
  type: 'user',
  message: { role: 'user', content },
  origin: { kind: 'human' },
  ...extra,
});

function result(toolUseId: string, toolUseResult: unknown = null, at?: number): Row {
  return {
    type: 'user',
    ...(at === undefined ? {} : { timestamp: iso(at) }),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
    toolUseResult,
  };
}

/** Folds batches into facts the way the store does: each batch is reduced onto the facts of the one before. */
function after(...batches: object[][]): TranscriptFacts {
  let facts: TranscriptFacts | null = null;
  for (const batch of batches) facts = reduceFacts(facts, batch);
  return facts ?? reduceFacts(null, []);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

describe('the fixture', () => {
  it('ends in a half-written row: 12 complete lines, then text with no newline that is not JSON', () => {
    const content = readFileSync(fixturePath, 'utf8');
    const lines = content.split('\n');

    expect(content.endsWith('\n')).toBe(false);
    expect(lines).toHaveLength(13);
    for (const complete of lines.slice(0, 12)) expect(() => JSON.parse(complete)).not.toThrow();
    expect(() => JSON.parse(lines[12] as string)).toThrow();
  });
});

describe('TranscriptTailer', () => {
  it('returns the 12 complete fixture rows and holds back the half-written last line', () => {
    const path = copyOfFixture();
    const tailer = new TranscriptTailer(path);

    const rows = tailer.readNew() as Row[];

    expect(rows.map((row) => row.type)).toEqual([
      'ai-title',
      'user',
      'attachment',
      'assistant',
      'assistant',
      'user',
      'last-prompt',
      'assistant',
      'permission-mode',
      'user',
      'system',
      'assistant',
    ]);
    // The offset stops just after the 12th newline, short of the half line that follows it.
    const bytes = readFileSync(path);
    expect(tailer.offset).toBe(bytes.lastIndexOf(0x0a) + 1);
    expect(tailer.offset).toBeLessThan(bytes.length);
    expect(tailer.skipped).toBe(0);
  });

  it('returns [] when called again with no new bytes', () => {
    const tailer = new TranscriptTailer(copyOfFixture());
    tailer.readNew();
    const offset = tailer.offset;

    expect(tailer.readNew()).toEqual([]);
    expect(tailer.offset).toBe(offset);
  });

  it('returns exactly one row for one appended line, and the offset reaches the end of the file', () => {
    const path = copyOfFixture();
    const tailer = new TranscriptTailer(path);
    expect(tailer.readNew()).toHaveLength(12);

    const added = { type: 'user', uuid: 'u-new', message: { role: 'user', content: 'one more' } };
    // The fixture stops mid-row, so the leading newline ends that half line; as a whole line it is not JSON.
    appendFileSync(path, `\n${line(added)}`);

    expect(tailer.readNew()).toEqual([added]);
    expect(tailer.offset).toBe(statSync(path).size);
    expect(tailer.skipped).toBe(1);
  });

  it('returns a half-written line once, on the read after the one that completes it', () => {
    const path = newPath();
    const first = { type: 'user', n: 1 };
    const second = { type: 'assistant', n: 2 };
    const third = { type: 'system', n: 3, note: 'written in two goes' };
    const whole = JSON.stringify(third);
    const cut = whole.length - 8;
    writeFileSync(path, `${line(first)}${line(second)}${whole.slice(0, cut)}`);
    const tailer = new TranscriptTailer(path);

    expect(tailer.readNew()).toEqual([first, second]);
    expect(tailer.offset).toBe(Buffer.byteLength(`${line(first)}${line(second)}`));

    appendFileSync(path, `${whole.slice(cut)}\n`);
    expect(tailer.readNew()).toEqual([third]);
    expect(tailer.readNew()).toEqual([]);
    expect(tailer.offset).toBe(statSync(path).size);
    expect(tailer.skipped).toBe(0);
  });

  it('does not parse an unterminated last line even when it is valid JSON so far', () => {
    const path = newPath();
    const row = { type: 'user', n: 1 };
    writeFileSync(path, JSON.stringify(row));
    const tailer = new TranscriptTailer(path);

    expect(tailer.readNew()).toEqual([]);
    expect(tailer.offset).toBe(0);

    appendFileSync(path, '\n');
    expect(tailer.readNew()).toEqual([row]);
  });

  it('keeps a multi-byte character that is split across two reads intact', () => {
    const path = newPath();
    const row = { type: 'assistant', message: { content: [{ type: 'text', text: 'naïve café ☕ done' }] } };
    const bytes = Buffer.from(line(row), 'utf8');
    const split = bytes.indexOf(Buffer.from('☕')) + 1; // inside the 3-byte character
    writeFileSync(path, bytes.subarray(0, split));
    const tailer = new TranscriptTailer(path);

    expect(tailer.readNew()).toEqual([]);
    appendFileSync(path, bytes.subarray(split));
    expect(tailer.readNew()).toEqual([row]);
  });

  it('does not re-read an 8 MB transcript: only the appended bytes are processed', () => {
    const path = newPath('big.jsonl');
    const filler = 'x'.repeat(2000);
    const lines: string[] = [];
    for (let n = 0; n < 4200; n += 1) lines.push(JSON.stringify({ type: 'user', n, filler }));
    writeFileSync(path, `${lines.join('\n')}\n`);
    expect(statSync(path).size).toBeGreaterThan(8 * 1024 * 1024);
    const tailer = new TranscriptTailer(path);
    expect(tailer.readNew()).toHaveLength(4200);

    // Overwrite the first row with junk of the same length. A tailer that went back over the file would trip on it.
    const junk = Buffer.alloc((lines[0] as string).length, 'x');
    const fd = openSync(path, 'r+');
    try {
      writeSync(fd, junk, 0, junk.length, 0);
    } finally {
      closeSync(fd);
    }
    const added = { type: 'user', n: 4200 };
    appendFileSync(path, line(added));

    expect(tailer.readNew()).toEqual([added]);
    expect(tailer.skipped).toBe(0);
    expect(tailer.offset).toBe(statSync(path).size);
  });

  it('skips lines that are not JSON objects, counts them, and ignores blank lines', () => {
    const path = newPath();
    const kept = [{ type: 'user', n: 1 }, { type: 'assistant', n: 2 }];
    writeFileSync(
      path,
      [
        JSON.stringify(kept[0]),
        '{"type":"user","n":', // a terminated line that was cut off
        'not json at all',
        '[1,2,3]',
        'null',
        '"just a string"',
        '42',
        '',
        '   ',
        JSON.stringify(kept[1]),
        '',
      ].join('\n'),
    );
    const tailer = new TranscriptTailer(path);

    expect(tailer.readNew()).toEqual(kept);
    expect(tailer.skipped).toBe(6);
  });

  it('returns [] for a file that does not exist yet and reads it once it appears', () => {
    const path = newPath('later.jsonl');
    const tailer = new TranscriptTailer(path);

    expect(tailer.readNew()).toEqual([]);
    expect(tailer.offset).toBe(0);

    const row = { type: 'user', n: 1 };
    writeFileSync(path, line(row));
    expect(tailer.readNew()).toEqual([row]);
  });

  it('starts over when the file is now smaller than the offset (truncated or rotated)', () => {
    const path = newPath();
    writeFileSync(path, line({ type: 'user', n: 1 }) + line({ type: 'user', n: 2 }) + line({ type: 'user', n: 3 }));
    const tailer = new TranscriptTailer(path);
    expect(tailer.readNew()).toHaveLength(3);

    const replacement = { type: 'system', n: 99 };
    writeFileSync(path, line(replacement));

    expect(tailer.readNew()).toEqual([replacement]);
    expect(tailer.offset).toBe(statSync(path).size);
  });

  it('drops the saved half line when the file shrinks into it, instead of gluing it to later bytes', () => {
    const path = newPath();
    const done = { type: 'user', n: 1 };
    writeFileSync(path, `${line(done)}${JSON.stringify({ type: 'assistant', n: 2, pad: 'y'.repeat(40) }).slice(0, 30)}`);
    const tailer = new TranscriptTailer(path);
    expect(tailer.readNew()).toEqual([done]);

    // The writer abandons the unfinished row and starts a different one from the same place.
    truncateSync(path, tailer.offset);
    expect(tailer.readNew()).toEqual([]);
    const rewritten = { type: 'system', n: 3, note: 'z'.repeat(40) };
    appendFileSync(path, line(rewritten));

    expect(tailer.readNew()).toEqual([rewritten]);
    expect(tailer.skipped).toBe(0);
  });

  it.skipIf(!existsSync('/dev/fd'))('closes the file on every call, including calls that fail', () => {
    const openFiles = (): number => readdirSync('/dev/fd').length;
    const tailer = new TranscriptTailer(copyOfFixture());
    const missing = new TranscriptTailer(newPath('missing.jsonl'));
    const directory = new TranscriptTailer(tempDir()); // opens fine, reading it fails
    const before = openFiles();

    for (let i = 0; i < 50; i += 1) {
      tailer.readNew();
      missing.readNew();
      expect(directory.readNew()).toEqual([]);
    }

    expect(openFiles()).toBe(before);
  });
});

describe('findTranscript', () => {
  function projectsWith(...files: string[]): string {
    const projects = join(tempDir(), 'projects');
    for (const file of files) {
      const path = join(projects, file);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, '');
    }
    return projects;
  }

  it('finds <projectsDir>/<slug>/<sessionId>.jsonl in whichever project directory holds it', () => {
    const projects = projectsWith('-Users-me-a/s1.jsonl', '-Users-me-b/s2.jsonl', '-Users-me-b/s3.jsonl');

    expect(findTranscript(projects, 's2')).toBe(join(projects, '-Users-me-b', 's2.jsonl'));
    expect(findTranscript(projects, 's1')).toBe(join(projects, '-Users-me-a', 's1.jsonl'));
  });

  it('returns null when no project holds the session or the projects directory is missing', () => {
    const projects = projectsWith('-Users-me-a/s1.jsonl', 'stray-file');
    mkdirSync(join(projects, '-Users-me-b', 's9.jsonl'), { recursive: true }); // a directory is not a transcript

    expect(findTranscript(projects, 'nope')).toBeNull();
    expect(findTranscript(projects, 's9')).toBeNull();
    expect(findTranscript(join(tempDir(), 'missing'), 's1')).toBeNull();
  });

  it('rejects a session id that could leave the project directory', () => {
    const projects = projectsWith('-Users-me-a/s1.jsonl', 'outside.jsonl');
    // Reachable as <projects>/-Users-me-a/../outside.jsonl if the id were allowed through.
    expect(existsSync(join(projects, '-Users-me-a', '..', 'outside.jsonl'))).toBe(true);

    for (const sessionId of ['../outside', '../../outside', '..', 'a/b', '/etc/passwd', '']) {
      expect(findTranscript(projects, sessionId)).toBeNull();
    }
  });
});

describe('reduceFacts on the fixture', () => {
  function fixtureBatch(): Row[] {
    return new TranscriptTailer(copyOfFixture()).readNew() as Row[];
  }

  it('takes title, model, effort, context size, last prompt and time from the rows', () => {
    const facts = reduceFacts(null, fixtureBatch());

    expect(facts.title).toBe('Plan the orchestrator retry fix');
    expect(facts.titleSource).toBe('ai');
    // From the last assistant row (the AskUserQuestion), not the earlier ones, which use another model and effort.
    expect(facts.model).toBe('claude-opus-5-5');
    expect(facts.effort).toBe('high');
    expect(facts.contextTokens).toBe(3 + 905 + 18652); // input + cache creation + cache read, output not counted
    expect(facts.lastUserPrompt).toBe(FIXTURE_PROMPT);
    expect(facts.lastAt).toBe(fixtureMs('08:03:58.774'));
    expect(facts.skippedRows).toBe(0); // the four noise rows are ignored, not errors
  });

  it('derives one finished researcher subagent from the Agent call and its result row', () => {
    const facts = reduceFacts(null, fixtureBatch());

    expect(facts.subagents).toEqual([
      {
        toolUseId: FIXTURE_AGENT_CALL,
        agentId: 'a5c2e91f7b3d40a68',
        type: 'researcher',
        description: 'Survey hydrate retry behaviour',
        model: 'claude-sonnet-5-5', // resolvedModel from the result replaces the requested alias "sonnet"
        effort: null,
        tokens: null,
        status: 'done',
        activity: null,
        startedAt: fixtureMs('08:03:52.640'),
        finishedAt: fixtureMs('08:03:53.281'),
        transcriptPath: null,
        transcriptBytes: null,
      },
    ]);
  });

  it('shows the unanswered AskUserQuestion as the pending question and as the activity', () => {
    const facts = reduceFacts(null, fixtureBatch());

    expect(facts.pendingQuestion).toEqual({ header: 'Orch fix', toolUseId: FIXTURE_ASK_CALL, tool: 'AskUserQuestion' });
    expect(facts.activity).toBe('Asking you: Orch fix');
  });

  it('lists one prompt and one spawn (with the Agent prompt) for the first batch', () => {
    const { prompts, spawns } = extractNewEvents(fixtureBatch());

    // each row says which Claude Code wrote it
    expect(prompts).toEqual([{ text: FIXTURE_PROMPT, at: fixtureMs('08:03:41.120'), version: '2.1.281' }]);
    expect(spawns).toEqual([
      {
        toolUseId: FIXTURE_AGENT_CALL,
        type: 'researcher',
        description: 'Survey hydrate retry behaviour',
        prompt: FIXTURE_AGENT_PROMPT,
        model: 'sonnet',
        at: fixtureMs('08:03:52.640'),
        version: '2.1.281',
      },
    ]);
  });

  it('resolves an earlier spawn when its result row arrives in a later readNew() batch', () => {
    const lines = readFileSync(fixturePath, 'utf8').split('\n').slice(0, 12);
    const path = newPath();
    writeFileSync(path, `${lines.slice(0, 9).join('\n')}\n`); // up to and including the Agent call
    const tailer = new TranscriptTailer(path);

    const early = reduceFacts(null, tailer.readNew());
    expect(early.subagents.map((subagent) => [subagent.status, subagent.agentId])).toEqual([['running', null]]);
    expect(early.activity).toBe('Agent: Survey hydrate retry behaviour');

    appendFileSync(path, `${lines.slice(9).join('\n')}\n`);
    const late = reduceFacts(early, tailer.readNew());

    expect(late.subagents.map((subagent) => [subagent.status, subagent.agentId])).toEqual([['done', 'a5c2e91f7b3d40a68']]);
    expect(late.pendingQuestion).toEqual({ header: 'Orch fix', toolUseId: FIXTURE_ASK_CALL, tool: 'AskUserQuestion' });
  });

  it('clears the pending question when the answer arrives in a later batch', () => {
    const before = reduceFacts(null, fixtureBatch());

    const answered = reduceFacts(before, [result(FIXTURE_ASK_CALL, { questions: [], answers: {}, annotations: {} }, 90)]);

    expect(answered.pendingQuestion).toBeNull();
    expect(answered.activity).toBe('Asked: Orch fix');
    expect(before.pendingQuestion).toEqual({ header: 'Orch fix', toolUseId: FIXTURE_ASK_CALL, tool: 'AskUserQuestion' }); // the earlier facts are left as they were
  });
});

describe('reduceFacts: title', () => {
  it('takes the last ai-title', () => {
    const facts = after([
      { type: 'ai-title', aiTitle: 'First guess' },
      { type: 'ai-title', aiTitle: 'Better title' },
    ]);

    expect(facts.title).toBe('Better title');
    expect(facts.titleSource).toBe('ai');
  });

  it('lets a custom-title beat an ai-title whichever came last, also across batches', () => {
    const custom = { type: 'custom-title', customTitle: 'My name for it' };
    const generated = { type: 'ai-title', aiTitle: 'Generated' };

    expect(after([custom, generated]).title).toBe('My name for it');
    expect(after([generated, custom]).title).toBe('My name for it');
    expect(after([custom], [generated]).title).toBe('My name for it');
    expect(after([generated], [custom]).title).toBe('My name for it');
    expect(after([custom], [{ type: 'custom-title', customTitle: 'Renamed' }], [generated]).title).toBe('Renamed');
    expect(after([custom, generated]).titleSource).toBe('custom');
    expect(after([generated], [custom]).titleSource).toBe('custom');
  });

  it('ignores agent-name rows and blank titles', () => {
    expect(after([{ type: 'agent-name', agentName: 'Some agent' }]).title).toBeNull();
    expect(
      after([{ type: 'ai-title', aiTitle: 'Kept' }, { type: 'ai-title', aiTitle: '  ' }, { type: 'custom-title' }]).title,
    ).toBe('Kept');
    expect(
      after([{ type: 'custom-title', customTitle: 'Mine' }], [{ type: 'custom-title', customTitle: ' ' }, { type: 'ai-title', aiTitle: 'Gen' }])
        .title,
    ).toBe('Mine');
  });

  it('is null until a title row arrives', () => {
    const facts = after([assistant([text('hi')]), { type: 'agent-name', agentName: 'Some agent' }]);

    expect(facts.title).toBeNull();
    expect(facts.titleSource).toBeNull();
  });
});

describe('reduceFacts: model, effort and context size', () => {
  it('come from the last real assistant row, skipping synthetic error rows', () => {
    const facts = after([
      assistant([text('one')], { model: 'claude-opus-5', top: { effort: 'low' }, usage: { input_tokens: 10 } }),
      assistant([text('two')], { model: 'claude-opus-5-5', top: { effort: 'high' }, usage: { input_tokens: 20 } }),
      assistant([text("You've reached your limit.")], {
        model: '<synthetic>',
        top: { effort: undefined, perTurnEffort: 'max', isApiErrorMessage: true },
        usage: { input_tokens: 0 },
      }),
      // Either mark alone is enough to skip a row.
      assistant([text('flagged')], { model: 'claude-fable-5-1', top: { isApiErrorMessage: true } }),
      assistant([text('client-side note')], { model: '<synthetic>' }),
    ]);

    expect(facts.model).toBe('claude-opus-5-5');
    expect(facts.effort).toBe('high');
    expect(facts.contextTokens).toBe(20);
  });

  it('keeps the earlier values when a later batch has no assistant row', () => {
    const first = [assistant([text('hi')], { top: { effort: 'xhigh' } })];

    const facts = after(first, [human('next')]);

    expect(facts.model).toBe('claude-opus-5-5');
    expect(facts.effort).toBe('xhigh');
    expect(facts.contextTokens).toBe(6);
  });

  it('read effort from the top level of the row, falling back to perTurnEffort, else null', () => {
    const effortOf = (top: Row): string | null => after([assistant([text('x')], { top: { effort: undefined, ...top } })]).effort;

    expect(effortOf({ effort: 'low', perTurnEffort: 'high' })).toBe('low');
    expect(effortOf({ effort: null, perTurnEffort: 'xhigh' })).toBe('xhigh');
    expect(effortOf({ effort: 'medium', perTurnEffort: null })).toBe('medium');
    expect(effortOf({})).toBeNull();
  });

  it('do not look for effort inside message, where the writer never puts it', () => {
    const row = assistant([text('x')], { top: { effort: undefined } });
    (row.message as Row).effort = 'max';

    expect(after([row]).effort).toBeNull();
  });

  it('sum the three input-side usage fields, defaulting each missing or unusable one to 0', () => {
    const tokens = (usage: Row | null): number => after([assistant([text('x')], { usage })]).contextTokens;

    expect(tokens({ input_tokens: 5, cache_creation_input_tokens: 70, cache_read_input_tokens: 900, output_tokens: 12345 })).toBe(975);
    expect(tokens({ input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 9999 })).toBe(105);
    expect(tokens({ input_tokens: '5', cache_creation_input_tokens: -3, cache_read_input_tokens: null })).toBe(0);
    expect(tokens({})).toBe(0);
    expect(tokens(null)).toBe(0);
  });

  it('fall back to the last usage iteration when the top-level token fields are all zero', () => {
    // Some CLI versions write zeros at the top level of `usage` and keep the real numbers in `iterations`.
    const iteration = (input: number, created: number, read: number): Row => ({
      input_tokens: input,
      cache_creation_input_tokens: created,
      cache_read_input_tokens: read,
      output_tokens: 9999,
      type: 'message',
    });
    const zeroed = (iterations: unknown): Row => ({
      input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 0,
      iterations,
    });
    const tokens = (usage: Row): number => after([assistant([text('x')], { usage })]).contextTokens;

    expect(tokens(zeroed([iteration(2, 12893, 28688)]))).toBe(2 + 12893 + 28688);
    expect(tokens(zeroed([iteration(1, 10, 100), iteration(2, 20, 200)]))).toBe(2 + 20 + 200); // the last entry, not a sum
    expect(tokens({ output_tokens: 5, iterations: [iteration(1, 2, 3)] })).toBe(1 + 2 + 3); // top-level fields absent
    expect(tokens({ input_tokens: 5, iterations: [iteration(100, 100, 100)] })).toBe(5); // any top-level count wins
    expect(tokens(zeroed([iteration(0, 0, 0)]))).toBe(0);
    for (const iterations of [[], 'nope', undefined, null, [iteration(1, 2, 3), 7], [null]]) {
      expect(tokens(zeroed(iterations))).toBe(0); // nothing usable to fall back on
    }
  });

  it('are null and 0 before any assistant row', () => {
    const facts = after([human('hello'), { type: 'system', subtype: 'informational' }]);

    expect(facts.model).toBeNull();
    expect(facts.effort).toBeNull();
    expect(facts.contextTokens).toBe(0);
  });
});

describe('reduceFacts: last user prompt', () => {
  const CASES: [string, Row, string | null][] = [
    ['a typed prompt with string content', human('fix the bug'), 'fix the bug'],
    ['text blocks joined, image blocks skipped', human([text('first'), { type: 'image', source: {} }, text('second')]), 'first\nsecond'],
    ['a row with no origin (older writers)', { type: 'user', message: { role: 'user', content: 'hello there' } }, 'hello there'],
    ['a typed slash command, which has no origin and plain text', { type: 'user', message: { role: 'user', content: '/compact' } }, '/compact'],
    ['isMeta rows', human('Base directory for this skill', { isMeta: true }), null],
    ['the compaction summary', human('This session is being continued', { isCompactSummary: true }), null],
    ['sidechain rows', human('a subagent prompt', { isSidechain: true }), null],
    ['rows with a tool_result block', human([{ type: 'tool_result', tool_use_id: 't1', content: 'x' }, text('and text')]), null],
    ['peer messages', human('Another Claude session sent a message', { origin: { kind: 'peer' } }), null],
    ['task notifications', human('<task-notification>done</task-notification>', { origin: { kind: 'task-notification' } }), null],
    // A notification of a finished background task is told by its origin, and by how it begins in either of its two forms, for a row whose origin is missing.
    ['<task-notification> lines with no origin', { type: 'user', message: { content: '<task-notification>\n<task-id>a2d142d324880f78f</task-id>\n</task-notification>' } }, null],
    ['<task-notification> lines, whatever the origin says', human('<task-notification>\n<task-id>a2d142d324880f78f</task-id>\n</task-notification>'), null],
    ['[SYSTEM NOTIFICATION lines with no origin', { type: 'user', message: { content: '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.' } }, null],
    ['[SYSTEM NOTIFICATION lines, whatever the origin says', human('[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.'), null],
    ['a prompt that only mentions a notification', human('why does a <task-notification> show up?'), 'why does a <task-notification> show up?'],
    ['a prompt that only mentions the system notification', human('what is a [SYSTEM NOTIFICATION] for?'), 'what is a [SYSTEM NOTIFICATION] for?'],
    ['auto-continuation rows', human('Continue', { origin: { kind: 'auto-continuation' } }), null],
    ['<command-name> echoes', { type: 'user', message: { content: '<command-name>/compact</command-name>' } }, null],
    ['<command-message> echoes', human('<command-message>compact</command-message>'), null],
    ['<local-command- output', human('<local-command-stdout>ok</local-command-stdout>'), null],
    ['<bash-input> echoes of a typed ! command', { type: 'user', message: { content: '<bash-input>ls -la</bash-input>' } }, null],
    ['<bash-stdout> output of a typed ! command', human('<bash-stdout>total 0</bash-stdout><bash-stderr></bash-stderr>'), null],
    ['the interrupt marker', human([text('[Request interrupted by user]')]), null],
    ['the interrupt marker for a tool use', { type: 'user', message: { content: '[Request interrupted by user for tool use]' } }, null],
    ['empty text', human(''), null],
    ['whitespace-only text', human('  \n '), null],
    ['an image with no text', human([{ type: 'image', source: {} }]), null],
    ['rows that are not user rows', assistant([text('assistant words')]), null],
  ];

  it.each(CASES)('%s', (_label, row, expected) => {
    expect(after([row]).lastUserPrompt).toBe(expected);
    expect(extractNewEvents([row]).prompts.map((prompt) => prompt.text)).toEqual(expected === null ? [] : [expected]);
  });

  it('keeps the last of several prompts, carries it across batches, and caps it at 500 characters', () => {
    const facts = after([human('one'), human('x'.repeat(600))], [assistant([text('ok')])]);

    expect(facts.lastUserPrompt).toBe(`${'x'.repeat(499)}…`);
    expect(after([human('first')], [human('second')]).lastUserPrompt).toBe('second');
    expect(after([human('kept')], [assistant([text('ok')])]).lastUserPrompt).toBe('kept');
    // The event carries the whole prompt; only the fact is capped.
    expect(extractNewEvents([human('x'.repeat(600))]).prompts[0]?.text).toHaveLength(600);
  });
});

describe('NOT_A_PROMPT', () => {
  it('lists how the lines the harness wrote begin: command and shell echoes, the interrupt marker, task notifications in both forms, and the messages of agents', () => {
    expect(NOT_A_PROMPT).toEqual(
      expect.arrayContaining([
        '<command-name>',
        '<command-message>',
        '<local-command-',
        '<bash-',
        '[Request interrupted',
        '<task-notification>',
        '[SYSTEM NOTIFICATION',
        '<agent-message',
        'Another Claude session sent a message',
        'The coordinator sent a message',
        '<system-reminder>',
      ]),
    );
    expect(NOT_A_PROMPT.every((prefix) => typeof prefix === 'string' && prefix.length > 1)).toBe(true);
    expect(new Set(NOT_A_PROMPT).size).toBe(NOT_A_PROMPT.length);
  });

  it('is what the prompt counter goes by: every prefix, at the start of a prompt, makes it no prompt', () => {
    for (const prefix of NOT_A_PROMPT) {
      expect(after([human(`${prefix} and then some words`)]).lastUserPrompt, prefix).toBeNull();
      expect(extractNewEvents([human(`  \n${prefix} and then some words`)]).prompts, prefix).toEqual([]);
    }
  });
});

describe('isHarnessText', () => {
  it('is true for a text that begins with a prefix of NOT_A_PROMPT, whatever whitespace comes first', () => {
    for (const prefix of NOT_A_PROMPT) {
      expect(isHarnessText(`${prefix} and then some words`), prefix).toBe(true);
      expect(isHarnessText(`  \n\t${prefix}`), prefix).toBe(true);
    }
    expect(isHarnessText('<agent-message from="ab588ba00187d6359">\n[Subagent hand-back] The report follows:')).toBe(true);
  });

  it('is false for a text that only mentions one, and for no text', () => {
    for (const words of ['why does a <task-notification> show up?', 'what is <agent-message> for', 'fix the tests', '/context', '', '   ']) {
      expect(isHarnessText(words), words).toBe(false);
    }
  });

  // What the CLI writes into the conversation as well, and itself counts as no input of the person.
  it.each([
    ['a message of another session', 'Another Claude session sent a message:\n<agent-message from="a38575e8570663e33">\nThe tests pass on my side.\n</agent-message>'],
    ['a message of the coordinator', 'The coordinator sent a message while you were working:\nOne small addition to section F3.'],
    ['a system reminder', '<system-reminder>\nThe date has changed.\n</system-reminder>'],
  ])('is true for %s', (_label, words) => {
    expect(isHarnessText(words)).toBe(true);
    expect(isHarnessText(`\n  ${words}`)).toBe(true);
    expect(after([human(words)]).lastUserPrompt).toBeNull();
  });

  it('is false for pasted content: the person pasted it', () => {
    const pasted = '<pasted_content id="b3c4">\nBuild and run the local e2e set.\n</pasted_content>';

    expect(isHarnessText(pasted)).toBe(false);
    expect(after([human(pasted)]).lastUserPrompt).toBe(pasted);
  });
});

describe('reduceFacts: activity', () => {
  const activityOf = (...rows: Row[]): string => after(rows).activity;

  it.each([
    ['Bash with a description', toolUse('t', 'Bash', { command: 'ls -la', description: 'List files' }), 'Running Bash: List files'],
    ['Bash with only a command', toolUse('t', 'Bash', { command: 'ls -la' }), 'Running Bash: ls -la'],
    ['a long Bash command, cut at 60 characters', toolUse('t', 'Bash', { command: 'x'.repeat(100) }), `Running Bash: ${'x'.repeat(59)}…`],
    ['Bash with neither', toolUse('t', 'Bash', {}), 'Running Bash'],
    ['Edit', toolUse('t', 'Edit', { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' }), 'Editing /repo/a.ts'],
    ['Write', toolUse('t', 'Write', { file_path: '/repo/b.ts', content: '' }), 'Editing /repo/b.ts'],
    ['MultiEdit', toolUse('t', 'MultiEdit', { file_path: '/repo/c.ts', edits: [] }), 'Editing /repo/c.ts'],
    ['NotebookEdit', toolUse('t', 'NotebookEdit', { file_path: '/repo/d.ipynb' }), 'Editing /repo/d.ipynb'],
    ['Read', toolUse('t', 'Read', { file_path: '/repo/e.ts', offset: 3 }), 'Reading /repo/e.ts'],
    ['Agent', toolUse('t', 'Agent', { subagent_type: 'Explore', description: 'Find the hook code', prompt: 'p' }), 'Agent: Find the hook code'],
    ['Agent with no description', toolUse('t', 'Agent', { subagent_type: 'Explore' }), 'Running Agent'],
    ['any other tool', toolUse('t', 'Grep', { pattern: 'x' }), 'Running Grep'],
    ['an MCP tool', toolUse('t', 'mcp__claude-in-chrome__navigate', { url: 'https://example.com' }), 'Running mcp__claude-in-chrome__navigate'],
    ['Read whose input did not parse', toolUse('t', 'Read', { __unparsedToolInput: '{"file_pa' }), 'Running Read'],
    ['a tool_use whose input is not an object', toolUse('t', 'Read', 'oops'), 'Running Read'],
  ])('%s', (_label, block, expected) => {
    expect(activityOf(assistant([block]))).toBe(expected);
  });

  it('is the first 90 characters of assistant text with whitespace collapsed, the last a "…" when it was cut', () => {
    expect(activityOf(assistant([text('  Here is\n\nthe   plan\t for you  ')]))).toBe('Here is the plan for you');
    expect(activityOf(assistant([text('a'.repeat(200))]))).toBe(`${'a'.repeat(89)}…`);
    expect(activityOf(assistant([text('a'.repeat(88) + '😀' + 'b')]))).toBe(`${'a'.repeat(88)}…`); // a surrogate pair is not split
  });

  it('is empty before any assistant row', () => {
    expect(activityOf()).toBe('');
    expect(activityOf(human('hello'), { type: 'attachment' }, { type: 'last-prompt' })).toBe('');
  });

  it('uses the last tool_use or text block of the last row that has one, skipping thinking and empty text', () => {
    expect(activityOf(assistant([text('before'), toolUse('t', 'Read', { file_path: '/a' })]))).toBe('Reading /a');
    expect(activityOf(assistant([toolUse('t', 'Read', { file_path: '/a' }), text('after')]))).toBe('after');
    expect(activityOf(assistant([text('earlier words')], { at: 1 }), assistant([THINKING], { at: 2 }))).toBe('earlier words');
    expect(activityOf(assistant([text('earlier words')]), assistant([THINKING, text('   ')]))).toBe('earlier words');
    expect(activityOf(assistant([text('old')]), assistant([text('newest')]))).toBe('newest');
  });

  it('is left as it was by the result row of an ordinary tool', () => {
    const facts = after([assistant([toolUse('b1', 'Bash', { description: 'Run tests' })])], [result('b1', { stdout: 'ok' })]);

    expect(facts.activity).toBe('Running Bash: Run tests');
  });

  describe('asking the user', () => {
    const ask = (input: unknown): Row => assistant([toolUse('q1', 'AskUserQuestion', input)]);

    it('is "Asking you: <header>" with a pending question, then "Asked: <header>" once the result row arrives', () => {
      const input = { questions: [{ header: 'DB', question: 'Which database?', options: [] }] };

      const waiting = after([ask(input)]);
      expect(waiting.activity).toBe('Asking you: DB');
      expect(waiting.pendingQuestion).toEqual({ header: 'DB', toolUseId: 'q1', tool: 'AskUserQuestion' });

      const answered = reduceFacts(waiting, [result('q1', { answers: {} })]);
      expect(answered.activity).toBe('Asked: DB');
      expect(answered.pendingQuestion).toBeNull();
    });

    it('falls back to the question text, then to a generic header', () => {
      expect(after([ask({ questions: [{ question: 'Which database?' }] })]).pendingQuestion).toEqual({
        header: 'Which database?',
        toolUseId: 'q1',
        tool: 'AskUserQuestion',
      });
      expect(after([ask({ questions: [{ question: 'Which database?' }] })]).activity).toBe('Asking you: Which database?');
      expect(after([ask({})]).pendingQuestion).toEqual({ header: 'a question', toolUseId: 'q1', tool: 'AskUserQuestion' });
      expect(after([ask({ questions: [] })]).activity).toBe('Asking you: a question');
    });

    it('treats ExitPlanMode the same way, with "approve the plan" as its header', () => {
      const plan = assistant([toolUse('p1', 'ExitPlanMode', { plan: '# Plan', planFilePath: '/p.md' })]);

      const waiting = after([plan]);
      expect(waiting.pendingQuestion).toEqual({ header: 'approve the plan', toolUseId: 'p1', tool: 'ExitPlanMode' });
      expect(waiting.activity).toBe('Asking you: approve the plan');

      const reviewed = reduceFacts(waiting, [result('p1', 'User has approved your plan.')]);
      expect(reviewed.pendingQuestion).toBeNull();
      expect(reviewed.activity).toBe('Plan reviewed');
    });

    it('is not resolved by the result of some other tool call', () => {
      const facts = after([ask({ questions: [{ header: 'DB' }] })], [result('some-other-call', { stdout: '' })]);

      expect(facts.pendingQuestion).toEqual({ header: 'DB', toolUseId: 'q1', tool: 'AskUserQuestion' });
      expect(facts.activity).toBe('Asking you: DB');
    });

    // Esc on the dialog of a question writes the marker of an interrupted turn, and the transcript may hold nothing else of it.
    it('is closed by the interrupt marker that follows it, and reads as one that was asked', () => {
      const marker: Row = { type: 'user', message: { role: 'user', content: [text('[Request interrupted by user for tool use]')] } };
      const waiting = after([ask({ questions: [{ header: 'DB' }] })]);

      const closed = reduceFacts(waiting, [marker]);

      expect(closed.pendingQuestion).toBeNull();
      expect(closed.activity).toBe('Asked: DB');
      expect(reduceFacts(after([assistant([toolUse('p1', 'ExitPlanMode', { plan: '# Plan' })])]), [marker]).pendingQuestion).toBeNull();
      expect(after([ask({ questions: [{ header: 'DB' }] }), marker]).pendingQuestion).toBeNull();
    });

    it('is not closed by a marker that was written before it was asked, nor by rows that are no marker', () => {
      const marker: Row = { type: 'user', message: { role: 'user', content: [text('[Request interrupted by user]')] } };

      expect(after([marker], [ask({ questions: [{ header: 'DB' }] })]).pendingQuestion).toEqual({ header: 'DB', toolUseId: 'q1', tool: 'AskUserQuestion' });
      const open = after([ask({ questions: [{ header: 'DB' }] })]);
      expect(reduceFacts(open, [human('why does it say [Request interrupted by user]?')]).pendingQuestion).not.toBeNull();
      expect(reduceFacts(open, [{ type: 'system', subtype: 'turn_duration' }, { type: 'last-prompt' }]).pendingQuestion).not.toBeNull();
    });

    it('is left as it was by a marker when no question is open: the activity line is not touched', () => {
      const marker: Row = { type: 'user', message: { role: 'user', content: [text('[Request interrupted by user]')] } };

      expect(after([assistant([toolUse('t1', 'Bash', { command: 'ls' })])], [marker]).activity).toBe('Running Bash: ls');
    });

    it('is replaced by whatever the assistant does next', () => {
      const facts = after([ask({ questions: [{ header: 'DB' }] })], [assistant([text('Carrying on without an answer.')])]);

      expect(facts.pendingQuestion).toBeNull();
      expect(facts.activity).toBe('Carrying on without an answer.');
    });

    it('is not changed by an assistant row that has only thinking', () => {
      const facts = after([ask({ questions: [{ header: 'DB' }] })], [assistant([THINKING])]);

      expect(facts.pendingQuestion).toEqual({ header: 'DB', toolUseId: 'q1', tool: 'AskUserQuestion' });
    });
  });
});

describe('reduceFacts: the closing text', () => {
  const closing = (...rows: Row[]) => after(rows).closingText;
  const user = (at: number): Row => human('go on', { timestamp: iso(at) });

  it('is the final paragraph of the text of the last row when that row is assistant text, and when it was written', () => {
    expect(closing(user(1), assistant([text('Done. Want me to also add tests?')], { at: 5 }))).toEqual({
      paragraph: 'Done. Want me to also add tests?',
      line: 'Done. Want me to also add tests?',
      text: 'Done. Want me to also add tests?',
      at: ms(5),
    });
  });

  it('keeps the whole trimmed text beside the paragraph, code fences included, as turn.lastText', () => {
    const message = `${'intro line\n'.repeat(300)}\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\nShould I go on?\n`;
    expect(message.length).toBeGreaterThan(3000);
    const facts = after([user(1), assistant([text(message)], { at: 5 })]);
    expect(facts.closingText?.paragraph).toBe('Should I go on?');
    expect(facts.closingText?.text).toBe(message.trim());
    expect(facts.turn?.lastText).toBe(message.trim());
    expect(facts.turn?.lastMessage).toBe('Should I go on?');
  });

  it('cuts the whole text to its last 20,000 characters with an ellipsis', () => {
    const message = `${'a'.repeat(25_000)}\nShould I go on?`;
    const kept = after([user(1), assistant([text(message)], { at: 5 })]).closingText?.text ?? '';
    expect(kept).toHaveLength(20_000);
    expect(kept.startsWith('…')).toBe(true);
    expect(kept.endsWith('Should I go on?')).toBe(true);
  });

  it('is null before any row, and for a transcript whose last row is a prompt', () => {
    expect(closing()).toBeNull();
    expect(closing(human('hello'))).toBeNull();
    expect(closing(assistant([text('Which one?')], { at: 1 }), human('the first'))).toBeNull();
  });

  it('is the last block of non-empty lines of the text: what follows the last blank line', () => {
    expect(closing(assistant([text('First paragraph.\n\nSecond paragraph,\nin two lines.')]))?.paragraph).toBe('Second paragraph,\nin two lines.');
    expect(closing(assistant([text('One.\n\n\n\nTwo.\n\nThree\nlines\nhere')]))?.paragraph).toBe('Three\nlines\nhere');
    expect(closing(assistant([text('A single paragraph with no break at all.')]))?.paragraph).toBe('A single paragraph with no break at all.');
  });

  it('trims the text first, so blank lines and spaces at either end are no paragraph', () => {
    expect(closing(assistant([text('\n\n  Earlier.\n\nThe last one.  \n\n   \n \t\n')]))?.paragraph).toBe('The last one.');
  });

  it('takes a line of only spaces or tabs for a blank line, and a carriage return and line feed for a line break', () => {
    expect(closing(assistant([text('Earlier.\n \t \nThe last one,\nin two lines.')]))?.paragraph).toBe('The last one,\nin two lines.');
    expect(closing(assistant([text('Earlier.\r\n\r\nThe last one,\r\nin two lines.\r\n')]))?.paragraph).toBe('The last one,\nin two lines.');
  });

  it('keeps the last 1,000 characters of a longer paragraph, so that the end, which is what asks, is what is looked at', () => {
    const paragraph = closing(assistant([text(`${'a'.repeat(1_500)} Is that right?`)]))?.paragraph ?? '';

    expect(paragraph).toHaveLength(1_000);
    expect(paragraph.endsWith('aaa Is that right?')).toBe(true);
    expect(closing(assistant([text('b'.repeat(1_000))]))?.paragraph).toBe('b'.repeat(1_000));
    expect(closing(assistant([text(`Earlier.\n\n${'c'.repeat(1_200)}`)]))?.paragraph).toBe('c'.repeat(1_000));
  });

  it('keeps the last line of the whole paragraph as the line, to its first 1,000 characters, when the paragraph itself had to be cut', () => {
    const line = `Start of the line. ${'z'.repeat(1_480)} Shall I continue?`;
    const long = closing(assistant([text(`Earlier.\n\n${line}`)]));

    expect(long?.paragraph).toBe(line.slice(-1_000));
    expect(long?.line).toBe(`${line.slice(0, 999)}…`);
    expect(long?.line.startsWith('Start of the line. ')).toBe(true);
  });

  it('has the last line of the paragraph, trimmed, as the line', () => {
    expect(closing(assistant([text('Two options.\n  - keep it\n  - drop it  \n\n')]))?.line).toBe('- drop it');
    expect(closing(assistant([text('Which one?\r\nThe first, or the second?\r\n')]))?.line).toBe('The first, or the second?');
    expect(closing(assistant([text('One line only.')]))?.line).toBe('One line only.');
  });

  // Code is not what the assistant asks: a final paragraph that is a fenced block is skipped, and the paragraph before it is the one that counts.
  describe('a fenced code block', () => {
    const FENCE = '```';

    it('is skipped when it is the last block: the paragraph before it is the final paragraph', () => {
      const facts = closing(assistant([text(`Earlier.\n\nWant me to apply this?\n\n${FENCE}diff\n-old\n+new\n${FENCE}`)]));

      expect(facts?.paragraph).toBe('Want me to apply this?');
      expect(facts?.line).toBe('Want me to apply this?');
    });

    it('is skipped whole when it holds blank lines, which do not end it', () => {
      const facts = closing(assistant([text(`Want me to apply this?\n\n${FENCE}\nfirst\n\nsecond?\n\n\nthird\n${FENCE}\n`)]));

      expect(facts?.paragraph).toBe('Want me to apply this?');
    });

    it('is skipped when it follows the paragraph with no blank line between them', () => {
      expect(closing(assistant([text(`Want me to apply this?\n${FENCE}diff\n-old\n+new\n${FENCE}`)]))?.paragraph).toBe('Want me to apply this?');
    });

    it('is skipped when several of them close the text', () => {
      expect(closing(assistant([text(`Which one?\n\n${FENCE}\na\n${FENCE}\n\n${FENCE}\nb\n${FENCE}`)]))?.paragraph).toBe('Which one?');
    });

    it('leaves no paragraph when the text is only code', () => {
      const facts = closing(assistant([text(`${FENCE}js\nconst really = 'code?';\n${FENCE}`)], { at: 3 }));

      expect(facts).toEqual({ paragraph: '', line: '', text: `${FENCE}js\nconst really = 'code?';\n${FENCE}`, at: ms(3) });
    });

    it('does not take what comes after it for part of it: the text after the closing fence is the final paragraph', () => {
      expect(closing(assistant([text(`Before.\n\n${FENCE}\ncode\n${FENCE}\n\nAfter the code, which one?`)]))?.paragraph).toBe('After the code, which one?');
      expect(closing(assistant([text(`Before.\n${FENCE}\ncode\n${FENCE}\nAfter the code, which one?`)]))?.paragraph).toBe('After the code, which one?');
    });

    it('can be fenced with tildes, indented up to three spaces, and carry an info string', () => {
      expect(closing(assistant([text('Which one?\n\n~~~sh\nls -la\n~~~')]))?.paragraph).toBe('Which one?');
      expect(closing(assistant([text('Which one?\n\n   ```ts\nconst a = 1;\n   ```')]))?.paragraph).toBe('Which one?');
    });

    it('is not closed by a fence line that has text after it: that is the opening of a block, and inside code it is code', () => {
      expect(closing(assistant([text('Which one?\n\n```\ncode\n```js\nmore code\n```')]))?.paragraph).toBe('Which one?');
    });

    it('is closed by a fence of the same kind that is at least as long, not by a shorter one inside it', () => {
      const text4 = 'Which one?\n\n````md\n```\nnested\n```\n\nstill the block\n````';

      expect(closing(assistant([text(text4)]))?.paragraph).toBe('Which one?');
      expect(closing(assistant([text('Which one?\n\n~~~\n```\nnot a closer\n\nstill code\n~~~')]))?.paragraph).toBe('Which one?');
    });

    it('runs to the end of the text when it is never closed', () => {
      expect(closing(assistant([text(`Which one?\n\n${FENCE}\nunclosed code\n\nmore code?`)]))?.paragraph).toBe('Which one?');
    });

    it('is not a fence when it is indented four spaces, or when it is two backticks, or when it is inside a line', () => {
      expect(closing(assistant([text('Earlier.\n\n    ```\n    which one?')]))?.paragraph).toBe('```\n    which one?');
      expect(closing(assistant([text('Earlier.\n\n``\nwhich one?')]))?.paragraph).toBe('``\nwhich one?');
      expect(closing(assistant([text('Which one? Use ``` for code')]))?.paragraph).toBe('Which one? Use ``` for code');
    });
  });

  it('is the last text block of the row, skipping thinking and empty text', () => {
    expect(closing(assistant([text('first words'), text('the last words'), THINKING, text('  ')]))?.paragraph).toBe('the last words');
    expect(closing(assistant([THINKING, text('only text')]))?.paragraph).toBe('only text');
  });

  it('is null when the last row ends with a tool call, even one that follows text that asks', () => {
    expect(closing(assistant([text('Should I run it?'), toolUse('toolu_1', 'Bash', { command: 'ls' })], { at: 1 }))).toBeNull();
    expect(closing(assistant([toolUse('toolu_1', 'Bash', { command: 'ls' })], { at: 1 }))).toBeNull();
    expect(closing(assistant([text('Which one?')], { at: 1 }), assistant([toolUse('toolu_1', 'Bash', { command: 'ls' })], { at: 2 }))).toBeNull();
  });

  // What puts an end to the text that asks is the answer to it: the result of a tool call, a prompt of the person, the interrupt of the turn,
  // or the assistant going on. Every other user row says nothing of the question, and when the harness wrote it, the question stands.
  it.each([
    ['a tool result', result('toolu_1', null, 2)],
    ['a prompt of the person', human('the first one', { timestamp: iso(2) })],
    ['a prompt of the person with no origin (older writers)', { type: 'user', message: { role: 'user', content: 'the first one' } }],
    ['a typed slash command with no origin', { type: 'user', message: { role: 'user', content: '/compact' } }],
    ['the interrupt marker', { type: 'user', message: { content: [text('[Request interrupted by user]')] } }],
    ['the interrupt marker for a tool use', { type: 'user', message: { content: '[Request interrupted by user for tool use]' } }],
    ['a tool call of the assistant', assistant([toolUse('toolu_2', 'Read', { file_path: '/a' })], { at: 2 })],
  ])('is cleared by %s that follows it: the last row is no longer the text', (_label, next) => {
    const asked = assistant([text('Which one do you want?')], { at: 1 });

    expect(closing(asked)).toEqual({ paragraph: 'Which one do you want?', line: 'Which one do you want?', text: 'Which one do you want?', at: ms(1) });
    expect(closing(asked, next)).toBeNull();
  });

  it.each([
    ['a row the harness wrote as a user row (isMeta)', human('Base directory for this skill: /skills/x', { isMeta: true })],
    ['the caveat of local commands', { type: 'user', isMeta: true, message: { content: '<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>' } }],
    ['the echo of a slash command', { type: 'user', message: { content: '<command-name>/context</command-name>\n<command-message>context</command-message>\n<command-args></command-args>' } }],
    ['the echo of a slash command that has an origin', human('<command-message>doctor</command-message>\n<command-name>/doctor</command-name>')],
    ['the output of a local command', { type: 'user', message: { content: '<local-command-stdout>Context Usage</local-command-stdout>' } }],
    ['a typed shell command', { type: 'user', message: { content: '<bash-input>ls</bash-input>' } }],
    ['the output of a typed shell command', human('<bash-stdout>total 0</bash-stdout><bash-stderr></bash-stderr>')],
    ['a notification of a finished background task', human('<task-notification>done</task-notification>', { origin: { kind: 'task-notification' } })],
    ['a system notification', { type: 'user', message: { content: '[SYSTEM NOTIFICATION - NOT USER INPUT]\nThis is an automated background-task event.' } }],
    ['a message of another session', human('Another Claude session sent a message', { origin: { kind: 'peer' }, isMeta: true })],
    ['the summary of a compaction', human('This session is being continued', { isCompactSummary: true })],
    ['a row with no text at all', { type: 'user', message: { content: [{ type: 'image', source: {} }] } }],
  ])('is left alone by %s: it says nothing of the question', (_label, next) => {
    const asked = assistant([text('Which one do you want?')], { at: 1 });

    expect(closing(asked, next)).toEqual({ paragraph: 'Which one do you want?', line: 'Which one do you want?', text: 'Which one do you want?', at: ms(1) });
    expect(closing(asked, next, next)).toEqual({ paragraph: 'Which one do you want?', line: 'Which one do you want?', text: 'Which one do you want?', at: ms(1) });
    // and across batches, with the facts copied between them
    expect(reduceFacts(structuredClone(after([asked])), [next]).closingText).toEqual({ paragraph: 'Which one do you want?', line: 'Which one do you want?', text: 'Which one do you want?', at: ms(1) });
  });

  it('is cleared by a prompt of the person that comes after rows the harness wrote', () => {
    const asked = assistant([text('Which one do you want?')], { at: 1 });
    const caveat: Row = { type: 'user', isMeta: true, message: { content: '<local-command-caveat>Caveat</local-command-caveat>' } };
    const command: Row = { type: 'user', message: { content: '<command-name>/context</command-name>' } };

    expect(closing(asked, caveat, command)).not.toBeNull();
    expect(closing(asked, caveat, command, human('the first one'))).toBeNull();
  });

  it('is replaced by the text of a later assistant row', () => {
    expect(closing(assistant([text('Which one do you want?')], { at: 1 }), assistant([text('Fine, carry on.')], { at: 2 }))).toEqual({
      paragraph: 'Fine, carry on.',
      line: 'Fine, carry on.',
      text: 'Fine, carry on.',
      at: ms(2),
    });
  });

  it('is left alone by rows that are no part of the conversation: titles, attachments, system rows, bookkeeping rows and rows of types not known yet', () => {
    const asked = assistant([text('Which one do you want?')], { at: 1 });
    const noise: Row[] = [
      { type: 'ai-title', aiTitle: 'T' },
      { type: 'custom-title', customTitle: 'Mine' },
      { type: 'attachment', attachment: { type: 'total_tokens_reminder' } },
      { type: 'system', subtype: 'stop_hook_summary' },
      { type: 'system', subtype: 'turn_duration' },
      { type: 'last-prompt', lastPrompt: 'x' },
      { type: 'permission-mode', mode: 'default' },
      { type: 'file-history-snapshot' },
      { type: 'queue-operation', operation: 'enqueue' },
      { type: 'a-row-type-that-does-not-exist-yet' },
    ];

    expect(closing(asked, ...noise)).toEqual({ paragraph: 'Which one do you want?', line: 'Which one do you want?', text: 'Which one do you want?', at: ms(1) });
  });

  it('is left alone by an assistant row that has only thinking', () => {
    expect(closing(assistant([text('Which one?')], { at: 1 }), assistant([THINKING], { at: 2 }))).toEqual({ paragraph: 'Which one?', line: 'Which one?', text: 'Which one?', at: ms(1) });
  });

  it('is null for an error row of the API, which is no turn that ended in a question', () => {
    const error = assistant([text('API Error: 529 overloaded. Do you want to retry?')], { at: 3, top: { isApiErrorMessage: true } });

    expect(closing(error)).toBeNull();
    expect(closing(assistant([text('Which one?')], { at: 1 }), error)).toBeNull();
  });

  it('has nothing to do with rows of a sidechain (a subagent), which are not the conversation of the session', () => {
    const asked = assistant([text('Which one do you want?')], { at: 1 });

    expect(closing(asked, assistant([text('Looking at it')], { at: 2, top: { isSidechain: true } }))).toEqual({ paragraph: 'Which one do you want?', line: 'Which one do you want?', text: 'Which one do you want?', at: ms(1) });
    expect(closing(asked, human('Look at the retry code', { isSidechain: true }))).toEqual({ paragraph: 'Which one do you want?', line: 'Which one do you want?', text: 'Which one do you want?', at: ms(1) });
    expect(closing(assistant([text('Which one?')], { at: 1, top: { isSidechain: true } }))).toBeNull();
  });

  it('is 0 in time for a row with no timestamp', () => {
    expect(closing(assistant([text('Which one?')]))).toEqual({ paragraph: 'Which one?', line: 'Which one?', text: 'Which one?', at: 0 });
  });

  it('is carried to the next batch, and replaced or cleared by a row in it', () => {
    const asked = [assistant([text('Which one?')], { at: 1 })];

    expect(after(asked, [{ type: 'system', subtype: 'turn_duration' }]).closingText).toEqual({ paragraph: 'Which one?', line: 'Which one?', text: 'Which one?', at: ms(1) });
    expect(after(asked, [], [{ type: 'last-prompt' }]).closingText).toEqual({ paragraph: 'Which one?', line: 'Which one?', text: 'Which one?', at: ms(1) });
    expect(after(asked, [human('the first')]).closingText).toBeNull();
    expect(after(asked, [assistant([text('Fine.')], { at: 2 })]).closingText).toEqual({ paragraph: 'Fine.', line: 'Fine.', text: 'Fine.', at: ms(2) });
  });
});

describe('reduceFacts: what answers a permission request', () => {
  const marker = (content: unknown, at?: number): Row => ({
    type: 'user',
    ...(at === undefined ? {} : { timestamp: iso(at) }),
    message: { role: 'user', content },
  });

  describe('interruptedAt', () => {
    it.each([
      ['the marker of an interrupt for a tool use, as a text block', marker([text('[Request interrupted by user for tool use]')], 5)],
      ['the marker of an interrupt, as a text block', marker([text('[Request interrupted by user]')], 5)],
      ['a marker written as a plain string', marker('[Request interrupted by user for tool use]', 5)],
      ['a marker with space before it', marker([text('  \n[Request interrupted by user]')], 5)],
      ['a marker with what the harness adds after it', marker([text('[Request interrupted by user]'), text('more')], 5)],
    ])('is the time of %s', (_label, row) => {
      expect(after([row]).interruptedAt).toBe(ms(5));
    });

    it.each([
      ['a prompt that only mentions it', human('why does it say [Request interrupted by user]?', { timestamp: iso(5) })],
      ['text before it in the same row', marker([text('hello'), text('[Request interrupted by user]')], 5)],
      ['an assistant row that says it', assistant([text('[Request interrupted by user]')], { at: 5 })],
      ['a tool result that holds it', marker([{ type: 'tool_result', tool_use_id: 't1', content: '[Request interrupted by user]' }], 5)],
      ['the marker of a sidechain', { ...marker([text('[Request interrupted by user]')], 5), isSidechain: true }],
    ])('is 0 for %s', (_label, row) => {
      expect(after([row]).interruptedAt).toBe(0);
    });

    it('is the newest time seen, across batches, and 0 before any marker', () => {
      expect(after().interruptedAt).toBe(0);
      expect(after([marker([text('[Request interrupted by user]')], 5)], [marker([text('[Request interrupted by user for tool use]')], 9)]).interruptedAt).toBe(ms(9));
      expect(after([marker([text('[Request interrupted by user]')], 9)], [marker([text('[Request interrupted by user]')], 5)]).interruptedAt).toBe(ms(9));
      expect(after([marker([text('[Request interrupted by user]')], 9)], [human('go on')]).interruptedAt).toBe(ms(9));
    });
  });

  describe('recentResults', () => {
    it('lists the tool_result blocks with the time of their rows, oldest first, and carries them across batches', () => {
      const facts = after([result('toolu_1', null, 1), assistant([text('ok')], { at: 2 })], [result('toolu_2', null, 3)]);

      expect(facts.recentResults).toEqual([
        { toolUseId: 'toolu_1', at: ms(1), outcome: 'ran' },
        { toolUseId: 'toolu_2', at: ms(3), outcome: 'ran' },
      ]);
    });

    it('lists every block of a row that answers several calls', () => {
      const row: Row = {
        type: 'user',
        timestamp: iso(4),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'x' }, { type: 'tool_result', tool_use_id: 'toolu_b', content: 'y' }] },
      };

      expect(after([row]).recentResults).toEqual([
        { toolUseId: 'toolu_a', at: ms(4), outcome: 'ran' },
        { toolUseId: 'toolu_b', at: ms(4), outcome: 'ran' },
      ]);
    });

    it('gives a time of 0 to a row with no timestamp, and skips a block with no usable id', () => {
      const unnamed: Row = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }, { type: 'tool_result', tool_use_id: '', content: 'x' }] } };

      expect(after([result('toolu_1')]).recentResults).toEqual([{ toolUseId: 'toolu_1', at: 0, outcome: 'ran' }]);
      expect(after([unnamed]).recentResults).toEqual([]);
    });

    it('keeps the last 64 only', () => {
      const rows = Array.from({ length: 70 }, (_, index) => result(`toolu_${String(index)}`, null, index));

      const { recentResults } = after(rows.slice(0, 30), rows.slice(30));

      expect(recentResults).toHaveLength(64);
      expect(recentResults[0]).toEqual({ toolUseId: 'toolu_6', at: ms(6), outcome: 'ran' });
      expect(recentResults.at(-1)).toEqual({ toolUseId: 'toolu_69', at: ms(69), outcome: 'ran' });
    });

    // What became of a call is told by the `toolDenialKind` of its result row, when the row has one, and else by the text of the result. Claude Code 2.1.309
    // writes `user-rejected` for a dialog answered "No", for Esc at a dialog and for Esc on a call that was approved and runs (one row for the three);
    // `permission-rule` and the auto mode kinds for a call that a rule or the classifier denied; `cancelled` for a dialog or a call cut off by a message that
    // was delivered, by backgrounding, by the server's fallback or a parked prompt of print mode; `interrupted` for a turn abort. A Bash command that its tool
    // stopped has a result of its own, which `toolUseResult.interrupted` tells. "[Request interrupted by user for tool use]" is the text of the marker row
    // that follows, never of a result.
    describe('a result that is a refusal, or the one of an interrupted call', () => {
      const failed = (toolUseId: string, content: unknown, at?: number, over: Row = {}): Row => ({
        type: 'user',
        ...(at === undefined ? {} : { timestamp: iso(at) }),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true, content }] },
        ...over,
      });
      const outcomeOf = (row: Row): string | undefined => after([row]).recentResults[0]?.outcome;
      const refusedOf = (row: Row): boolean => outcomeOf(row) === 'refused';

      // A real row of Claude Code 2.1.278 (2026-09-23), cut to what the reader reads: the row its tool executor writes for a call that the person turned down or
      // stopped, at its dialog ("No", or Esc there) or while it ran (Esc then): the row does not say which.
      const REAL_REJECTION: Row = {
        type: 'user',
        uuid: '2b4e66af-ad17-4d12-bf3c-d105779b04eb',
        timestamp: '2026-09-23T10:29:33.739Z',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              content:
                "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.\n\nNote: The user's next message may contain a correction or preference. Pay close attention — if they explain what went wrong or how they'd prefer you to work, consider saving that to memory for future sessions.",
              is_error: true,
              tool_use_id: 'toolu_01QkoYWmJg9U3y5QrshC4Euv',
            },
          ],
        },
        toolUseResult: 'User rejected tool use',
        toolDenialKind: 'user-rejected',
      };
      // What 2.1.309 writes for a dialog or a call that a delivered message cut off (cancelled), and the Bash tool's own result of a command it stopped: what
      // the command printed, the tag, and the notes the tool may add after it.
      const CANCELLED = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed.";
      const ABORTED_BASH = 'Building the image...\nStep 3/9 : RUN npm ci\n<error>Command was aborted before completion</error>';
      const BASH_INTERRUPTED = { stdout: 'Building the image...\nStep 3/9 : RUN npm ci', stderr: '', interrupted: true, isImage: false };

      it('is a refusal for a real row of a call that the person turned down or stopped (user-rejected)', () => {
        expect(after([REAL_REJECTION]).recentResults).toEqual([{ toolUseId: 'toolu_01QkoYWmJg9U3y5QrshC4Euv', at: Date.parse('2026-09-23T10:29:33.739Z'), outcome: 'refused' }]);
      });

      it.each([
        ['user-rejected', 'refused'],
        ['permission-rule', 'refused'],
        ['automode-blocked', 'refused'],
        ['automode-unavailable', 'refused'],
        ['automode-parsing-error', 'refused'],
        ['cancelled', 'interrupted'],
        ['interrupted', 'interrupted'],
      ])('goes by the toolDenialKind of the row first: %s is %s, whatever the text says', (kind, outcome) => {
        for (const content of [CANCELLED, "The user doesn't want to proceed with this tool use.", 'Denied by the test harness.', '[Tool call did not complete: the turn was ended to deliver the message that follows.]']) {
          expect(outcomeOf(failed('toolu_1', content, 1, { toolDenialKind: kind })), `${kind}: ${content}`).toBe(outcome);
        }
      });

      it('is the one of an interrupted call for the cancelled text, with the kind or without it', () => {
        expect(outcomeOf(failed('toolu_1', CANCELLED, 1, { toolDenialKind: 'cancelled', toolUseResult: CANCELLED }))).toBe('interrupted');
        expect(outcomeOf(failed('toolu_1', CANCELLED, 1))).toBe('interrupted');
        expect(outcomeOf(failed('toolu_1', [{ type: 'text', text: `  \n${CANCELLED}` }], 1))).toBe('interrupted');
      });

      it('is the one of an interrupted call for an error of the Bash tool whose toolUseResult says it was interrupted, whatever notes the tool added after the tag', () => {
        expect(outcomeOf(failed('toolu_1', ABORTED_BASH, 1, { toolUseResult: BASH_INTERRUPTED }))).toBe('interrupted');
        for (const note of ['\nCommand running in background with ID: b7x2. Output is being written to: /tmp/b7x2.output', '\nNote: a file you read was modified since, read it again before editing.', '\nThe gh rate limit was reached.']) {
          expect(outcomeOf(failed('toolu_1', `${ABORTED_BASH}${note}`, 1, { toolUseResult: BASH_INTERRUPTED })), note).toBe('interrupted');
        }
        expect(outcomeOf(failed('toolu_1', `Shell cwd was reset to /repo\n${ABORTED_BASH}`, 1, { toolUseResult: BASH_INTERRUPTED }))).toBe('interrupted');
      });

      it('reads the tag at the end of the text only when the result has no such field, and only for an error', () => {
        expect(outcomeOf(failed('toolu_1', ABORTED_BASH, 1))).toBe('interrupted');
        expect(outcomeOf(failed('toolu_1', `${ABORTED_BASH}\n`, 1, { toolUseResult: 'Error: interrupted' }))).toBe('interrupted');
        // a result that says it was not interrupted was not, whatever its text ends with
        expect(outcomeOf(failed('toolu_1', ABORTED_BASH, 1, { toolUseResult: { ...BASH_INTERRUPTED, interrupted: false } }))).toBe('ran');
        // a successful output that merely ends with the text of the tag ran
        const printed = { ...result('toolu_1', null, 1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: ABORTED_BASH }] } };
        expect(outcomeOf(printed)).toBe('ran');
        expect(outcomeOf({ ...printed, toolUseResult: BASH_INTERRUPTED })).toBe('ran');
      });

      it.each([
        ['the person refused the call', "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed."],
        ['the person refused it and said why', "The user doesn't want to proceed with this tool use. The tool use was rejected. To tell you how to proceed, the user said:\nwhy do we need a new helm chart?"],
        ['the auto mode classifier denied it', 'Permission for this action was denied by the Claude Code auto mode classifier. Reason: it pushes to a shared branch.'],
      ])('is a refusal, read by its text when the row has no kind, when %s', (_label, content) => {
        expect(refusedOf(failed('toolu_1', content, 1))).toBe(true);
        expect(refusedOf(failed('toolu_1', [{ type: 'text', text: content }], 1))).toBe(true);
        expect(refusedOf(failed('toolu_1', `  \n${content}`, 1))).toBe(true);
      });

      it.each([
        ['a command that failed', failed('toolu_1', 'Exit code 1\nnpm ERR! missing script: build', 1)],
        ['a failure that mentions a refusal later on', failed('toolu_1', "Error: the server said: The user doesn't want to proceed", 1)],
        ['a result that is not an error, whatever it says', { ...result('toolu_1', null, 1), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: "The user doesn't want to proceed with this tool use." }] } }],
        ['an error with no text', failed('toolu_1', undefined, 1)],
        ['an ordinary result', result('toolu_1', null, 1)],
        // the text of the marker row is no result that Claude Code writes, and says nothing of the call
        ['an error with the text of the interrupt marker', failed('toolu_1', '[Request interrupted by user for tool use]', 1)],
        ['a Bash error that mentions the abort before its end', failed('toolu_1', '<error>Command was aborted before completion</error>\nand then it went on', 1)],
      ])('is neither for %s', (_label, row) => {
        expect(outcomeOf(row)).toBe('ran');
      });

      it('takes a kind only for a result that is an error, and a kind it does not know for none', () => {
        expect(outcomeOf({ ...result('toolu_1', null, 1), toolDenialKind: 'cancelled' })).toBe('ran');
        expect(outcomeOf(failed('toolu_1', 'Exit code 1', 1, { toolDenialKind: 'a-kind-a-later-version-adds' }))).toBe('ran');
        expect(outcomeOf(failed('toolu_1', CANCELLED, 1, { toolDenialKind: 'a-kind-a-later-version-adds' }))).toBe('interrupted');   // the text still tells
        for (const kind of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
          expect(outcomeOf(failed('toolu_1', 'Exit code 1', 1, { toolDenialKind: kind })), kind).toBe('ran');
        }
      });
    });

    it('does not list the results of a sidechain', () => {
      expect(after([{ ...result('toolu_1', null, 1), isSidechain: true }]).recentResults).toEqual([]);
    });

    it('is not changed in the facts it was made from', () => {
      const first = deepFreeze(after([result('toolu_1', null, 1)]));

      const second = reduceFacts(first, [result('toolu_2', null, 2)]);

      expect(first.recentResults).toEqual([{ toolUseId: 'toolu_1', at: ms(1), outcome: 'ran' }]);
      expect(second.recentResults).toHaveLength(2);
    });
  });
});

describe('reduceFacts: subagents', () => {
  const SPAWN = assistant(
    [toolUse('toolu_1', 'Agent', { subagent_type: 'Explore', model: 'haiku', description: 'Find X', prompt: 'Look for X' })],
    { at: 10 },
  );
  const RUNNING = {
    toolUseId: 'toolu_1',
    agentId: null,
    type: 'Explore',
    description: 'Find X',
    model: 'haiku',
    effort: null,
    tokens: null,
    status: 'running',
    activity: null,
    startedAt: ms(10),
    finishedAt: null,
    transcriptPath: null,
    transcriptBytes: null,
  };

  it('is running from the Agent call until its result row arrives, even in a later batch', () => {
    const running = after([SPAWN]);
    expect(running.subagents).toEqual([RUNNING]);

    const done = reduceFacts(running, [
      result('toolu_1', { isAsync: true, status: 'async_launched', agentId: 'a1b2c3', resolvedModel: 'claude-haiku-5-5' }, 25),
    ]);

    expect(done.subagents).toEqual([
      { ...RUNNING, agentId: 'a1b2c3', model: 'claude-haiku-5-5', status: 'done', finishedAt: ms(25) },
    ]);
    expect(running.subagents).toEqual([RUNNING]); // the earlier facts are not rewritten
  });

  it('is done for any result row, whatever its toolUseResult looks like', () => {
    const cases: [unknown, string | null][] = [
      [null, null],
      ['User rejected tool use', null],
      [[], null],
      [{ status: 'async_launched' }, null],
      [{ status: 'forked', agentId: 'a9' }, 'a9'],
      [{ status: 'completed', agentId: 'a10', resolvedModel: '' }, 'a10'],
    ];

    for (const [toolUseResult, agentId] of cases) {
      const facts = after([SPAWN], [result('toolu_1', toolUseResult, 12)]);
      expect(facts.subagents).toEqual([{ ...RUNNING, agentId, status: 'done', finishedAt: ms(12) }]); // model stays "haiku"
    }
  });

  it('fills defaults for a call that has little input, and no times for rows that have no timestamp', () => {
    const facts = after([assistant([toolUse('toolu_2', 'Agent', { prompt: 'p' })])], [result('toolu_2', null)]);

    expect(facts.subagents).toEqual([
      {
        toolUseId: 'toolu_2',
        agentId: null,
        type: 'general-purpose',
        description: '',
        model: null,
        effort: null,
        tokens: null,
        status: 'done',
        activity: null,
        startedAt: 0,
        finishedAt: null,
        transcriptPath: null,
        transcriptBytes: null,
      },
    ]);
  });

  it('lists several Agent calls in order, one entry per tool_use id', () => {
    const facts = after(
      [
        assistant([toolUse('toolu_a', 'Agent', { description: 'A' }), toolUse('toolu_b', 'Agent', { description: 'B' })], { at: 1 }),
        assistant([toolUse('toolu_a', 'Agent', { description: 'A again' })], { at: 2 }), // the same row seen twice
      ],
      [assistant([toolUse('toolu_c', 'Agent', { description: 'C' })], { at: 3 })],
    );

    expect(facts.subagents.map((subagent) => [subagent.toolUseId, subagent.description])).toEqual([
      ['toolu_a', 'A'],
      ['toolu_b', 'B'],
      ['toolu_c', 'C'],
    ]);
  });

  it('only follows Agent tool calls, and only results that name their id', () => {
    const facts = after(
      [
        assistant([toolUse('toolu_bash', 'Bash', { command: 'ls' }), toolUse('', 'Agent', {}), { type: 'tool_use', name: 'Agent', input: {} }]),
        SPAWN,
      ],
      [result('toolu_bash', { stdout: '' }), result('toolu_unknown', { agentId: 'zzz' }), { type: 'user', message: { content: [{ type: 'tool_result' }] } }],
    );

    expect(facts.subagents).toEqual([RUNNING]);
  });

  it('keeps what the first result row said when a second one arrives for the same call', () => {
    const facts = after(
      [SPAWN],
      [result('toolu_1', { agentId: 'first' }, 20)],
      [result('toolu_1', { agentId: 'second', resolvedModel: 'other' }, 30)],
    );

    expect(facts.subagents).toEqual([{ ...RUNNING, agentId: 'first', status: 'done', finishedAt: ms(20) }]);
  });
});

describe('reduceFacts: lastAt and skippedRows', () => {
  it('lastAt is the largest timestamp seen, not the last, carried across batches, and 0 when there is none', () => {
    expect(after([{ type: 'system' }, human('no time')]).lastAt).toBe(0);

    const facts = after(
      [{ type: 'user', timestamp: iso(30) }, { type: 'assistant', timestamp: iso(10) }, { type: 'system' }],
      [{ type: 'attachment', timestamp: iso(20) }],
    );
    expect(facts.lastAt).toBe(ms(30));
    expect(reduceFacts(facts, [{ type: 'attachment', timestamp: iso(45) }]).lastAt).toBe(ms(45));
  });

  it('lastAt ignores timestamps that are not ISO date-times, even ones Date.parse would accept', () => {
    const facts = after([
      { type: 'user', timestamp: iso(5) },
      { type: 'user', timestamp: 'yesterday' },
      { type: 'user', timestamp: '2031-01-01' },
      { type: 'user', timestamp: 'Tue, 01 Jan 2030 00:00:00 GMT' },
      { type: 'user', timestamp: 99999999999999 },
      { type: 'user', timestamp: null },
    ]);

    expect(facts.lastAt).toBe(ms(5));
  });

  it('skippedRows counts rows that are not objects with a string type, and carries over', () => {
    const junk = [null, 42, 'text', [], {}, { type: 7 }] as unknown as object[];
    const fine = [{ type: 'mystery-row-type' }, { type: 'attachment' }, { type: 'user' }];

    const first = after([...junk, ...fine]);
    expect(first.skippedRows).toBe(6); // unknown types are not errors
    expect(reduceFacts(first, [...fine, null as unknown as object]).skippedRows).toBe(7);
    expect(after(fine).skippedRows).toBe(0);
  });

  it('assistantRows counts the assistant rows that are real responses, whether or not they name a model, and carries over', () => {
    const real = assistant([text('hi')]);
    const noModel: Row = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } };
    const blankModel: Row = { type: 'assistant', message: { role: 'assistant', model: '  ', content: [] } };
    const noMessage: Row = { type: 'assistant' };
    const apiError: Row = { ...assistant([text('API Error')]), isApiErrorMessage: true };
    const synthetic = assistant([text('No response requested.')], { model: '<synthetic>' });

    expect(after([real, human('x')]).assistantRows).toBe(1);
    expect(after([real, noModel, blankModel, noMessage]).assistantRows).toBe(4);
    expect(after([apiError, synthetic, human('x'), { type: 'attachment' }]).assistantRows).toBe(0);
    expect(after([noModel], [noModel, apiError, real]).assistantRows).toBe(3);
    expect(after([noModel, blankModel, noMessage]).model).toBeNull();
    expect(after([noModel, real]).model).toBe('claude-opus-5-5');
  });
});

describe('reduceFacts: batches and purity', () => {
  it('returns empty facts for no rows and a fresh equal copy when there is a previous result', () => {
    const empty = reduceFacts(null, []);

    expect(empty).toEqual({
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
      turnState: { facts: null, open: {}, candidate: null },
    });

    const first = after([{ type: 'ai-title', aiTitle: 'T' }, assistant([toolUse('toolu_1', 'Agent', {})])]);
    const again = reduceFacts(first, []);
    expect(again).toEqual(first);
    expect(again).not.toBe(first);
    expect(again.subagents).not.toBe(first.subagents);
    expect(again.recentResults).not.toBe(first.recentResults);
  });

  it('changes neither the previous facts nor the rows, and the previous facts stay usable as a starting point', () => {
    const batch1 = deepFreeze([
      { type: 'ai-title', aiTitle: 'AI' },
      human('start'),
      assistant([toolUse('toolu_1', 'Agent', { description: 'D' })], { at: 1 }),
      assistant([toolUse('q1', 'AskUserQuestion', { questions: [{ header: 'H' }] })], { at: 2 }),
    ]);
    const first = deepFreeze(reduceFacts(null, batch1));
    const batch2 = deepFreeze([
      { type: 'custom-title', customTitle: 'Mine' },
      result('toolu_1', { agentId: 'a1' }, 3),
      result('q1', {}, 4),
      assistant([text('done')], { at: 5 }),
    ]);

    const second = reduceFacts(first, batch2);

    expect(second.title).toBe('Mine');
    expect(second.subagents[0]?.status).toBe('done');
    expect(second.pendingQuestion).toBeNull();
    // Reducing the same starting point again gives the same answer: nothing about it was used up.
    expect(reduceFacts(first, batch2)).toEqual(second);
    expect(reduceFacts(first, [result('q1', {})]).pendingQuestion).toBeNull();
    expect(first.pendingQuestion).toEqual({ header: 'H', toolUseId: 'q1', tool: 'AskUserQuestion' });
    expect(first.title).toBe('AI');
  });

  it('takes everything it needs from the previous facts, so a hand-built value works', () => {
    const blank = reduceFacts(null, []);
    const generated: TranscriptFacts = { ...blank, title: 'Old title', titleSource: 'ai', lastAt: 5 };
    const custom: TranscriptFacts = { ...blank, title: 'My title', titleSource: 'custom' };
    const open: TranscriptFacts = { ...blank, activity: 'Asking you: DB', pendingQuestion: { header: 'DB', toolUseId: 'q9', tool: 'AskUserQuestion' } };

    expect(reduceFacts(generated, [{ type: 'ai-title', aiTitle: 'Newer' }]).title).toBe('Newer');
    expect(reduceFacts(generated, [{ type: 'custom-title', customTitle: 'Chosen' }]).title).toBe('Chosen');
    expect(reduceFacts(generated, [])).toEqual(generated);
    expect(reduceFacts(custom, [{ type: 'ai-title', aiTitle: 'Newer' }]).title).toBe('My title');

    const answered = reduceFacts(open, [result('q9', {})]);
    expect(answered.pendingQuestion).toBeNull();
    expect(answered.activity).toBe('Asked: DB');
  });

  // Callers may copy the facts between batches (a spread to refine the subagents, a clone, a JSON round trip). Nothing the
  // reducer needs may depend on the identity of the object it is given.
  const COPIES: [string, (facts: TranscriptFacts) => TranscriptFacts][] = [
    ['a spread copy', (facts) => ({ ...facts, subagents: facts.subagents.map((subagent) => ({ ...subagent })) })],
    ['a structuredClone', (facts) => structuredClone(facts)],
    ['a JSON round trip', (facts) => JSON.parse(JSON.stringify(facts)) as TranscriptFacts],
  ];

  it.each(COPIES)('resolves a pending question when the previous facts are %s', (_label, copy) => {
    const asked = after([assistant([toolUse('q1', 'AskUserQuestion', { questions: [{ header: 'DB' }] })])]);
    const answered = reduceFacts(copy(asked), [result('q1', { answers: {} })]);
    expect(answered.pendingQuestion).toBeNull();
    expect(answered.activity).toBe('Asked: DB');
    // the result of some other call still leaves it open
    expect(reduceFacts(copy(asked), [result('other', {})]).pendingQuestion).toEqual({ header: 'DB', toolUseId: 'q1', tool: 'AskUserQuestion' });

    const planned = after([assistant([toolUse('p1', 'ExitPlanMode', { plan: '# Plan' })])]);
    const reviewed = reduceFacts(copy(planned), [result('p1', 'approved')]);
    expect(reviewed.pendingQuestion).toBeNull();
    expect(reviewed.activity).toBe('Plan reviewed');
  });

  it.each(COPIES)('keeps a custom title through a later ai-title row when the previous facts are %s', (_label, copy) => {
    const custom = after([{ type: 'ai-title', aiTitle: 'Generated' }, { type: 'custom-title', customTitle: 'Mine' }]);
    const later = reduceFacts(copy(custom), [{ type: 'ai-title', aiTitle: 'Generated again' }]);
    expect(later.title).toBe('Mine');
    expect(later.titleSource).toBe('custom');

    // a generated title is still replaced, by a newer generated one and by a custom one
    const generated = after([{ type: 'ai-title', aiTitle: 'Generated' }]);
    expect(reduceFacts(copy(generated), [{ type: 'ai-title', aiTitle: 'Newer' }]).title).toBe('Newer');
    const renamed = reduceFacts(copy(generated), [{ type: 'custom-title', customTitle: 'Chosen' }]);
    expect(renamed.title).toBe('Chosen');
    expect(renamed.titleSource).toBe('custom');
  });

  it('gives the same facts however the rows are split into batches, copying the facts between batches', () => {
    const rows: Row[] = [
      ...(new TranscriptTailer(copyOfFixture()).readNew() as Row[]),
      { type: 'custom-title', customTitle: 'Mine' },
      result(FIXTURE_ASK_CALL, { answers: {} }, 70),
      { type: 'ai-title', aiTitle: 'Generated late' },
      assistant([toolUse('p1', 'ExitPlanMode', { plan: '# Plan' })], { at: 80 }),
      result('p1', 'approved', 90),
      assistant([text('Done.')], { at: 100 }),
    ];
    const oneShot = reduceFacts(null, rows);
    expect(oneShot.title).toBe('Mine');
    expect(oneShot.pendingQuestion).toBeNull();
    expect(oneShot.activity).toBe('Done.');

    for (let split = 0; split <= rows.length; split += 1) {
      for (const [label, copy] of COPIES) {
        const facts = reduceFacts(copy(reduceFacts(null, rows.slice(0, split))), rows.slice(split));
        expect(facts, `${label}, split after row ${split}`).toEqual(oneShot);
      }
    }
  });
});

describe('extractNewEvents', () => {
  it('lists prompts and spawns in row order, with row timestamps in ms', () => {
    const rows = [
      { type: 'ai-title', aiTitle: 'T' },
      human('first prompt', { timestamp: iso(1) }),
      assistant(
        [toolUse('toolu_a', 'Agent', { subagent_type: 'scout', description: 'A', prompt: 'do A', model: 'opus' }), toolUse('b', 'Bash', {})],
        { at: 2 },
      ),
      result('toolu_a', { agentId: 'x' }, 3),
      human([text('second'), text('prompt')], { timestamp: iso(4) }),
      assistant([toolUse('toolu_b', 'Agent', { description: 'B', prompt: 'do B' })], { at: 5 }),
    ];

    expect(extractNewEvents(rows)).toEqual({
      prompts: [
        { text: 'first prompt', at: ms(1), version: null },
        { text: 'second\nprompt', at: ms(4), version: null },
      ],
      spawns: [
        { toolUseId: 'toolu_a', type: 'scout', description: 'A', prompt: 'do A', model: 'opus', at: ms(2), version: null },
        { toolUseId: 'toolu_b', type: 'general-purpose', description: 'B', prompt: 'do B', model: null, at: ms(5), version: null },
      ],
    });
  });

  it('gives a spawn without optional input null fields and a missing timestamp 0', () => {
    expect(extractNewEvents([assistant([toolUse('toolu_x', 'Agent', {})])]).spawns).toEqual([
      { toolUseId: 'toolu_x', type: 'general-purpose', description: '', prompt: null, model: null, at: 0, version: null },
    ]);
  });

  // The version a row carries is the Claude Code that wrote it, which is not always the one that is installed now (ruling R47).
  it('gives each prompt and each spawn the `version` of its own row: trimmed text, null for anything else', () => {
    const rows = [
      human('one', { timestamp: iso(1), version: '2.1.299' }),
      human('two', { timestamp: iso(2), version: ' 2.1.300 ' }),
      human('three', { timestamp: iso(3), version: '' }),
      human('four', { timestamp: iso(4), version: 21 }),
      assistant([toolUse('toolu_a', 'Agent', { description: 'A' })], { at: 5, top: { version: '2.1.301' } }),
      assistant([toolUse('toolu_b', 'Agent', { description: 'B' })], { at: 6, top: { version: null } }),
      assistant([toolUse('toolu_c', 'Agent', { description: 'C' }), toolUse('toolu_d', 'Agent', { description: 'D' })], { at: 7, top: { version: '2.1.302' } }),
    ];

    const { prompts, spawns } = extractNewEvents(rows);

    expect(prompts.map((prompt) => [prompt.text, prompt.version])).toEqual([
      ['one', '2.1.299'],
      ['two', '2.1.300'],
      ['three', null],
      ['four', null],
    ]);
    expect(spawns.map((spawn) => [spawn.toolUseId, spawn.version])).toEqual([
      ['toolu_a', '2.1.301'],
      ['toolu_b', null],
      ['toolu_c', '2.1.302'],
      ['toolu_d', '2.1.302'],
    ]);
  });

  it('returns nothing for no rows, noise rows, or values that are not rows', () => {
    const junk = [null, 7, 'x', [], {}, { type: 'attachment' }, { type: 'user' }, { type: 'assistant' }] as unknown as object[];

    expect(extractNewEvents([])).toEqual({ prompts: [], spawns: [] });
    expect(extractNewEvents(junk)).toEqual({ prompts: [], spawns: [] });
  });
});

describe('lastApiError', () => {
  const usageLimitPath = fileURLToPath(new URL('../fixtures/usage-limit.jsonl', import.meta.url));
  const rowsOf = (path: string): object[] => readFileSync(path, 'utf8').trim().split('\n').slice(0, 12).map((line) => JSON.parse(line) as object);

  it('is the error row of the fixture, with its time and text, and no model reply', () => {
    const facts = reduceFacts(null, rowsOf(usageLimitPath));
    expect(facts.lastApiError).toEqual({ at: Date.parse('2026-10-23T12:29:13.812Z'), text: "You've hit your session limit · resets 9:10pm (Asia/Calcutta)" });
    expect(facts.model).toBe('claude-opus-4-5');
    expect(facts.closingText).toBeNull();   // an error is no closing text of the model's
  });

  it('is null when no row is an error, and stays when a later reply comes', () => {
    expect(reduceFacts(null, rowsOf(fixturePath)).lastApiError).toBeNull();
    const rows = rowsOf(usageLimitPath);
    const kept = reduceFacts(reduceFacts(null, rows), [rows[1] as object]);
    expect(kept.lastApiError?.text).toContain('session limit');
  });

  it('takes a text that begins "API Error" of an assistant row, a user row only when it is flagged, and not a text that only mentions it', () => {
    const row = (type: string, text: string): object => ({ type, timestamp: '2026-10-23T12:00:00.000Z', message: { role: type, content: [{ type: 'text', text }] } });
    expect(reduceFacts(null, [row('assistant', 'API Error: Connection lost')]).lastApiError).toEqual({ at: Date.parse('2026-10-23T12:00:00.000Z'), text: 'API Error: Connection lost' });
    expect(reduceFacts(null, [row('user', 'API Error: 429 too many requests')]).lastApiError).toBeNull();   // a person may type it
    expect(reduceFacts(null, [{ ...row('user', 'Login expired'), isApiErrorMessage: true }]).lastApiError?.text).toBe('Login expired');
    expect(reduceFacts(null, [row('assistant', 'The API Error: above is fixed')]).lastApiError).toBeNull();
  });

  it('is carried from one batch to the next', () => {
    const facts = reduceFacts(null, rowsOf(usageLimitPath));
    expect(reduceFacts(facts, []).lastApiError).toEqual(facts.lastApiError);
  });
});
