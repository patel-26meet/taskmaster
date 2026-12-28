import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isRecord, millisOr, textOrEmpty } from '../util/values';

// ~/.claude/jobs/<id>/state.json: one directory per background session. It is undocumented and not stable, so it is read
// only for the job's result text and state detail (the session list comes from `claude agents --json`).
// The folder holds more than job directories (pins.json for one, and tmp/ directories). Only a subdirectory whose state.json
// carries a non-empty string sessionId is a job, and everything else is skipped.
// Real files hold updatedAt as an ISO-8601 string, which is parsed. A number is taken as ms, and anything else gets the mtime.
export interface JobInfo {
  id: string;             // the directory name
  sessionId: string;
  state: string;          // '' when the file has none
  detail: string;         // '' when the file has none
  result: string | null;  // output.result when that is a string, else null (a fork has `output: null`)
  name: string;           // '' when the file has none
  updatedAt: number;      // ms since epoch: a number as it is, an ISO-8601 string parsed, else the mtime floored
}

/**
 * A finite number as it is, an ISO-8601 string parsed. Anything else, an unparsable string included, gets the mtime
 * floored to a whole ms.
 */
function updatedAtMillis(value: unknown, mtimeMs: number): number {
  return millisOr(value, Math.floor(mtimeMs));
}

function toJob(id: string, data: unknown, mtimeMs: number): JobInfo | null {
  if (!isRecord(data)) return null;
  const { sessionId, output, updatedAt } = data;
  if (typeof sessionId !== 'string' || sessionId === '') return null;
  return {
    id,
    sessionId,
    state: textOrEmpty(data.state),
    detail: textOrEmpty(data.detail),
    result: isRecord(output) && typeof output.result === 'string' ? output.result : null,
    name: textOrEmpty(data.name),
    updatedAt: updatedAtMillis(updatedAt, mtimeMs),
  };
}

/**
 * Reads `<dir>/<id>/state.json` for every subdirectory of `dir`, in name order, and keys the jobs by the sessionId inside.
 * A missing `dir` gives an empty map. Anything that is not a job is skipped: plain files such as pins.json, directories
 * without a state.json, and state.json files that cannot be read, do not parse, are not a JSON object or have no non-empty
 * string sessionId. If two directories carry the same sessionId, the one that sorts last wins.
 */
export function readJobs(dir: string): Map<string, JobInfo> {
  const jobs = new Map<string, JobInfo>();
  let ids: string[];
  try {
    ids = readdirSync(dir).toSorted();
  } catch {
    return jobs;
  }
  for (const id of ids) {
    const statePath = join(dir, id, 'state.json');
    let job: JobInfo | null;
    try {
      job = toJob(id, JSON.parse(readFileSync(statePath, 'utf8')), statSync(statePath).mtimeMs);
    } catch {
      continue;
    }
    if (job) jobs.set(job.sessionId, job);
  }
  return jobs;
}
