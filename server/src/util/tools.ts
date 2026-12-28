import { clip, isRecord, oneLine, textOrNull } from './values';

// What a tool call is about, on one line. The hook events (store/hooks.ts: "Running Edit: /repo/a.ts") and the transcript rows
// (sources/transcript.ts: "Editing /repo/a.ts") both say it, in a line of their own each; this is the one place that works out what there
// is to say, so that a tool is summarized in the same words wherever it is shown.

/** The tools whose input names a file: what they are about is the path. */
export const FILE_TOOLS: ReadonlySet<string> = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** The tools that hand the turn to the person with a question: the dialog they raise is no permission to give, it is a question to answer. */
export const QUESTION_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode']);

// A Bash command stands in for a description it has not got, as far as it fits on a line.
const COMMAND_CHARS = 60;

/** The header of the first question of an AskUserQuestion input, else the text of that question; null when there is neither. */
function firstQuestionHeader(input: Record<string, unknown>): string | null {
  const { questions } = input;
  const first: unknown = Array.isArray(questions) ? questions[0] : undefined;
  return isRecord(first) ? (textOrNull(first.header) ?? textOrNull(first.question)) : null;
}

function subjectOf(name: string, input: Record<string, unknown>): string | null {
  if (name === 'Bash') {
    const command = textOrNull(input.command);
    return textOrNull(input.description) ?? (command === null ? null : clip(oneLine(command), COMMAND_CHARS));
  }
  if (name === 'Agent') return textOrNull(input.description);
  // NotebookEdit names its file `notebook_path`.
  if (FILE_TOOLS.has(name)) return textOrNull(input.file_path) ?? (name === 'NotebookEdit' ? textOrNull(input.notebook_path) : null);
  if (name === 'AskUserQuestion') return firstQuestionHeader(input);
  return null;
}

/**
 * The part of a tool call worth showing, on one line (whitespace collapsed, line breaks gone): the `description` for Bash (its command,
 * a line of 60 characters at most, the last a "…" when it was cut, when it has none) and for Agent, the path for the tools that name a file (`file_path`, and
 * `notebook_path` for NotebookEdit), the header of the first question for AskUserQuestion. '' when the tool has nothing like that to show,
 * or the input is not an object.
 */
export function summarizeToolUse(name: string, input: unknown): string {
  const subject = subjectOf(name, isRecord(input) ? input : {});
  return subject === null ? '' : oneLine(subject);
}
