import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';
import { createInterface } from 'node:readline';
import { isFileId } from '../util/paths';
import { isRecord } from '../util/values';

export interface FileWrite { id: string; at: number }

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const MARKDOWN = /\.(md|mdx|markdown)$/i;
const CHEAP = /\.(md|mdx|markdown)/i;
const cache = new Map<string, { size: number; mtimeMs: number; files: Map<string, FileWrite[]> }>();

function collect(line: string, into: Map<string, FileWrite[]>): void {
  let row: unknown;
  try { row = JSON.parse(line); } catch { return; }
  if (!isRecord(row) || row.type !== 'assistant' || !isRecord(row.message) || !Array.isArray(row.message.content)) return;
  const at = typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) ? Date.parse(row.timestamp) : 0;
  for (const block of row.message.content as unknown[]) {
    if (!isRecord(block) || block.type !== 'tool_use' || typeof block.name !== 'string' || !WRITE_TOOLS.has(block.name) || !isRecord(block.input)) continue;
    const path = block.input.file_path;
    if (typeof path !== 'string' || !isAbsolute(path) || !MARKDOWN.test(path)) continue;
    const key = normalize(path);
    const list = into.get(key) ?? [];
    list.push({ id: typeof block.id === 'string' ? block.id : `${at}:${list.length}`, at });
    into.set(key, list);
  }
}

/** The Markdown files one transcript wrote or edited, each with its calls; read again only when the file's size or mtime changed. */
export async function scanTranscript(path: string): Promise<Map<string, FileWrite[]>> {
  let info;
  try { info = await stat(path); } catch { return new Map(); }
  const hit = cache.get(path);
  if (hit !== undefined && hit.size === info.size && hit.mtimeMs === info.mtimeMs) return hit.files;
  const files = new Map<string, FileWrite[]>();
  try {
    const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of lines) if (line.includes('"tool_use"') && CHEAP.test(line)) collect(line, files);
  } catch { /* a transcript that cannot be read adds nothing */ }
  cache.set(path, { size: info.size, mtimeMs: info.mtimeMs, files });
  return files;
}

/** <projectsDir>/<any dir>/<sessionId>.jsonl, for a session the store no longer knows. */
export function findTranscript(projectsDir: string, sessionId: string): string | null {
  if (!isFileId(sessionId)) return null;
  let dirs: string[];
  try { dirs = readdirSync(projectsDir); } catch { return null; }
  for (const dir of dirs) {
    const path = join(projectsDir, dir, `${sessionId}.jsonl`);
    if (existsSync(path)) return path;
  }
  return null;
}

/** The session transcript and the agent-*.jsonl of its subagents. */
export async function transcriptFamily(transcriptPath: string): Promise<string[]> {
  const dir = join(dirname(transcriptPath), basename(transcriptPath, '.jsonl'), 'subagents');
  let names: string[] = [];
  try { names = await readdir(dir); } catch { /* none */ }
  return [transcriptPath, ...names.filter((n) => /^agent-.+\.jsonl$/.test(n)).map((n) => join(dir, n))];
}

/** Calls per Markdown file across transcripts; a tool call that appears in two transcripts counts once. */
export async function scanFamilies(paths: string[]): Promise<Map<string, { writes: number; lastAt: number }>> {
  const seen = new Set<string>();
  const out = new Map<string, { writes: number; lastAt: number }>();
  for (const path of paths) {
    for (const [file, calls] of await scanTranscript(path)) {
      for (const call of calls) {
        if (seen.has(call.id)) continue;
        seen.add(call.id);
        const entry = out.get(file) ?? { writes: 0, lastAt: 0 };
        entry.writes += 1;
        entry.lastAt = Math.max(entry.lastAt, call.at);
        out.set(file, entry);
      }
    }
  }
  return out;
}
