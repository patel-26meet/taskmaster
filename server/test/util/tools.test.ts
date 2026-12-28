import { describe, expect, it } from 'vitest';
import { reduceFacts } from '../../src/sources/transcript';
import { permissionLine, runningLine } from '../../src/store/hooks';
import { FILE_TOOLS, QUESTION_TOOLS, summarizeToolUse } from '../../src/util/tools';

// What a tool call is about, on one line: the one summary that the hook events and the transcript rows both put in their lines.

describe('summarizeToolUse', () => {
  it.each([
    ['Bash', { description: 'List files', command: 'ls' }, 'List files'],
    ['Bash', { command: 'ls -la' }, 'ls -la'],
    ['Bash', { command: 'y'.repeat(100) }, `${'y'.repeat(59)}…`],
    ['Bash', { description: '  ', command: '  ' }, ''],
    ['Bash', { description: 7 }, ''],
    ['Bash', { description: 'List files', command: { truncated: true, bytes: 60_000, sha256: 'ab12' } }, 'List files'],
    ['Bash', { command: { truncated: true, bytes: 60_000, sha256: 'ab12' } }, ''],
    // A summary is one line: runs of whitespace collapse, a description's as well as a command's (the command before it is cut to 60).
    ['Bash', { description: '  two\nlines  ' }, 'two lines'],
    ['Bash', { description: 'First line\nsecond   line' }, 'First line second line'],
    ['Bash', { command: 'cd /repo &&\n  npm test\n\tnpm run lint' }, 'cd /repo && npm test npm run lint'],
    ['Bash', { command: 'line one\r\n\tline two\r\n'.repeat(5) }, `${'line one line two '.repeat(4).slice(0, 59)}…`],
    ['Bash', { command: `echo ${'x\n'.repeat(60)}` }, `echo ${'x '.repeat(27)}…`],
    ['Agent', { description: 'Find X', prompt: 'long' }, 'Find X'],
    ['Agent', { description: 'Find\nX' }, 'Find X'],
    ['Agent', {}, ''],
    ['Read', { file_path: '/a/b.ts' }, '/a/b.ts'],
    ['Edit', { file_path: '/a/c.ts' }, '/a/c.ts'],
    ['Write', { file_path: '/a/d.ts' }, '/a/d.ts'],
    ['MultiEdit', { file_path: '/a/e.ts' }, '/a/e.ts'],
    ['NotebookEdit', { file_path: '/a/f.ipynb' }, '/a/f.ipynb'],
    // NotebookEdit's input names the notebook `notebook_path`; a `file_path`, when there is one, still comes first.
    ['NotebookEdit', { notebook_path: '/a/g.ipynb', new_source: 'x = 1' }, '/a/g.ipynb'],
    ['NotebookEdit', { file_path: '/a/f.ipynb', notebook_path: '/a/g.ipynb' }, '/a/f.ipynb'],
    ['NotebookEdit', { notebook_path: '  ' }, ''],
    ['Edit', { notebook_path: '/a/g.ipynb' }, ''],
    ['Read', { file_path: { truncated: true, bytes: 40_000, sha256: 'ab12' } }, ''],
    ['Read', {}, ''],
    ['AskUserQuestion', { questions: [{ header: 'H', question: 'Q?' }] }, 'H'],
    ['AskUserQuestion', { questions: [{ question: 'Q?' }] }, 'Q?'],
    ['AskUserQuestion', { questions: [] }, ''],
    ['AskUserQuestion', { questions: 'nope' }, ''],
    ['ExitPlanMode', { plan: '# Plan' }, ''],
    ['Grep', { pattern: 'x', path: '/a', description: 'not used', file_path: '/not/used' }, ''],
    ['mcp__claude-in-chrome__navigate', { url: 'https://example.com', description: 'not used' }, ''],
    ['Read', null, ''],
    ['Read', undefined, ''],
    ['Read', 'a string', ''],
    ['Read', ['file_path'], ''],
    ['Read', { __unparsedToolInput: '{"file_pa' }, ''],
  ])('%s %j gives %j', (name, input, expected) => {
    expect(summarizeToolUse(name, input)).toBe(expected);
  });

  it('knows the tools that name a file, and only those', () => {
    expect([...FILE_TOOLS].toSorted()).toEqual(['Edit', 'MultiEdit', 'NotebookEdit', 'Read', 'Write']);
    expect([...QUESTION_TOOLS].toSorted()).toEqual(['AskUserQuestion', 'ExitPlanMode']);
  });
});

