import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { SubagentSummary } from '@taskmaster/shared';
import { isFileId } from '../util/paths';
import { isRecord, textOrEmpty } from '../util/values';

// For the session transcript <dir>/<sessionId>.jsonl, Claude Code keeps each subagent as a pair of files in
// <dir>/<sessionId>/subagents/: agent-<agentId>.jsonl (its own transcript) and agent-<agentId>.meta.json (launch metadata).
// The meta file has no id of its own; `toolUseId` is the id of the parent's Agent tool call, which is how it is matched
// to the subagent the transcript reducer found.
export interface SubagentMeta {
  agentId: string;         // from the file name
  agentType: string;       // '' when the file has none
  description: string;     // '' when the file has none
  toolUseId: string;
  transcriptPath: string;  // the sibling agent-<agentId>.jsonl, whether or not that file exists yet
}

// Anything else in the directory (the .jsonl transcripts, agent-<id>.forked-skill.json, agent-<id>.forked-skill.marker.json) is not ours.
const META_FILE = /^agent-(.+)\.meta\.json$/;

/** <dir>/<sessionId>/subagents for the session transcript <dir>/<sessionId>.jsonl. */
function subagentsDirOf(transcriptPath: string): string {
  return join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), 'subagents');
}

/**
 * Where the transcript of subagent `agentId` is kept for the session transcript `<dir>/<sessionId>.jsonl`, whether or not that file exists (yet).
 * Null for an id that cannot be part of a file name: the ids Claude Code gives are `a` and 16 hex digits, and one that came with a hook event is
 * made up by whoever posted it (`x/../../y` must not take the path out of the directory).
 */
export function subagentTranscriptPath(transcriptPath: string, agentId: string): string | null {
  return isFileId(agentId) ? join(subagentsDirOf(transcriptPath), `agent-${agentId}.jsonl`) : null;
}

function toMeta(agentId: string, transcriptPath: string, data: unknown): SubagentMeta | null {
  if (!isRecord(data)) return null;
  const { toolUseId } = data;
  if (typeof toolUseId !== 'string' || toolUseId === '') return null;
  return {
    agentId,
    agentType: textOrEmpty(data.agentType),
    description: textOrEmpty(data.description),
    toolUseId,
    transcriptPath,
  };
}

/**
 * Reads every agent-<id>.meta.json in `<dir>/<sessionId>/subagents/` for the session transcript `<dir>/<sessionId>.jsonl`.
 * The transcript itself is never opened. A missing directory gives []; files that cannot be read, are not a JSON object or
 * have no toolUseId are skipped.
 */
export function listSubagentMeta(transcriptPath: string): SubagentMeta[] {
  const subagentsDir = subagentsDirOf(transcriptPath);
  let names: string[];
  try {
    names = readdirSync(subagentsDir);
  } catch {
    return [];
  }
  const entries: SubagentMeta[] = [];
  for (const name of names) {
    const match = META_FILE.exec(name);
    if (!match) continue;
    const agentId = match[1];
    let entry: SubagentMeta | null;
    try {
      const data: unknown = JSON.parse(readFileSync(join(subagentsDir, name), 'utf8'));
      entry = toMeta(agentId, join(subagentsDir, `agent-${agentId}.jsonl`), data);
    } catch {
      continue;
    }
    if (entry) entries.push(entry);
  }
  return entries;
}

/**
 * Returns a new array, in the order of `fromTranscript`. A summary whose toolUseId matches a meta entry gets that entry's
 * transcriptPath, and its agentId when it has none yet (the transcript only learns it from the Agent call's result).
 * Every other summary comes back as it was, and meta entries that match no summary are ignored. Neither input is modified.
 */
export function mergeSubagents(fromTranscript: SubagentSummary[], meta: SubagentMeta[]): SubagentSummary[] {
  const byToolUseId = new Map(meta.map((entry): [string, SubagentMeta] => [entry.toolUseId, entry]));
  return fromTranscript.map((summary) => {
    const found = byToolUseId.get(summary.toolUseId);
    if (found === undefined) return summary;
    return { ...summary, agentId: summary.agentId ?? found.agentId, transcriptPath: found.transcriptPath };
  });
}
