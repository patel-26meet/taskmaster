import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isRecord } from './values';

/** Writes `value` as JSON through `<file>.tmp` and a rename, so a reader never sees half a file. Throws like the fs calls do. */
export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, file);
}

/** The entries of a JSON object file whose value passes `keep`; an empty map for a file that is missing, corrupt or not an object. */
export function readJsonMap<T>(file: string, keep: (value: unknown) => value is T): Map<string, T> {
  const map = new Map<string, T>();
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (isRecord(parsed)) for (const [key, value] of Object.entries(parsed)) if (keep(value)) map.set(key, value);
  } catch {
    return map;
  }
  return map;
}