// The hook side and the transcript side say it in lines of their own: "Running Edit: x" and "Editing x". The summary in them is the same.
describe('the summary in the line of a hook event and in the line of a transcript row', () => {
  /** The activity line a transcript gives for a session whose last row is this tool call. */
  function transcriptLine(name: string, input: Record<string, unknown>): string {
    const row = { type: 'assistant', message: { model: 'claude-opus-5-5', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name, input }] } };
    return reduceFacts(null, [row]).activity;
  }

  it.each([
    ['Bash', { description: 'List files', command: 'ls' }, 'Running Bash: List files', 'Running Bash: List files'],
    ['Bash', { command: 'ls -la\nwc -l' }, 'Running Bash: ls -la wc -l', 'Running Bash: ls -la wc -l'],
    ['Agent', { description: 'Survey the retry code', prompt: 'p' }, 'Running Agent: Survey the retry code', 'Agent: Survey the retry code'],
    ['Read', { file_path: '/repo/a.ts' }, 'Running Read: /repo/a.ts', 'Reading /repo/a.ts'],
    ['Edit', { file_path: '/repo/b.ts' }, 'Running Edit: /repo/b.ts', 'Editing /repo/b.ts'],
    ['Write', { file_path: '/repo/c.ts' }, 'Running Write: /repo/c.ts', 'Editing /repo/c.ts'],
    ['MultiEdit', { file_path: '/repo/d.ts' }, 'Running MultiEdit: /repo/d.ts', 'Editing /repo/d.ts'],
    ['NotebookEdit', { notebook_path: '/repo/e.ipynb' }, 'Running NotebookEdit: /repo/e.ipynb', 'Editing /repo/e.ipynb'],
    ['Grep', { pattern: 'x' }, 'Running Grep', 'Running Grep'],
    ['Read', {}, 'Running Read', 'Running Read'],
  ])('%s %j is "%s" in a hook and "%s" in a transcript', (name, input, hook, transcript) => {
    expect(runningLine(name, input)).toBe(hook);
    expect(transcriptLine(name, input)).toBe(transcript);
  });

  it('puts the same summary in the line of a permission request', () => {
    expect(permissionLine('Bash', { command: 'git push\norigin main' })).toBe('Needs permission: Bash git push origin main');
    expect(permissionLine('NotebookEdit', { notebook_path: '/repo/e.ipynb' })).toBe('Needs permission: NotebookEdit /repo/e.ipynb');
    expect(permissionLine('Grep', { pattern: 'x' })).toBe('Needs permission: Grep');
    expect(permissionLine(null, { command: 'ls' })).toBe('Needs permission');
  });

  // The dialog of a question tool asks the person something; it is no permission to give.
  it('says what a question asks instead, for the two question tools: the header of the question, or the approval of the plan', () => {
    expect(permissionLine('AskUserQuestion', { questions: [{ header: 'Ship order', question: 'Which order should the migration ship in?' }] })).toBe('Asking you: Ship order');
    expect(permissionLine('AskUserQuestion', { questions: [{ question: 'Which order should the migration ship in?' }] })).toBe(
      'Asking you: Which order should the migration ship in?',
    );
    expect(permissionLine('AskUserQuestion', {})).toBe('Asking you: a question');
    expect(permissionLine('ExitPlanMode', { plan: '# Refund requests', planFilePath: '/p.md' })).toBe('Asking you: plan approval');
    expect(permissionLine('ExitPlanMode', {})).toBe('Asking you: plan approval');
  });
});
